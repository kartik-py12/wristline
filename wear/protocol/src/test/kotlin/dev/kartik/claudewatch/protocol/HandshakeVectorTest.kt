package dev.kartik.claudewatch.protocol

import dev.kartik.claudewatch.protocol.Vectors.arr
import dev.kartik.claudewatch.protocol.Vectors.l
import dev.kartik.claudewatch.protocol.Vectors.s
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Checks the Kotlin implementation against vectors computed by Node/OpenSSL. */
class HandshakeVectorTest {
    @Test fun keyScheduleMatchesNode() {
        for (v in Vectors.all) {
            val z = P256.ecdh(TestKeys.privateFromHex(v.s("watchPriv")), Hex.decode(v.s("bridgePub")))
            assertEquals(v.s("name"), v.s("z"), Hex.encode(z))
            val t = KeySchedule.transcript(Hex.decode(v.s("watchPub")), Hex.decode(v.s("bridgePub")), Hex.decode(v.s("watchNonce")), Hex.decode(v.s("bridgeNonce")))
            assertEquals(v.s("t"), Hex.encode(t))
            val keys = KeySchedule.derive(z, t, Hex.decode(v.s("secretHex")))
            assertEquals(v.s("k_w2b"), Hex.encode(keys.watchToBridge))
            assertEquals(v.s("k_b2w"), Hex.encode(keys.bridgeToWatch))
            assertEquals(v.s("c_w"), Hex.encode(keys.confirmWatch))
            assertEquals(v.s("c_b"), Hex.encode(keys.confirmBridge))
            assertEquals(v.s("confirmWatch"), B64.encode(KeySchedule.confirmMac(keys.confirmWatch, t)))
            assertEquals(v.s("confirmBridge"), B64.encode(KeySchedule.confirmMac(keys.confirmBridge, t)))
        }
    }

    @Test fun watchHandshakeMatchesNode() {
        for (v in Vectors.all) {
            val pair = v.s("name") == "pair"
            val hs = WatchHandshake(
                mode = if (pair) HelloMode.PAIR else HelloMode.AUTH,
                secret = Hex.decode(v.s("secretHex")),
                deviceId = if (pair) null else "dev-1",
                deviceName = "Galaxy Watch7",
                keyPair = TestKeys.keyPair(v.s("watchPriv"), v.s("watchPub")),
                nonce = Hex.decode(v.s("watchNonce")),
            )
            val hello = hs.hello()
            assertEquals(v.s("watchPub"), Hex.encode(B64.decode(hello.str("pub")!!)))
            assertEquals(if (pair) "pair" else "auth", hello.str("mode"))
            assertEquals(pair, hello["deviceId"] == null)

            val bridgeHello = BridgeHello.parse(buildJsonObject {
                put("t", "hello"); put("v", 1); put("bridgeId", "a1b2c3d4"); put("name", "Test Mac")
                put("pub", B64.encode(Hex.decode(v.s("bridgePub")))); put("nonce", B64.encode(Hex.decode(v.s("bridgeNonce"))))
            })
            val keys = hs.deriveKeys(bridgeHello)
            assertEquals(v.s("confirmWatch"), hs.confirm(keys).str("mac"))
            assertTrue(hs.verifyBridgeConfirm(keys, v.s("confirmBridge")))
            assertFalse(hs.verifyBridgeConfirm(keys, v.s("confirmWatch")))
            assertFalse(hs.verifyBridgeConfirm(keys, "not base64!"))

            // Watch -> bridge frames are deterministic (fixed key + counter nonce): must match Node byte for byte.
            val tx = SecureChannel.forWatch(keys)
            for (f in v.arr("w2b").map { it.jsonObject }) {
                assertEquals(f.l("counter").toInt(), v.arr("w2b").indexOf(f))
                assertEquals(f.s("frameHex"), Hex.encode(tx.seal(f.s("plaintext").toByteArray())))
            }
            // Bridge -> watch frame from Node must open and parse to `paired`.
            val rx = SecureChannel.forWatch(keys)
            val b2w = v.arr("b2w")[0].jsonObject
            val plain = String(rx.open(Hex.decode(b2w.s("frameHex"))))
            assertEquals(b2w.s("plaintext"), plain)
            val paired = Wire.parse(plain) as Inbound.Paired
            assertArrayEquals(ByteArray(32) { 0x42 }, paired.deviceSecret)
            assertEquals("a1b2c3d4", paired.bridgeId)
        }
    }

    @Test fun wrongCodeGivesDifferentKeys() {
        val v = Vectors.all.first { it.s("name") == "pair" }
        val z = Hex.decode(v.s("z")); val t = Hex.decode(v.s("t"))
        val good = KeySchedule.derive(z, t, "48217730".toByteArray())
        val bad = KeySchedule.derive(z, t, "48217731".toByteArray())
        assertFalse(good.confirmWatch.contentEquals(bad.confirmWatch))
        assertFalse(good.watchToBridge.contentEquals(bad.watchToBridge))
    }

    @Test(expected = ProtocolException::class) fun rejectsOtherVersion() {
        val v = Vectors.all.first()
        BridgeHello.parse(buildJsonObject {
            put("t", "hello"); put("v", 2); put("bridgeId", "x"); put("name", "x")
            put("pub", B64.encode(Hex.decode(v.s("bridgePub")))); put("nonce", B64.encode(ByteArray(16)))
        })
    }
}
