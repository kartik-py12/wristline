package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.random.Random

/** What the watch keeps after pairing (stored encrypted at rest by the app). */
@Serializable
data class Credentials(
    val deviceId: String,
    /** base64 of the 32-byte deviceSecret */
    val deviceSecret: String,
    val bridgeId: String,
    val bridgeName: String,
    val host: String,
    val port: Int,
    /** Optional relay the Mac told us about (docs/RELAY.md), used when [host] can't be reached. */
    val relayUrl: String? = null,
) {
    val target get() = HostPort(host, port)
}

enum class FailReason {
    /** Mac said the typed code didn't match. */
    BAD_CODE,
    /** No pairing window open on the Mac. */
    NOT_PAIRING,
    /** Mac no longer knows this watch (auth mode). */
    BAD_DEVICE,
    /** Socket never opened. */
    UNREACHABLE,
    /** Host rejected by [HostPolicy]. */
    NOT_ALLOWED,
    /** A different bridge answered than the one we paired with. */
    WRONG_MAC,
    /** The Mac's confirm didn't verify: wrong keys, possibly someone in the middle. */
    SECURITY,
    /** The Mac broke the protocol or closed unexpectedly. */
    PROTOCOL,
    CLOSED,
    TIMEOUT,
}

sealed interface ConnState {
    data object Idle : ConnState
    data class Connecting(val target: HostPort, val attempt: Int, val viaRelay: Boolean = false) : ConnState
    /** Pair mode: our confirm is sent; the Mac holds the line until the user types the code. */
    data class AwaitingMac(val target: HostPort, val macName: String) : ConnState
    data class Connected(val target: HostPort, val bridgeId: String, val bridgeName: String, val viaRelay: Boolean = false) : ConnState
    /** Auth mode lost the connection and will retry at [retryAtMs]. */
    data class Retrying(val target: HostPort, val retryAtMs: Long, val reason: FailReason, val message: String) : ConnState
    /** Stopped for good until the user acts. */
    data class Failed(val reason: FailReason, val message: String) : ConnState
}

data class Timings(
    val pingIntervalMs: Long = 20_000,
    val silenceTimeoutMs: Long = 60_000,
    val handshakeTimeoutMs: Long = 15_000,
    val requestTimeoutMs: Long = 15_000,
    val backoffInitialMs: Long = 1_000,
    val backoffMaxMs: Long = 30_000,
    val tickMs: Long = 1_000,
)

class NotConnectedException : Exception("not connected to the Mac")

/**
 * The connection engine: one WebSocket at a time, handshake per PROTOCOL.md section 2, encrypted
 * frames per section 3, app-level ping every 20 s, 60 s silence timeout, and reconnect with
 * exponential backoff in auth mode. Pure JVM (OkHttp + coroutines), no Android.
 */
class WatchClient(
    private val scope: CoroutineScope,
    /** Builds the OkHttp client for a target (the app binds it to wifi for LAN hosts). */
    private val httpClientFor: suspend (HostPort) -> OkHttpClient = { defaultHttpClient() },
    private val deviceName: String,
    /** Returns null if the host is allowed, or a reason. Runs on Dispatchers.IO (may resolve DNS). */
    private val hostCheck: (HostPort) -> String? = { HostPolicy.check(it.host) },
    private val random: SecureRandom = SecureRandom(),
    private val now: () -> Long = System::currentTimeMillis,
    private val log: (String) -> Unit = {},
    private val timings: Timings = Timings(),
) {
    private val _state = MutableStateFlow<ConnState>(ConnState.Idle)
    val state: StateFlow<ConnState> = _state.asStateFlow()

    private val _incoming = MutableSharedFlow<Inbound>(extraBufferCapacity = 512)
    /** Every decrypted bridge message (after pairing), including replies to [request]. */
    val incoming: SharedFlow<Inbound> = _incoming.asSharedFlow()

    private val pending = ConcurrentHashMap<String, CompletableDeferred<Inbound>>()
    private val ids = AtomicLong(0)
    private val idPrefix = "w" + Integer.toHexString(random.nextInt() and 0xffff)
    private val wake = Channel<Unit>(Channel.CONFLATED)

    @Volatile private var live: LiveConnection? = null
    private var job: Job? = null

    /**
     * Pairs with the bridge at [target] using [code]. On success calls [onPaired] (store the
     * credentials there), closes the pairing socket and continues in auth mode with reconnects.
     */
    fun pair(target: HostPort, code: PairingCode, onPaired: suspend (Credentials) -> Unit) =
        pairWithSecret(target, code.secretBytes(), onPaired)

    /**
     * Pairs using the one-time secret from the Mac's QR code (PROTOCOL.md 2b) instead of a typed
     * code: the Mac checks it by itself, so nobody types anything. Dials the first address in the QR.
     */
    fun pair(qr: QrPairing, onPaired: suspend (Credentials) -> Unit) = pairWithSecret(qr.addrs.first(), qr.secretBytes(), onPaired)

    private fun pairWithSecret(target: HostPort, secret: ByteArray, onPaired: suspend (Credentials) -> Unit) {
        restart {
            when (val out = runOnce(direct(target), Mode.Pair(secret), attempt = 0)) {
                is Outcome.Paired -> {
                    onPaired(out.credentials)
                    authLoop(out.credentials)
                }
                is Outcome.Ended -> _state.value = ConnState.Failed(out.reason, out.message)
            }
        }
    }

    /** Connects in auth mode and keeps reconnecting until [disconnect] or a fatal error. */
    fun connect(credentials: Credentials) {
        val cur = _state.value
        if (job?.isActive == true && cur !is ConnState.Failed && cur !is ConnState.Idle && currentCreds == credentials) return
        restart { authLoop(credentials) }
    }

    fun disconnect() {
        job?.cancel()
        job = null
        currentCreds = null
        live?.close()
        live = null
        failPending()
        _state.value = ConnState.Idle
    }

    /** Skip the current backoff wait (e.g. the network just came back or the app came to the front). */
    fun nudge() { wake.trySend(Unit) }

    val isConnected: Boolean get() = live?.ready == true

    /** Sends a fire-and-forget message. Returns false if not connected. */
    fun send(message: JsonObject): Boolean = live?.takeIf { it.ready }?.sendEncrypted(message) ?: false

    /** Sends a request built with a fresh id and waits for the message that echoes it. */
    suspend fun request(build: (id: String) -> JsonObject): Inbound {
        val id = "$idPrefix-${ids.incrementAndGet()}"
        val deferred = CompletableDeferred<Inbound>()
        pending[id] = deferred
        try {
            if (!send(build(id))) throw NotConnectedException()
            return withTimeout(timings.requestTimeoutMs) { deferred.await() }
        } finally {
            pending.remove(id)
        }
    }

    /**
     * Tells the Mac to forget this watch over the live connection. True once the Mac confirmed.
     * False when not connected or no answer came: fall back to [Revoke] with a [PendingRevoke].
     */
    suspend fun unpairOnMac(): Boolean = try {
        (request { Out.deviceUnpair(it) } as? Inbound.DeviceUnpaired)?.ok == true
    } catch (e: Exception) {
        if (e is kotlinx.coroutines.CancellationException && e !is kotlinx.coroutines.TimeoutCancellationException) throw e
        false
    }

    // ------------------------------------------------------------------------------------------

    @Volatile private var currentCreds: Credentials? = null

    private fun restart(block: suspend CoroutineScope.() -> Unit) {
        job?.cancel()
        live?.close()
        live = null
        failPending()
        job = scope.launch(block = block)
    }

    /** Where one attempt dials: the Mac directly, or the relay (docs/RELAY.md). */
    private data class Endpoint(val target: HostPort, val url: String, val viaRelay: Boolean)

    private fun direct(target: HostPort) = Endpoint(target, "ws://${target.urlHost}:${target.port}/v1", viaRelay = false)

    private fun endpoints(creds: Credentials, preferRelay: Boolean): List<Endpoint> {
        val d = direct(creds.target)
        val relay = creds.relayUrl
            ?.takeIf { Relay.check(it) == null }
            ?.let { url -> Relay.hostPort(url)?.let { Endpoint(it, Relay.joinUrl(url, creds), viaRelay = true) } }
            ?: return listOf(d)
        return if (preferRelay) listOf(relay, d) else listOf(d, relay)
    }

    /** Last route that worked, tried first next time so a watch on LTE doesn't wait for wifi first. */
    @Volatile private var preferRelay = false

    private suspend fun authLoop(creds: Credentials) {
        currentCreds = creds
        var attempt = 0
        while (currentCoroutineContext().isActive) {
            val c = currentCreds ?: creds
            var last: Outcome.Ended? = null
            for (ep in endpoints(c, preferRelay)) {
                val out = runOnce(ep, Mode.Auth(c), attempt)
                if (out !is Outcome.Ended) return
                last = out
                if (out.wasEstablished) preferRelay = ep.viaRelay
                // Stop on a fatal answer or after a connection that worked; otherwise try the other route now.
                if (out.fatal || out.wasEstablished) break
            }
            val out = last ?: return
            if (out.fatal) {
                _state.value = ConnState.Failed(out.reason, out.message)
                return
            }
            attempt = if (out.wasEstablished) 0 else attempt + 1
            val base = (timings.backoffInitialMs shl attempt.coerceAtMost(5)).coerceAtMost(timings.backoffMaxMs)
            val wait = if (attempt == 0) timings.backoffInitialMs else base / 2 + Random.nextLong(base / 2 + 1)
            _state.value = ConnState.Retrying(c.target, now() + wait, out.reason, out.message)
            log("reconnect in ${wait}ms after ${out.reason}: ${out.message}")
            withTimeoutOrNull(wait) { wake.receive() }
        }
    }

    /** The Mac said where its relay is: use it from the next attempt on (the app also saves it). */
    private fun onRelayInfo(url: String?) {
        val c = currentCreds ?: return
        val clean = url?.takeIf { Relay.check(it) == null }
        if (c.relayUrl != clean) {
            currentCreds = c.copy(relayUrl = clean)
            if (clean == null) preferRelay = false
        }
    }

    private sealed interface Mode {
        class Pair(val secret: ByteArray) : Mode
        data class Auth(val creds: Credentials) : Mode
    }

    private sealed interface Outcome {
        data class Paired(val credentials: Credentials) : Outcome
        data class Ended(val reason: FailReason, val message: String, val fatal: Boolean, val wasEstablished: Boolean = false) : Outcome
    }

    private sealed interface WsEvent {
        data object Open : WsEvent
        data class Text(val text: String) : WsEvent
        data class Binary(val bytes: ByteArray) : WsEvent
        data class Closed(val code: Int, val reason: String) : WsEvent
        data class Failure(val error: Throwable) : WsEvent
    }

    /** Mutable per-connection flags shared between the event loop and the ticker coroutine. */
    private class RunState(val startedAt: Long) {
        @Volatile var lastInbound: Long = startedAt
        @Volatile var timedOut: String? = null
        @Volatile var confirmSent = false
        @Volatile var established = false
        @Volatile var awaitingPaired = false
    }

    private inner class LiveConnection(val ws: WebSocket) {
        @Volatile var channel: SecureChannel? = null
        @Volatile var ready = false
        @Volatile var lastSendAt = 0L
        private val lock = Any()

        /** Seal and enqueue under one lock so counters reach the bridge in order. */
        fun sendEncrypted(message: JsonObject): Boolean = synchronized(lock) {
            val ch = channel ?: return false
            val frame = ch.seal(Wire.encode(message).toByteArray(Charsets.UTF_8))
            lastSendAt = now()
            ws.send(frame.toByteString())
        }

        fun close(code: Int = 1000, reason: String = "bye") {
            ready = false
            if (!ws.close(code, reason)) ws.cancel()
        }
    }

    private suspend fun runOnce(endpoint: Endpoint, mode: Mode, attempt: Int): Outcome = coroutineScope {
        val target = endpoint.target
        val pairMode = mode is Mode.Pair
        fun ended(reason: FailReason, msg: String, fatal: Boolean = pairMode, established: Boolean = false) =
            Outcome.Ended(reason, msg, fatal, established)

        _state.value = ConnState.Connecting(target, attempt, endpoint.viaRelay)
        if (endpoint.viaRelay) {
            // The relay's own check (wss, or ws only to a local address) replaces the LAN host policy.
            Relay.check(endpoint.url)?.let { return@coroutineScope ended(FailReason.NOT_ALLOWED, it) }
        } else {
            withContext(Dispatchers.IO) { hostCheck(target) }?.let { return@coroutineScope ended(FailReason.NOT_ALLOWED, it, fatal = true) }
        }

        val http = try {
            httpClientFor(target)
        } catch (e: Exception) {
            return@coroutineScope ended(FailReason.UNREACHABLE, e.message ?: "no network")
        }

        val events = Channel<WsEvent>(Channel.UNLIMITED)
        val request = Request.Builder().url(endpoint.url).build()
        val ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { events.trySend(WsEvent.Open) }
            override fun onMessage(webSocket: WebSocket, text: String) { events.trySend(WsEvent.Text(text)) }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { events.trySend(WsEvent.Binary(bytes.toByteArray())) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                events.trySend(WsEvent.Closed(code, reason))
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { events.trySend(WsEvent.Closed(code, reason)) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { events.trySend(WsEvent.Failure(t)) }
        })
        val conn = LiveConnection(ws)
        live = conn

        val secret = when (mode) {
            is Mode.Pair -> mode.secret
            is Mode.Auth -> B64.decode(mode.creds.deviceSecret)
        }
        val hs = WatchHandshake(
            mode = if (pairMode) HelloMode.PAIR else HelloMode.AUTH,
            secret = secret,
            deviceId = (mode as? Mode.Auth)?.creds?.deviceId,
            deviceName = deviceName,
            random = random,
        )

        var opened = false
        var keys: SessionKeys? = null
        var bridge: BridgeHello? = null
        val rs = RunState(startedAt = now())

        // Keepalive and timeouts. Runs alongside the event loop below.
        val ticker = launch {
            while (isActive) {
                delay(timings.tickMs)
                val t = now()
                when {
                    rs.established || rs.awaitingPaired -> {
                        if (t - conn.lastSendAt >= timings.pingIntervalMs) {
                            conn.sendEncrypted(Out.ping("$idPrefix-p${ids.incrementAndGet()}"))
                        }
                        if (t - rs.lastInbound > timings.silenceTimeoutMs) rs.timedOut = "no reply from the Mac for 60 s"
                    }
                    // Pair mode after our confirm: the Mac waits for a human, so no timeout here.
                    rs.confirmSent && pairMode -> Unit
                    t - rs.startedAt > timings.handshakeTimeoutMs -> rs.timedOut = "handshake timed out"
                }
                val reason = rs.timedOut
                if (reason != null) {
                    ws.cancel()
                    events.trySend(WsEvent.Failure(java.io.IOException(reason)))
                    break
                }
            }
        }

        try {
            for (ev in events) {
                when (ev) {
                    WsEvent.Open -> {
                        opened = true
                        log("open $target, sending ${hs.mode.wire} hello")
                        ws.send(Wire.encode(hs.hello()))
                    }

                    is WsEvent.Text -> {
                        rs.lastInbound = now()
                        val obj = try { Wire.parseObject(ev.text) } catch (e: ProtocolException) {
                            conn.close(1002, "bad json"); return@coroutineScope ended(FailReason.PROTOCOL, "Mac sent bad data")
                        }
                        when (obj.str("t")) {
                            "error" -> {
                                val code = obj.str("code") ?: "error"
                                val message = obj.str("message") ?: code
                                conn.close()
                                return@coroutineScope when (code) {
                                    "bad_code" -> ended(FailReason.BAD_CODE, message, fatal = true)
                                    "not_pairing" -> ended(FailReason.NOT_PAIRING, message, fatal = true)
                                    "bad_device" -> ended(FailReason.BAD_DEVICE, message, fatal = true)
                                    else -> ended(FailReason.PROTOCOL, message)
                                }
                            }
                            "hello" -> {
                                if (keys != null) { conn.close(1002, "dup hello"); return@coroutineScope ended(FailReason.PROTOCOL, "duplicate hello") }
                                val bh = try { BridgeHello.parse(obj) } catch (e: ProtocolException) {
                                    conn.close(1002, "bad hello"); return@coroutineScope ended(FailReason.PROTOCOL, e.message ?: "bad hello")
                                }
                                if (mode is Mode.Auth && bh.bridgeId != mode.creds.bridgeId) {
                                    conn.close(1008, "wrong bridge")
                                    return@coroutineScope ended(FailReason.WRONG_MAC, "${bh.name} is not the Mac this watch paired with", fatal = true)
                                }
                                bridge = bh
                                val k = try { hs.deriveKeys(bh) } catch (e: Exception) {
                                    conn.close(1002, "bad key"); return@coroutineScope ended(FailReason.PROTOCOL, "bad key from Mac")
                                }
                                keys = k
                                ws.send(Wire.encode(hs.confirm(k)))
                                rs.confirmSent = true
                                if (pairMode) _state.value = ConnState.AwaitingMac(target, bh.name)
                            }
                            "confirm" -> {
                                val k = keys
                                val bh = bridge
                                if (k == null || bh == null || conn.channel != null) {
                                    conn.close(1002, "unexpected confirm"); return@coroutineScope ended(FailReason.PROTOCOL, "unexpected confirm")
                                }
                                if (!hs.verifyBridgeConfirm(k, obj.str("mac") ?: "")) {
                                    conn.close(1008, "confirm mismatch")
                                    return@coroutineScope ended(FailReason.SECURITY, "The Mac's answer didn't verify. Pairing stopped for safety.", fatal = true)
                                }
                                conn.channel = SecureChannel.forWatch(k)
                                conn.lastSendAt = now()
                                if (pairMode) {
                                    rs.awaitingPaired = true
                                } else {
                                    rs.established = true
                                    conn.ready = true
                                    _state.value = ConnState.Connected(target, bh.bridgeId, bh.name, endpoint.viaRelay)
                                    log("connected to ${bh.name}${if (endpoint.viaRelay) " through the relay" else ""}")
                                }
                            }
                            else -> { conn.close(1002, "unexpected text"); return@coroutineScope ended(FailReason.PROTOCOL, "unexpected ${obj.str("t")}") }
                        }
                    }

                    is WsEvent.Binary -> {
                        val ch = conn.channel
                        if (ch == null) { conn.close(1002, "early binary"); return@coroutineScope ended(FailReason.PROTOCOL, "encrypted frame before handshake") }
                        val msg = try {
                            Wire.parse(String(ch.open(ev.bytes), Charsets.UTF_8))
                        } catch (e: ProtocolException) {
                            conn.close(1002, "bad frame")
                            return@coroutineScope ended(FailReason.PROTOCOL, e.message ?: "bad frame", established = rs.established)
                        }
                        rs.lastInbound = now()
                        if (rs.awaitingPaired) {
                            if (msg !is Inbound.Paired) {
                                conn.close(1002, "expected paired"); return@coroutineScope ended(FailReason.PROTOCOL, "expected paired, got ${msg::class.simpleName}")
                            }
                            if (msg.deviceSecret.size != 32) {
                                conn.close(1002, "bad secret"); return@coroutineScope ended(FailReason.PROTOCOL, "deviceSecret must be 32 bytes")
                            }
                            conn.close(1000, "paired")
                            return@coroutineScope Outcome.Paired(
                                Credentials(
                                    deviceId = msg.deviceId,
                                    deviceSecret = B64.encode(msg.deviceSecret),
                                    bridgeId = msg.bridgeId,
                                    bridgeName = msg.name,
                                    host = target.host,
                                    port = target.port,
                                ),
                            )
                        }
                        if (msg is Inbound.RelayInfo) onRelayInfo(msg.url)
                        msg.replyTo?.let { pending.remove(it)?.complete(msg) }
                        _incoming.emit(msg)
                    }

                    is WsEvent.Closed -> return@coroutineScope when {
                        !opened -> ended(FailReason.UNREACHABLE, "Mac closed the connection")
                        endpoint.viaRelay && ev.code == RELAY_MAC_OFFLINE -> ended(FailReason.UNREACHABLE, "Your Mac isn't connected to the relay")
                        endpoint.viaRelay && ev.code == RELAY_MAC_TIMEOUT -> ended(FailReason.TIMEOUT, "Your Mac didn't answer through the relay")
                        pairMode && keys != null -> ended(FailReason.CLOSED, "The Mac closed the pairing connection. Is the pairing window still open?")
                        else -> ended(FailReason.CLOSED, "closed (${ev.code}) ${ev.reason}".trim(), established = rs.established)
                    }

                    is WsEvent.Failure -> return@coroutineScope when {
                        rs.timedOut != null -> ended(FailReason.TIMEOUT, rs.timedOut ?: "timed out", established = rs.established)
                        !opened -> ended(FailReason.UNREACHABLE, "Can't reach $target (${ev.error.message ?: ev.error::class.simpleName})")
                        else -> ended(FailReason.CLOSED, ev.error.message ?: "connection lost", established = rs.established)
                    }
                }
            }
            ended(FailReason.CLOSED, "closed", established = rs.established)
        } finally {
            ticker.cancel()
            conn.close()
            if (live === conn) live = null
            failPending()
        }
    }

    private fun failPending() {
        val all = pending.values.toList()
        pending.clear()
        all.forEach { it.completeExceptionally(NotConnectedException()) }
    }

    companion object {
        /** Relay close codes (docs/RELAY.md). */
        const val RELAY_MAC_OFFLINE = 4404
        const val RELAY_MAC_TIMEOUT = 4408

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS) // the pairing hold can last minutes
            .writeTimeout(10, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS) // WebSocket-level pings keep NAT/wifi paths warm
            .build()
    }
}
