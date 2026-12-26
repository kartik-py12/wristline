package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

data class AckResult(
    val ok: Boolean,
    val via: String? = null,
    val error: String? = null,
    val sessionId: String? = null,
    val moved: List<MoveResult> = emptyList(),
)

/**
 * Glue between [WatchClient] and [SessionStore]: feeds every message into the store, refreshes
 * the session list and re-subscribes open sessions after each (re)connect, and exposes typed
 * request helpers for the UI.
 */
class WatchCore(
    val client: WatchClient,
    private val scope: CoroutineScope,
    val store: SessionStore = SessionStore(),
) {
    private val _signals = MutableSharedFlow<Signal>(extraBufferCapacity = 64)
    val signals: SharedFlow<Signal> = _signals.asSharedFlow()
    val state: StateFlow<WatchState> get() = store.state
    val connection: StateFlow<ConnState> get() = client.state

    private val subscriptions = ConcurrentHashMap.newKeySet<String>()

    init {
        scope.launch {
            client.incoming.collect { msg -> store.apply(msg).forEach { _signals.emit(it) } }
        }
        scope.launch {
            client.state
                .map { (it as? ConnState.Connected)?.bridgeId }
                .distinctUntilChanged()
                .filterIsInstance<String>()
                .collect { onConnected() }
        }
    }

    private suspend fun onConnected() {
        refresh()
        refreshAccounts()
        subscriptions.forEach { id -> runCatching { client.request { Out.subscribe(it, id) } } }
    }

    // Replies also flow through `incoming`; applying them here too (idempotent) means callers see
    // the new state as soon as the suspend function returns.
    suspend fun refresh(): Boolean = runCatching {
        val r = client.request { Out.sessionsList(it) }
        if (r is Inbound.Sessions) store.apply(r)
        r is Inbound.Sessions
    }.getOrDefault(false)

    /** Subscribes to a session's snapshot + event stream; kept across reconnects until [unsubscribe]. */
    suspend fun subscribe(sessionId: String): Boolean {
        subscriptions += sessionId
        return runCatching {
            val r = client.request { Out.subscribe(it, sessionId) }
            if (r is Inbound.Snapshot) store.apply(r)
            r is Inbound.Snapshot
        }.getOrDefault(false)
    }

    fun unsubscribe(sessionId: String) {
        subscriptions -= sessionId
        client.send(Out.unsubscribe(sessionId))
    }

    /** Ask for the session's summary + suggested replies; the fresh one may arrive later as a push. */
    suspend fun requestInsight(sessionId: String): Boolean = runCatching {
        val r = client.request { Out.insight(it, sessionId) }
        if (r is Inbound.Insight) store.apply(r)
        r is Inbound.Insight
    }.getOrDefault(false)

    /** Load the page of events before the oldest one held. Returns false when there was nothing older or it failed. */
    suspend fun loadOlder(sessionId: String, limit: Int = 40): Boolean = runCatching {
        val oldest = store.state.value.events[sessionId]?.firstOrNull()?.ts
        val r = client.request { Out.history(it, sessionId, oldest, limit) }
        if (r is Inbound.History) {
            val before = store.state.value.events[sessionId]?.size ?: 0
            store.apply(r)
            (store.state.value.events[sessionId]?.size ?: 0) > before
        } else false
    }.getOrDefault(false)

    /** Folders on the Mac to start a new session in, most recent first. */
    suspend fun projects(): List<Project> = runCatching {
        (client.request { Out.projectsList(it) } as? Inbound.Projects)?.projects.orEmpty()
    }.getOrDefault(emptyList())

    /** Claude accounts and their usage. Older bridges don't know the message: the list stays empty. */
    suspend fun refreshAccounts(): Boolean = runCatching {
        val r = client.request { Out.accountsList(it) }
        if (r is Inbound.Accounts) store.apply(r)
        r is Inbound.Accounts
    }.getOrDefault(false)

    /** New sessions start on [accountId]; [move] lists idle sessions to resume there. */
    suspend fun switchAccount(accountId: String, move: List<String> = emptyList()): AckResult =
        ack { Out.accountSwitch(it, accountId, move) }

    /** Start a Claude Code background session in [cwd] with a first prompt. */
    suspend fun createSession(cwd: String, prompt: String): AckResult = ack { Out.sessionCreate(it, cwd, prompt) }

    suspend fun sendPrompt(sessionId: String, text: String): AckResult = ack { Out.promptSend(it, sessionId, text) }
    suspend fun interrupt(sessionId: String): AckResult = ack { Out.interrupt(it, sessionId) }
    suspend fun respondPermission(requestId: String, allow: Boolean, message: String? = null): AckResult =
        ack { Out.permissionRespond(it, requestId, allow, message) }

    suspend fun sttStart(streamId: String, language: String? = null): AckResult = ack { Out.sttStart(it, streamId, language) }
    fun sttAudio(streamId: String, pcm16le: ByteArray): Boolean = client.send(Out.sttAudio(streamId, pcm16le))
    fun sttStop(streamId: String): Boolean = client.send(Out.sttStop(streamId))

    fun clear() {
        subscriptions.clear()
        store.clear()
    }

    private suspend fun ack(build: (String) -> kotlinx.serialization.json.JsonObject): AckResult = try {
        when (val r = client.request(build)) {
            is Inbound.Ack -> AckResult(r.ok, r.via, r.error, r.sessionId, r.moved)
            is Inbound.Error -> AckResult(false, error = r.message.ifBlank { r.code })
            else -> AckResult(false, error = "unexpected reply")
        }
    } catch (e: NotConnectedException) {
        AckResult(false, error = "Not connected to your Mac")
    } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
        AckResult(false, error = "Your Mac didn't answer")
    }
}
