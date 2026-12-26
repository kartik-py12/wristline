package dev.kartik.claudewatch.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.security.SecureRandom

class SecureChannelTest {
    private fun keys(): SessionKeys {
        val r = SecureRandom()
        fun k() = ByteArray(32).also(r::nextBytes)
        return SessionKeys(k(), k(), k(), k(), k())
    }

    @Test fun roundTripBothDirections() {
        val k = keys()
        val watch = SecureChannel.forWatch(k)
        val bridge = SecureChannel.forBridge(k)
        repeat(100) { i ->
            val msg = """{"t":"ping","id":"w$i","pad":"${"x".repeat(i)}"}""".toByteArray()
            val frame = watch.seal(msg)
            assertEquals(12 + msg.size + 16, frame.size)
            assertEquals(1, java.nio.ByteBuffer.wrap(frame).int)
            assertEquals(i.toLong(), java.nio.ByteBuffer.wrap(frame, 4, 8).long)
            assertArrayEquals(msg, bridge.open(frame))
            val back = "{\"t\":\"pong\",\"id\":\"w$i\"}".toByteArray()
            assertArrayEquals(back, watch.open(bridge.seal(back)))
        }
    }

    @Test fun rejectsReplay() {
        val k = keys(); val w = SecureChannel.forWatch(k); val b = SecureChannel.forBridge(k)
        val f0 = w.seal("a".toByteArray())
        b.open(f0)
        expectFail { b.open(f0) }
    }

    @Test fun rejectsSkippedCounter() {
        val k = keys(); val w = SecureChannel.forWatch(k); val b = SecureChannel.forBridge(k)
        w.seal("a".toByteArray())
        expectFail { b.open(w.seal("b".toByteArray())) }
    }

    @Test fun rejectsTamper() {
        val k = keys(); val w = SecureChannel.forWatch(k); val b = SecureChannel.forBridge(k)
        val f = w.seal("hello".toByteArray())
        f[14] = (f[14].toInt() xor 0x01).toByte()
        expectFail { b.open(f) }
    }

    @Test fun rejectsReflectedFrame() {
        val k = keys(); val w = SecureChannel.forWatch(k)
        // A watch->bridge frame bounced back at the watch has the wrong direction prefix.
        expectFail { SecureChannel.forWatch(k).open(w.seal("x".toByteArray())) }
    }

    @Test fun rejectsShortFrame() {
        expectFail { SecureChannel.forWatch(keys()).open(ByteArray(27)) }
    }

    private fun expectFail(block: () -> Unit) {
        try { block(); fail("expected ProtocolException") } catch (e: ProtocolException) { /* ok */ }
    }
}
