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
    /** Claude's summary + suggested replies per session (from session.insight). */
    val insights: Map<String, InsightState> = emptyMap(),
    /** Whether older history exists before the oldest event we hold, per session (unknown = absent). */
    val historyMore: Map<String, Boolean> = emptyMap(),
    /** Claude accounts on the Mac with their usage (empty until the bridge sends them). */
    val accounts: List<Account> = emptyList(),
    val activeAccountId: String? = null,
) {
    val activeAccount: Account? get() = accounts.firstOrNull { it.id == activeAccountId } ?: accounts.firstOrNull { it.active }

    fun account(id: String?): Account? = id?.let { a -> accounts.firstOrNull { it.id == a } }

    /** Needs-you first, then working, then done; most recent activity first inside each group. */
    val sortedSessions: List<Session>
        get() = sessions.values.sortedWith(
            compareBy<Session> { it.state.rank }.thenByDescending { it.lastActivityAt ?: it.startedAt ?: 0L },
        )

    val counts: Counts
        get() {
            var working = 0; var needs = 0; var idle = 0
            for (s in sessions.values) when {
                s.state.needsYou -> needs++
                s.state == SessionStatus.WORKING -> working++
                else -> idle++
            }
            return Counts(working, needs, idle)
        }

    fun permissionFor(session: Session): PermissionRequest? =
        session.pendingPermissionId?.let { permissions[it] }
            ?: permissions.values.firstOrNull { it.sessionId == session.id }
}

/** `idle` counts every session that is neither working nor waiting on you (paused or finished). */
data class Counts(val working: Int, val needsYou: Int, val idle: Int)

data class InsightState(val summary: String = "", val replies: List<String> = emptyList(), val pending: Boolean = false, val failed: Boolean = false)

/** Things the app reacts to with haptics and notifications. */
sealed interface Signal {
    data class PermissionAsked(val request: PermissionRequest) : Signal
    data class PermissionGone(val requestId: String, val decision: String, val by: String) : Signal
    data class NeedsInput(val session: Session) : Signal
    data class Done(val session: Session) : Signal
    data class Usage(val alert: UsageAlert) : Signal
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
                    s.copy(events = s.events + (msg.sessionId to list.takeLast(capFor(s, msg.sessionId))))
                }
                is Inbound.Insight -> {
                    val prev = s.insights[msg.sessionId]
                    // A "pending" reply carries the cached (maybe older) insight; keep what we have if it's empty.
                    val next = InsightState(
                        summary = msg.summary.ifBlank { prev?.summary ?: "" },
                        replies = msg.replies.ifEmpty { prev?.replies ?: emptyList() },
                        pending = msg.pending,
                        failed = msg.failed,
                    )
                    s.copy(insights = s.insights + (msg.sessionId to next))
                }
                is Inbound.History -> {
                    val have = s.events[msg.sessionId].orEmpty()
                    val seen = have.mapTo(HashSet()) { Triple(it.ts, it.kind, it.text) }
                    val older = msg.events.filter { Triple(it.ts, it.kind, it.text) !in seen }
                    val merged = (older + have).takeLast(MAX_HISTORY_EVENTS)
                    s.copy(
                        events = s.events + (msg.sessionId to merged),
                        historyMore = s.historyMore + (msg.sessionId to msg.more),
                    )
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
                is Inbound.Accounts -> s.copy(accounts = msg.accounts, activeAccountId = msg.activeId ?: msg.accounts.firstOrNull { it.active }?.id)
                is Inbound.AccountsUpdated -> s.copy(accounts = msg.accounts, activeAccountId = msg.activeId ?: msg.accounts.firstOrNull { it.active }?.id)
                is Inbound.AccountAlertMsg -> {
                    signals += Signal.Usage(msg.alert)
                    s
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
        /** Once the user scrolls back through history, keep more for that session. */
        const val MAX_HISTORY_EVENTS = 1000

        private fun capFor(s: WatchState, sessionId: String) = if (s.historyMore.containsKey(sessionId)) MAX_HISTORY_EVENTS else MAX_EVENTS
        const val EXPIRY_GRACE_MS = 5_000L
    }
}
