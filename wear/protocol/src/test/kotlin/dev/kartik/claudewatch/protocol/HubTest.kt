package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HubTest {
    /** A 22-character QR secret (base64url, no padding) built from the bytes 0..15: a test value, not a key. */
    private val secret = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(16) { it.toByte() })

    @Test fun parsesThePairingQr() {
        val qr = QrPairing.parse("wristline://pair?v=1&id=abcd1234&addr=192.168.1.5%3A47821%2C100.101.1.2%3A47821&s=$secret&exp=1800000000")
        assertEquals("abcd1234", qr.bridgeId)
        assertEquals(listOf(HostPort("192.168.1.5", 47821), HostPort("100.101.1.2", 47821)), qr.addrs)
        assertEquals(1_800_000_000_000L, qr.expiresAtMs)
        assertEquals(22, qr.secretBytes().size)
        // URLSearchParams on the Mac leaves ':' and ',' encoded; plain ones parse too.
        assertEquals(qr.addrs, QrPairing.parse("wristline://pair?v=1&id=abcd1234&addr=192.168.1.5:47821,100.101.1.2:47821&s=$secret").addrs)
    }

    @Test fun rejectsWhatIsNotAPairingQr() {
        for (bad in listOf(
            "https://example.com/pair?v=1&id=abcd1234&addr=1.2.3.4:1&s=$secret",
            "wristline://pair?v=2&id=abcd1234&addr=1.2.3.4:1&s=$secret",
            "wristline://pair?v=1&id=ABCD&addr=1.2.3.4:1&s=$secret",
            "wristline://pair?v=1&id=abcd1234&addr=1.2.3.4:1&s=short",
            "wristline://pair?v=1&id=abcd1234&addr=nope&s=$secret",
            "not a uri at all",
        )) {
            try { QrPairing.parse(bad); fail(bad) } catch (e: ProtocolException) { /* expected */ }
        }
    }

    @Test fun hubHelloAndWelcomeOnTheWire() {
        val hello = Out.hubHello("h1", mapOf("notes" to 1..2), listOf("drafts"), "Phone", "0.1")
        assertEquals("""{"t":"hub.hello","id":"h1","apps":{"notes":[1,2]},"features":["drafts"],"client":{"name":"Phone","version":"0.1"}}""", Wire.encode(hello))
        val w = Wire.parse("""{"t":"hub.welcome","id":"h1","hub":{"version":1,"features":["scopes","qr-pair"]},"app":"notes","proto":2,"features":["drafts"],"scopes":["notes.read"],"policy":{"routes":["lan"]}}""")
        assertEquals(Inbound.HubWelcome("h1", "notes", 2, listOf("drafts"), listOf("notes.read"), listOf("lan"), 1, listOf("scopes", "qr-pair")), w)
        assertEquals("h1", w.replyTo)
    }

    @Test fun pairsWithTheQrSecret() = runBlocking {
        val bridge = FakeBridge().apply { start() }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val client = WatchClient(scope = scope, deviceName = "Phone")
            val qr = QrPairing(bridge.bridgeId, listOf(HostPort(bridge.host, bridge.port)), secret, 0)
            var stored: Credentials? = null
            client.pair(qr) { stored = it }
            withTimeout(5_000) { client.state.first { it is ConnState.AwaitingMac } }
            bridge.typedCode.complete(secret) // the fake checks the confirm with whatever it's given as S
            withTimeout(5_000) { client.state.first { it is ConnState.Connected } }
            assertTrue(bridge.devices.containsKey(stored!!.deviceId))
            assertFalse(stored!!.deviceSecret.isEmpty())
        } finally {
            scope.cancel()
            bridge.close()
        }
    }
}
