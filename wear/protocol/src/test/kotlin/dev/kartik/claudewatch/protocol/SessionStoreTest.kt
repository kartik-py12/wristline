package dev.kartik.claudewatch.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionStoreTest {
    private fun s(id: String, status: String, last: Long) = Session(id = id, name = id, status = status, lastActivityAt = last)

    @Test fun sortsNeedsYouFirstThenRecent() {
        val store = SessionStore()
        store.apply(Inbound.Sessions("w1", listOf(
            s("done", "idle", 50), s("work-old", "working", 10), s("work-new", "working", 40),
            s("ask", "needs_permission", 1), s("input", "waiting_input", 5), s("ended", "ended", 99),
        )))
        assertEquals(listOf("ask", "input", "work-new", "work-old", "done", "ended"), store.state.value.sortedSessions.map { it.id })
        assertEquals(Counts(working = 2, needsYou = 2, done = 2), store.state.value.counts)
    }

    @Test fun emitsTransitionSignals() {
        val store = SessionStore()
        store.apply(Inbound.Sessions(null, listOf(s("a", "working", 1))))
        assertTrue(store.apply(Inbound.SessionUpdated(s("a", "working", 2))).isEmpty())
        assertTrue(store.apply(Inbound.SessionUpdated(s("a", "waiting_input", 3))).single() is Signal.NeedsInput)
        assertTrue(store.apply(Inbound.SessionUpdated(s("a", "working", 4))).isEmpty())
        assertTrue(store.apply(Inbound.SessionUpdated(s("a", "idle", 5))).single() is Signal.Done)
        // A brand-new session never fires.
        assertTrue(store.apply(Inbound.SessionUpdated(s("b", "waiting_input", 6))).isEmpty())
    }

    @Test fun permissionLifecycle() {
        val store = SessionStore()
        val req = PermissionRequest("r1", "a", "a", "Bash", "ls", "ls", 1000)
        assertTrue(store.apply(Inbound.Permission(req)).single() is Signal.PermissionAsked)
        assertTrue(store.apply(Inbound.Permission(req)).isEmpty()) // duplicate broadcast
        assertEquals(1, store.state.value.permissions.size)
        val sig = store.apply(Inbound.PermissionResolved("r1", "allow", "terminal")).single() as Signal.PermissionGone
        assertEquals("terminal", sig.by)
        assertTrue(store.state.value.permissions.isEmpty())
        assertEquals("allow", store.state.value.resolved["r1"]?.decision)
    }

    @Test fun expiresPermissions() {
        val store = SessionStore()
        store.apply(Inbound.Permission(PermissionRequest("r1", "a", "a", "Bash", "", "", 10_000)))
        store.apply(Inbound.Permission(PermissionRequest("r2", "a", "a", "Bash", "", "", null)))
        store.expirePermissions(10_000 + SessionStore.EXPIRY_GRACE_MS + 1)
        assertEquals(setOf("r2"), store.state.value.permissions.keys)
    }

    @Test fun eventsAreCappedAndRemovedWithSession() {
        val store = SessionStore()
        store.apply(Inbound.Snapshot("w", s("a", "working", 1), emptyList()))
        repeat(SessionStore.MAX_EVENTS + 20) { store.apply(Inbound.SessionEvent("a", Event(ts = it.toLong(), text = "e$it"))) }
        val ev = store.state.value.events["a"]!!
        assertEquals(SessionStore.MAX_EVENTS, ev.size)
        assertEquals("e${SessionStore.MAX_EVENTS + 19}", ev.last().text)
        store.apply(Inbound.SessionRemoved("a"))
        assertTrue(store.state.value.events.isEmpty() && store.state.value.sessions.isEmpty())
    }
}
