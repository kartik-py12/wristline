package dev.kartik.claudewatch

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings as AndroidSettings
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.wear.tiles.TileService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import dev.kartik.claudewatch.complication.NeedsYouComplicationService
import dev.kartik.claudewatch.data.SecureStore
import dev.kartik.claudewatch.data.Settings
import dev.kartik.claudewatch.data.SettingsRepository
import dev.kartik.claudewatch.data.TileSnapshot
import dev.kartik.claudewatch.data.TileSnapshotStore
import dev.kartik.claudewatch.net.NetworkBinder
import dev.kartik.claudewatch.net.NsdDiscovery
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.protocol.Credentials
import dev.kartik.claudewatch.protocol.Inbound
import dev.kartik.claudewatch.protocol.Relay
import dev.kartik.claudewatch.protocol.Revoke
import dev.kartik.claudewatch.protocol.RevokeResult
import dev.kartik.claudewatch.protocol.SessionStatus
import dev.kartik.claudewatch.protocol.Signal
import dev.kartik.claudewatch.protocol.WatchClient
import dev.kartik.claudewatch.protocol.WatchCore
import dev.kartik.claudewatch.protocol.WatchState
import dev.kartik.claudewatch.service.ConnectionService
import dev.kartik.claudewatch.service.Haptics
import dev.kartik.claudewatch.service.Notifier
import dev.kartik.claudewatch.tile.SessionsTileService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * App-wide singletons and the glue between the protocol core and Android: lifecycle-driven
 * connect/disconnect, haptics, notifications, tile + complication updates.
 */
class AppGraph(val context: Context) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val secureStore = SecureStore(context)
    val settingsRepo = SettingsRepository(context)
    val tileStore = TileSnapshotStore(context)
    val notifier = Notifier(context)
    val haptics = Haptics(context)
    val nsd = NsdDiscovery(context)
    val network: NetworkBinder = NetworkBinder(context) { client.nudge() }

    val client: WatchClient = WatchClient(
        scope = scope,
        httpClientFor = { network.clientFor(it) },
        deviceName = deviceName(context),
        log = { Log.d("ClaudeWatch", it) },
    )
    val core: WatchCore = WatchCore(client, scope)

    private val _credentials = MutableStateFlow(secureStore.load())
    val credentials: StateFlow<Credentials?> = _credentials.asStateFlow()

    val settings: StateFlow<Settings> = settingsRepo.settings.stateIn(scope, SharingStarted.Eagerly, Settings())

    private val _foreground = MutableStateFlow(false)
    val foreground: StateFlow<Boolean> = _foreground.asStateFlow()

    fun start() {
        notifier.createChannels()

        scope.launch { settings.collect { haptics.enabled = it.haptics } }
        scope.launch { core.signals.collect(::onSignal) }
        scope.launch { client.incoming.collect { if (it is Inbound.RelayInfo) onRelayInfo(it.url) } }
        scope.launch { observeTile() }
        scope.launch {
            // Permission requests whose deadline passed have gone back to the terminal.
            while (true) {
                delay(5_000)
                core.store.expirePermissions(System.currentTimeMillis())
            }
        }

        scope.launch { connectionWatchdog() }
        scope.launch { revokeLoop() }
        registerScreenOn()

        // Main thread: lifecycle observers must be added there.
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                _foreground.value = true
                revokeWake.trySend(Unit)
                connectIfPaired()
                client.nudge()
                if (_credentials.value != null && settings.value.stayConnected) ConnectionService.start(context)
            }

            override fun onStop(owner: LifecycleOwner) {
                _foreground.value = false
                if (!settings.value.stayConnected) {
                    client.disconnect()
                    network.releaseWifi(NetworkBinder.HOLDER_CONNECTION)
                    ConnectionService.stop(context)
                }
            }
        })
    }

    // Ref-counted session subscriptions, so moving between the detail and feed screens (both of
    // which watch the same session) never unsubscribes in the middle of a navigation transition.
    private val subCounts = HashMap<String, Int>()

    /** Starts watching a session's event stream; call the returned function to stop. */
    fun watchSession(sessionId: String): () -> Unit {
        val first = synchronized(subCounts) {
            val n = (subCounts[sessionId] ?: 0) + 1
            subCounts[sessionId] = n
            n == 1
        }
        if (first) scope.launch { core.subscribe(sessionId) }
        return {
            scope.launch {
                delay(1_500)
                val last = synchronized(subCounts) {
                    val n = (subCounts[sessionId] ?: 1) - 1
                    if (n <= 0) subCounts.remove(sessionId) else subCounts[sessionId] = n
                    n <= 0
                }
                if (last) core.unsubscribe(sessionId)
            }
        }
    }

    fun connectIfPaired() {
        _credentials.value?.let { client.connect(it) }
    }

    /** The Reconnect button: drop whatever attempt is in flight and start a fresh one now. */
    fun reconnectNow() {
        val creds = _credentials.value ?: return
        Log.d("ClaudeWatch", "reconnect requested")
        client.disconnect()
        client.connect(creds)
    }

    private fun shouldBeConnected(): Boolean =
        _credentials.value != null && (_foreground.value || settings.value.stayConnected)

    /**
     * Keeps the link alive without the user doing anything. Seen on a real watch: overnight the app
     * ended up disconnected and never came back. Stuck attempts (wifi asleep, Doze) are restarted,
     * and an idle client that should be connected is started again.
     */
    private suspend fun connectionWatchdog() {
        var connectingSince = 0L
        while (true) {
            delay(10_000)
            if (!shouldBeConnected()) { connectingSince = 0L; continue }
            val st = client.state.value
            val now = System.currentTimeMillis()
            when (st) {
                is ConnState.Connecting -> {
                    if (connectingSince == 0L) connectingSince = now
                    if (now - connectingSince > STUCK_CONNECTING_MS) {
                        Log.d("ClaudeWatch", "watchdog: connecting for ${(now - connectingSince) / 1000}s, restarting")
                        connectingSince = 0L
                        reconnectNow()
                    }
                }
                ConnState.Idle -> { connectingSince = 0L; connectIfPaired() }
                is ConnState.Retrying, is ConnState.Failed -> { connectingSince = 0L; rediscoverIfMoved() }
                else -> connectingSince = 0L
            }
        }
    }

    private var lastRediscover = 0L

    /**
     * The Mac's IP changes when it switches networks (seen: phone hotspot 10.65.111.85 -> home wifi
     * 192.168.1.8), and the watch kept retrying the address it paired on. While unreachable, browse
     * mDNS (at most once a minute) for the same Mac by bridgeId and move to its new address.
     */
    private suspend fun rediscoverIfMoved() {
        val creds = _credentials.value ?: return
        val now = System.currentTimeMillis()
        if (now - lastRediscover < REDISCOVER_EVERY_MS) return
        lastRediscover = now
        network.acquireWifi(NetworkBinder.HOLDER_DISCOVERY)
        try {
            val found = withTimeoutOrNull(12_000) {
                nsd.discover().map { list -> list.firstOrNull { it.bridgeId == creds.bridgeId } }.filterNotNull().first()
            }
            if (found != null && (found.host != creds.host || found.port != creds.port)) {
                Log.d("ClaudeWatch", "Mac moved to ${found.host}:${found.port}")
                val moved = creds.copy(host = found.host, port = found.port)
                secureStore.save(moved)
                _credentials.value = moved
                reconnectNow()
            }
        } catch (e: Exception) {
            Log.w("ClaudeWatch", "rediscovery failed", e)
        } finally {
            network.releaseWifi(NetworkBinder.HOLDER_DISCOVERY)
        }
    }

    /** Screen on (wrist raised): if we're not connected, skip the backoff wait and try right away. */
    private fun registerScreenOn() {
        val receiver = object : android.content.BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                if (client.state.value !is ConnState.Connected && shouldBeConnected()) {
                    connectIfPaired()
                    client.nudge()
                }
            }
        }
        runCatching {
            androidx.core.content.ContextCompat.registerReceiver(
                context, receiver, android.content.IntentFilter(Intent.ACTION_SCREEN_ON),
                androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        }
    }

    /**
     * The Mac told us where its relay is (docs/RELAY.md). Saved with the credentials so the watch
     * can still find the Mac after a restart while away from home. The client already uses it.
     */
    private fun onRelayInfo(url: String?) {
        val c = _credentials.value ?: return
        val clean = url?.takeIf { Relay.check(it) == null }
        if (c.relayUrl == clean) return
        val next = c.copy(relayUrl = clean)
        secureStore.save(next)
        _credentials.value = next
        Log.d("ClaudeWatch", if (clean != null) "relay set" else "relay cleared")
    }

    /** Called by the pairing flow once the Mac has issued credentials. */
    fun onPaired(creds: Credentials) {
        secureStore.save(creds)
        _credentials.value = creds
        if (_foreground.value && settings.value.stayConnected) ConnectionService.start(context)
    }

    /**
     * Unpair (PROTOCOL.md 2a). The deviceSecret is deleted from storage right away and only a
     * one-way revoke token is kept. If the Mac is connected it is told now (`device.unpair`);
     * otherwise the token is sent the next time the Mac can be reached, directly or via the relay.
     */
    fun unpair() {
        val creds = _credentials.value
        if (creds != null) secureStore.addPendingRevoke(Revoke.pendingFor(creds))
        secureStore.clear()
        _credentials.value = null
        core.clear()
        ConnectionService.stop(context)
        scope.launch {
            val told = creds != null && client.isConnected && withTimeoutOrNull(4_000) { client.unpairOnMac() } == true
            client.disconnect()
            network.releaseWifi(NetworkBinder.HOLDER_CONNECTION)
            if (told && creds != null) {
                secureStore.removePendingRevoke(creds.deviceId)
                Log.d("ClaudeWatch", "Mac forgot this watch")
            }
            revokeWake.trySend(Unit)
        }
    }

    private val revokeWake = Channel<Unit>(Channel.CONFLATED)

    /**
     * Sends pending revoke tokens until each Mac has confirmed. Retries with backoff (30 s up to
     * 30 min) and right after an unpair or the app coming to the front.
     */
    private suspend fun revokeLoop() {
        var wait = REVOKE_RETRY_MIN_MS
        while (true) {
            val pending = secureStore.pendingRevokes()
            if (pending.isEmpty()) {
                revokeWake.receive()
                wait = REVOKE_RETRY_MIN_MS
                continue
            }
            var progress = false
            for (p in pending) {
                val res = try {
                    Revoke.send(p, httpClientFor = { network.clientFor(it) })
                } catch (e: Exception) {
                    RevokeResult.UNREACHABLE
                }
                if (res != RevokeResult.UNREACHABLE) {
                    secureStore.removePendingRevoke(p.deviceId)
                    progress = true
                    Log.d("ClaudeWatch", "revoke on ${p.bridgeName}: $res")
                }
            }
            if (progress) continue
            withTimeoutOrNull(wait) { revokeWake.receive() }
            wait = (wait * 2).coerceAtMost(REVOKE_RETRY_MAX_MS)
        }
    }

    private suspend fun onSignal(signal: Signal) {
        when (signal) {
            is Signal.PermissionAsked -> {
                haptics.permissionRequest()
                notifier.showPermission(signal.request)
                if (_foreground.value) withContext(Dispatchers.Main) {
                    context.startActivity(PermissionActivity.intent(context, signal.request.requestId).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
            is Signal.PermissionGone -> notifier.cancelPermission(signal.requestId)
            is Signal.NeedsInput -> {
                haptics.needsInput()
                if (!_foreground.value) notifier.showSessionUpdate(signal.session, needsInput = true)
            }
            is Signal.Done -> {
                haptics.done()
                if (!_foreground.value) notifier.showSessionUpdate(signal.session, needsInput = false)
            }
            is Signal.Usage -> {
                haptics.usageAlert()
                notifier.showUsageAlert(signal.alert, dev.kartik.claudewatch.ui.screens.AccountFmt.clock(signal.alert.resetsAt))
            }
        }
    }

    @OptIn(FlowPreview::class)
    private suspend fun observeTile() {
        combine(core.state, client.state, credentials) { st, conn, creds -> snapshot(st, conn, creds) }
            .distinctUntilChanged()
            .debounce(750)
            .collect { snap ->
                if (tileStore.write(snap)) {
                    runCatching { TileService.getUpdater(context).requestUpdate(SessionsTileService::class.java) }
                    runCatching {
                        ComplicationDataSourceUpdateRequester
                            .create(context, ComponentName(context, NeedsYouComplicationService::class.java))
                            .requestUpdateAll()
                    }
                }
            }
    }

    private fun snapshot(st: WatchState, conn: ConnState, creds: Credentials?): TileSnapshot {
        val c = st.counts
        val connected = conn is ConnState.Connected
        val top = st.sortedSessions.firstOrNull()
        val headline = when {
            creds == null -> "Open to pair with your Mac"
            !connected && st.sessions.isEmpty() -> "Not connected to ${creds.bridgeName}"
            top == null -> "No sessions running"
            top.state == SessionStatus.NEEDS_PERMISSION -> "${top.displayName} is waiting for your approval"
            top.state == SessionStatus.WAITING_INPUT -> "${top.displayName} is waiting for your reply"
            top.state == SessionStatus.WORKING -> "${top.displayName}: ${top.activity ?: "working"}"
            else -> "All quiet"
        }
        return TileSnapshot(c.working, c.needsYou, c.idle, headline.take(80), connected, creds != null)
    }

    companion object {
        private const val STUCK_CONNECTING_MS = 25_000L
        private const val REDISCOVER_EVERY_MS = 60_000L
        private const val REVOKE_RETRY_MIN_MS = 30_000L
        private const val REVOKE_RETRY_MAX_MS = 30 * 60_000L

        fun get(context: Context): AppGraph = (context.applicationContext as ClaudeWatchApp).graph

        private fun deviceName(context: Context): String =
            AndroidSettings.Global.getString(context.contentResolver, AndroidSettings.Global.DEVICE_NAME)
                ?.takeIf { it.isNotBlank() } ?: Build.MODEL
    }
}
