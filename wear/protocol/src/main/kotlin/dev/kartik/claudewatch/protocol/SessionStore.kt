package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class WatchState(
    val sessions: Map<String, Session> = emptyMap(),
    /** Per-session event log, oldest first, capped at [SessionStore.MAX_EVENTS]. */
    val events: Map<String, List<Event>> = emptyMap(),
    /** Open permission requests by requestId. */
    val permissions: Map<String, PermissionRequest> = emptyMap(),
    /** Most recent resolutions by requestId, so an open approve screen can say who answered. */
    val resolved: Map<String, Inbound.PermissionResolved> = emptyMap(),
) {
    /** Needs-you first, then working, then done; most recent activity first inside each group. */
    val sortedSessions: List<Session>
        get() = sessions.values.sortedWith(
            compareBy<Session> { it.state.rank }.thenByDescending { it.lastActivityAt ?: it.startedAt ?: 0L },
        )

    val counts: Counts
        get() {
            var working = 0; var needs = 0; var done = 0
            for (s in sessions.values) when {
                s.state.needsYou -> needs++
                s.state == SessionStatus.WORKING -> working++
                else -> done++
            }
            return Counts(working, needs, done)
        }

    fun permissionFor(session: Session): PermissionRequest? =
        session.pendingPermissionId?.let { permissions[it] }
            ?: permissions.values.firstOrNull { it.sessionId == session.id }
}

data class Counts(val working: Int, val needsYou: Int, val done: Int)

/** Things the app reacts to with haptics and notifications. */
sealed interface Signal {
    data class PermissionAsked(val request: PermissionRequest) : Signal
    data class PermissionGone(val requestId: String, val decision: String, val by: String) : Signal
    data class NeedsInput(val session: Session) : Signal
    data class Done(val session: Session) : Signal
}

/** Pure reducer from bridge messages to [WatchState]. Thread-safe via atomic StateFlow updates. */
class SessionStore {
    private val _state = MutableStateFlow(WatchState())
    val state: StateFlow<WatchState> = _state.asStateFlow()

    fun clear() { _state.value = WatchState() }

    fun apply(msg: Inbound): List<Signal> {
        val signals = mutableListOf<Signal>()
        _state.update { s ->
            signals.clear() // update{} may retry the lambda; rebuild signals each time
            when (msg) {
                is Inbound.Sessions -> s.copy(
                    sessions = msg.sessions.associateBy { it.id },
                    events = s.events.filterKeys { id -> msg.sessions.any { it.id == id } },
                )
                is Inbound.Snapshot -> s.copy(
                    sessions = s.sessions + (msg.session.id to msg.session),
                    events = s.events + (msg.session.id to msg.events.takeLast(MAX_EVENTS)),
                )
                is Inbound.SessionEvent -> {
                    val list = (s.events[msg.sessionId] ?: emptyList()) + msg.event
                    s.copy(events = s.events + (msg.sessionId to list.takeLast(MAX_EVENTS)))
                }
                is Inbound.SessionUpdated -> {
                    val prev = s.sessions[msg.session.id]
                    transitionSignals(prev, msg.session)?.let(signals::add)
                    s.copy(sessions = s.sessions + (msg.session.id to msg.session))
                }
                is Inbound.SessionRemoved -> s.copy(
                    sessions = s.sessions - msg.sessionId,
                    events = s.events - msg.sessionId,
                )
                is Inbound.Permission -> {
                    if (!s.permissions.containsKey(msg.request.requestId)) signals += Signal.PermissionAsked(msg.request)
                    s.copy(permissions = s.permissions + (msg.request.requestId to msg.request))
                }
                is Inbound.PermissionResolved -> {
                    signals += Signal.PermissionGone(msg.requestId, msg.decision, msg.by)
                    s.copy(
                        permissions = s.permissions - msg.requestId,
                        resolved = (s.resolved + (msg.requestId to msg)).entries.toList().takeLast(20).associate { it.toPair() },
                    )
                }
                else -> s
            }
        }
        return signals.toList()
    }

    /** Drops permission requests whose deadline has passed (the bridge falls back to the terminal). */
    fun expirePermissions(nowMs: Long) {
        _state.update { s ->
            val keep = s.permissions.filterValues { it.expiresAt == null || it.expiresAt > nowMs - EXPIRY_GRACE_MS }
            if (keep.size == s.permissions.size) s else s.copy(permissions = keep)
        }
    }

    private fun transitionSignals(prev: Session?, next: Session): Signal? {
        if (prev == null) return null
        val from = prev.state
        val to = next.state
        return when {
            to == SessionStatus.WAITING_INPUT && from != SessionStatus.WAITING_INPUT -> Signal.NeedsInput(next)
            from == SessionStatus.WORKING && to.isDone -> Signal.Done(next)
            else -> null
        }
    }

    companion object {
        const val MAX_EVENTS = 200
        const val EXPIRY_GRACE_MS = 5_000L
    }
}
