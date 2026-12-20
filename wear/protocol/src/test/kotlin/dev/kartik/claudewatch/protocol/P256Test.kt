package dev.kartik.claudewatch.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class P256Test {
    @Test fun rawRoundTrip() {
        repeat(20) {
            val kp = P256.generateKeyPair()
            val raw = P256.rawPublic(kp.public)
            assertEquals(65, raw.size)
            assertEquals(0x04.toByte(), raw[0])
            assertArrayEquals(raw, P256.rawPublic(P256.publicFromRaw(raw)))
        }
    }

    @Test fun ecdhAgreesBothWays() {
        val a = P256.generateKeyPair()
        val b = P256.generateKeyPair()
        val z1 = P256.ecdh(a.private, P256.rawPublic(b.public))
        val z2 = P256.ecdh(b.private, P256.rawPublic(a.public))
        assertEquals(32, z1.size)
        assertArrayEquals(z1, z2)
    }

    @Test fun generatorPointParses() {
        // d = 1 -> Q = G (from the Node vector file, matches SEC 2 G).
        val g = "046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"
        assertEquals(g, Hex.encode(P256.rawPublic(P256.publicFromRaw(Hex.decode(g)))))
    }

    @Test(expected = ProtocolException::class) fun rejectsPointOffCurve() {
        val raw = P256.rawPublic(P256.generateKeyPair().public)
        raw[64] = (raw[64].toInt() xor 1).toByte()
        P256.publicFromRaw(raw)
    }

    @Test(expected = ProtocolException::class) fun rejectsCompressedPoint() {
        val raw = P256.rawPublic(P256.generateKeyPair().public)
        P256.publicFromRaw(byteArrayOf(0x02) + raw.copyOfRange(1, 33))
    }

    @Test(expected = ProtocolException::class) fun rejectsCoordinateAboveP() {
        P256.publicFromRaw(byteArrayOf(0x04) + ByteArray(64) { 0xff.toByte() })
    }

    @Test fun fixed32PadsAndStrips() {
        assertEquals(32, P256.fixed32(java.math.BigInteger.ONE).size)
        assertEquals(32, P256.fixed32(java.math.BigInteger("ff".repeat(32), 16)).size)
    }
}
