package dev.kartik.claudewatch.protocol

import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessagesTest {
    private val sessionJson = """
        {"id":"abc","name":"pulse-api","cwd":"/Users/k/code/pulse-api","branch":"feat/auth","status":"working",
         "startedAt":1766216400000,"lastActivityAt":1766217000000,"activity":"Running npm test",
         "lastMessage":"Tests pass. I'll commit next.",
         "todos":[{"content":"Add login route","status":"completed"},{"content":"Wire it","status":"in_progress"}],
         "pendingPermissionId":null,"controllable":{"tmux":true,"sdk":true},"model":"opus","futureField":42}
    """.trimIndent()

    @Test fun parsesSessionUpdatedFromSpec() {
        val m = Wire.parse("""{"t":"session.updated","session":$sessionJson}""") as Inbound.SessionUpdated
        with(m.session) {
            assertEquals("pulse-api", name)
            assertEquals(SessionStatus.WORKING, state)
            assertEquals(2, todos.size)
            assertEquals(1, todosDone)
            assertTrue(controllable.tmux)
            assertNull(pendingPermissionId)
        }
    }

    @Test fun toleratesMissingAndNullFields() {
        val m = Wire.parse("""{"t":"session.updated","session":{"id":"x","status":"weird","todos":null,"branch":null}}""") as Inbound.SessionUpdated
        assertEquals(SessionStatus.IDLE, m.session.state)
        assertEquals("x", m.session.displayName)
        assertTrue(m.session.todos.isEmpty())
    }

    @Test fun parsesSnapshotAndEvents() {
        val m = Wire.parse("""{"t":"session.snapshot","id":"w1","session":$sessionJson,"events":[
            {"ts":1,"kind":"user_prompt","text":"add login"},{"ts":2,"kind":"tool_result","text":"ok","tool":"Bash","ok":true}]}""") as Inbound.Snapshot
        assertEquals("w1", m.replyTo)
        assertEquals(2, m.events.size)
        assertEquals(true, m.events[1].ok)
    }

    @Test fun parsesPermissionWithVariousExpiry() {
        fun exp(v: String) = (Wire.parse("""{"t":"permission.request","requestId":"r1","sessionId":"abc","sessionName":"pulse-api",
            "tool":"Bash","summary":"npm install ws@8","detail":"npm install ws@8","expiresAt":$v}""") as Inbound.Permission).request.expiresAt
        assertEquals(1766217120000L, exp("1766217120000"))
        assertEquals(1766217120000L, exp("1766217120"))
        assertEquals(1766217120000L, exp("\"1766217120000\""))
        assertEquals(1766217120000L, exp("\"2025-12-20T07:52:00Z\""))
        assertNull(exp("null"))
    }

    @Test fun parsesAckErrorSttUnknown() {
        assertEquals(Inbound.Ack("w9", true, "tmux", null), Wire.parse("""{"t":"ack","id":"w9","ok":true,"via":"tmux"}"""))
        assertEquals(Inbound.SttResult("s1", "hello", false), Wire.parse("""{"t":"stt.result","streamId":"s1","text":"hello","isFinal":false}"""))
        assertEquals(Inbound.Error("bad_request", "nope", "w2"), Wire.parse("""{"t":"error","code":"bad_request","message":"nope","id":"w2"}"""))
        assertTrue(Wire.parse("""{"t":"something.new","x":1}""") is Inbound.Unknown)
    }

    @Test(expected = ProtocolException::class) fun malformedKnownTypeThrows() {
        Wire.parse("""{"t":"session.event","event":{"ts":1}}""")
    }

    @Test fun outboundShapes() {
        val p = Out.promptSend("w1", "abc", "run the tests")
        assertEquals("prompt.send", p["t"]!!.jsonPrimitive.content)
        assertEquals("run the tests", p["text"]!!.jsonPrimitive.content)
        val s = Out.sttStart("w2", "st1")
        assertEquals("16000", s["sampleRate"]!!.jsonPrimitive.content)
        assertEquals("linear16", s["encoding"]!!.jsonPrimitive.content)
        assertEquals("1", s["channels"]!!.jsonPrimitive.content)
        assertNull(s["language"])
        val r = Out.permissionRespond("w3", "r1", allow = false)
        assertEquals("deny", r["decision"]!!.jsonPrimitive.content)
        assertNull(r["message"])
        val a = Out.sttAudio("st1", byteArrayOf(1, 2, 3))
        assertEquals("AQID", a["data"]!!.jsonPrimitive.content)
    }
}
