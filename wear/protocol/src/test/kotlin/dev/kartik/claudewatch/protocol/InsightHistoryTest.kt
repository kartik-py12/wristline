package dev.kartik.claudewatch.protocol

import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue

class InsightHistoryTest {
    private fun ev(ts: Long, text: String) = """{"ts":$ts,"kind":"assistant_text","text":"$text"}"""

    @Test fun parsesInsightAndKeepsOldRepliesWhilePending() {
        val store = SessionStore()
        val first = Wire.parse("""{"t":"session.insight","sessionId":"s","summary":"Fixed login.","replies":["Run the tests","","Commit it"],"pending":false}""")
        assertTrue(first is Inbound.Insight)
        store.apply(first)
        assertEquals(listOf("Run the tests", "Commit it"), store.state.value.insights["s"]?.replies)
        // A pending reply with nothing new keeps what we had.
        store.apply(Wire.parse("""{"t":"session.insight","id":"r1","sessionId":"s","summary":"","replies":[],"pending":true}"""))
        val st = store.state.value.insights["s"]!!
        assertEquals("Fixed login.", st.summary)
        assertEquals(listOf("Run the tests", "Commit it"), st.replies)
        assertTrue(st.pending)
    }

    @Test fun historyPrependsOlderEventsWithoutDuplicates() {
        val store = SessionStore()
        store.apply(Wire.parse("""{"t":"session.snapshot","id":"a","session":{"id":"s"},"events":[${ev(20, "b")},${ev(30, "c")}]}"""))
        // The bridge returns events at or before the boundary, so the boundary event comes back too.
        val h = Wire.parse("""{"t":"session.history","id":"r","sessionId":"s","events":[${ev(10, "a")},${ev(20, "b")}],"more":true}""")
        assertTrue(h is Inbound.History)
        store.apply(h)
        assertEquals(listOf("a", "b", "c"), store.state.value.events["s"]!!.map { it.text })
        assertEquals(true, store.state.value.historyMore["s"])
        store.apply(Wire.parse("""{"t":"session.history","sessionId":"s","events":[],"more":false}"""))
        assertFalse(store.state.value.historyMore["s"]!!)
    }

    @Test fun outboundShapes() {
        assertEquals("""{"t":"session.history","id":"1","sessionId":"s","before":42,"limit":40}""", Out.history("1", "s", 42).toString())
        assertEquals("""{"t":"session.insight","id":"2","sessionId":"s"}""", Out.insight("2", "s").toString())
        val s = Wire.json.decodeFromString(Session.serializer(), """{"id":"x","open":true,"controllable":{"terminal":true}}""")
        assertTrue(s.open && s.controllable.terminal)
    }
}
