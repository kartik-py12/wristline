package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class WatchClientIntegrationTest {
    private lateinit var bridge: FakeBridge
    private lateinit var scope: CoroutineScope
    private val fast = Timings(pingIntervalMs = 300, silenceTimeoutMs = 1_500, handshakeTimeoutMs = 3_000,
        requestTimeoutMs = 3_000, backoffInitialMs = 50, backoffMaxMs = 200, tickMs = 50)

    @Before fun setUp() {
        bridge = FakeBridge().apply { start() }
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }

    @After fun tearDown() {
        scope.cancel()
        bridge.close()
    }

    private fun client(timings: Timings = fast) = WatchClient(scope = scope, deviceName = "Galaxy Watch7", timings = timings)
    private val target get() = HostPort(bridge.host, bridge.port)

    private suspend inline fun <reified T : ConnState> WatchClient.await(ms: Long = 5_000): T =
        withTimeout(ms) { state.first { it is T } } as T

    private fun pairedCreds(client: WatchClient): Credentials = runBlocking {
        var stored: Credentials? = null
        val code = PairingCode.generate()
        client.pair(target, code) { stored = it }
        client.await<ConnState.AwaitingMac>()
        bridge.typedCode.complete(code.digits)
        client.await<ConnState.Connected>()
        stored!!
    }

    @Test fun pairThenAuthThenTraffic() = runBlocking {
        bridge.sessions += sessionJson("demo-api", "working")
        val client = client()
        val core = WatchCore(client, scope)
        val creds = pairedCreds(client)
        assertEquals(bridge.bridgeId, creds.bridgeId)
        assertEquals(32, B64.decode(creds.deviceSecret).size)
        assertTrue(bridge.devices.containsKey(creds.deviceId))
        // Pairing socket closes, a fresh auth socket carries the traffic.
        assertEquals(2, bridge.connections.size)

        withTimeout(3_000) { core.state.first { "demo-api" in it.sessions } }

        // UNDISPATCHED: subscribe to the (non-replaying) signal flow before the update is sent.
        val signal = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { withTimeout(3_000) { core.signals.first() } }
        bridge.awaitLive().send(buildJsonObject { put("t", "session.updated"); put("session", sessionJson("demo-api", "waiting_input")) })
        assertTrue(signal.await() is Signal.NeedsInput)

        val ack = core.sendPrompt("demo-api", "Run the tests")
        assertEquals(AckResult(true, "tmux", null), ack)
        assertTrue(bridge.received.any { it.str("t") == "prompt.send" && it.str("text") == "Run the tests" })

        assertTrue(core.subscribe("demo-api"))
        assertEquals(1, core.state.value.events["demo-api"]?.size)

        val stt = core.sttStart("stream-1")
        assertFalse(stt.ok)
        assertEquals("no_deepgram_key", stt.error)
        client.disconnect()
    }

    @Test fun keepsAliveWithPings() = runBlocking {
        val client = client()
        pairedCreds(client)
        Thread.sleep(2_500) // longer than silenceTimeout; pings + pongs keep it up
        assertTrue(client.state.value is ConnState.Connected)
        assertTrue(bridge.received.count { it.str("t") == "ping" } >= 3)
        client.disconnect()
    }

    @Test fun silentBridgeIsDroppedAndRetried() = runBlocking {
        val client = client()
        pairedCreds(client)
        bridge.answerPings = false
        val r = client.await<ConnState.Retrying>(4_000)
        assertEquals(FailReason.TIMEOUT, r.reason)
        bridge.answerPings = true
        client.await<ConnState.Connected>()
        client.disconnect()
    }

    @Test fun reconnectsAfterDrop() = runBlocking {
        val client = client()
        pairedCreds(client)
        val before = bridge.connections.size
        bridge.awaitLive().ws.close(1001, "bridge restarting") // server-side cancel() is unsupported in MockWebServer
        client.await<ConnState.Retrying>()
        client.await<ConnState.Connected>()
        assertTrue(bridge.connections.size > before)
        client.disconnect()
    }

    @Test fun rejectsBadCounter() = runBlocking {
        val client = client()
        pairedCreds(client)
        bridge.awaitLive().sendWithWrongCounter()
        val r = client.await<ConnState.Retrying>()
        assertEquals(FailReason.PROTOCOL, r.reason)
        client.disconnect()
    }

    @Test fun wrongCodeFails() = runBlocking {
        val client = client()
        client.pair(target, PairingCode("11112222")) { error("must not pair") }
        client.await<ConnState.AwaitingMac>()
        bridge.typedCode.complete("11112223")
        assertEquals(FailReason.BAD_CODE, client.await<ConnState.Failed>().reason)
    }

    @Test fun notPairingFails() = runBlocking {
        bridge.pairingOpen = false
        val client = client()
        client.pair(target, PairingCode.generate()) { error("must not pair") }
        assertEquals(FailReason.NOT_PAIRING, client.await<ConnState.Failed>().reason)
    }

    @Test fun unknownDeviceFails() = runBlocking {
        val client = client()
        client.connect(Credentials("nope", B64.encode(ByteArray(32)), bridge.bridgeId, "Test Mac", bridge.host, bridge.port))
        assertEquals(FailReason.BAD_DEVICE, client.await<ConnState.Failed>().reason)
    }

    @Test fun wrongBridgeIdFails() = runBlocking {
        val client = client()
        val creds = pairedCreds(client)
        client.disconnect()
        client.connect(creds.copy(bridgeId = "deadbeef"))
        assertEquals(FailReason.WRONG_MAC, client.await<ConnState.Failed>().reason)
    }

    @Test fun unreachableRetries() = runBlocking {
        val client = client()
        client.connect(Credentials("d", B64.encode(ByteArray(32)), "a1b2c3d4", "Mac", "127.0.0.1", 1))
        assertEquals(FailReason.UNREACHABLE, client.await<ConnState.Retrying>().reason)
        client.disconnect()
    }

    @Test fun publicHostIsRefused() = runBlocking {
        val client = client()
        client.connect(Credentials("d", B64.encode(ByteArray(32)), "a1b2c3d4", "Mac", "8.8.8.8", 47821))
        assertEquals(FailReason.NOT_ALLOWED, client.await<ConnState.Failed>().reason)
    }

    @Test fun fallsBackToRelayWhenTheMacIsUnreachable() = runBlocking {
        val client = client()
        val creds = pairedCreds(client)
        client.disconnect()
        // The Mac's LAN address doesn't answer (watch on LTE); the relay does.
        val away = creds.copy(port = 1, relayUrl = "ws://127.0.0.1:${bridge.port}")
        client.connect(away)
        val st = client.await<ConnState.Connected>()
        assertTrue(st.viaRelay)
        assertEquals("/v1/join/${Relay.room(creds)}", bridge.relayJoins.last())
        bridge.awaitLive()
        assertTrue(client.request { Out.ping(it) } is Inbound.Pong)
        client.disconnect()
    }

    @Test fun relayMessageReachesTheApp() = runBlocking {
        val client = client()
        pairedCreds(client)
        val conn = bridge.awaitLive()
        val seen = async { withTimeout(3_000) { client.incoming.first { it is Inbound.RelayInfo } } }
        conn.send(buildJsonObject { put("t", "relay"); put("url", "wss://relay.example.com") })
        assertEquals("wss://relay.example.com", (seen.await() as Inbound.RelayInfo).url)
        client.disconnect()
    }

    @Test fun bothRoutesDownKeepsRetrying() = runBlocking {
        val client = client()
        // No relay server at all on this port: unreachable on both routes, still retrying.
        client.connect(Credentials("d", B64.encode(ByteArray(32)), "a1b2c3d4", "Mac", "127.0.0.1", 1, relayUrl = "ws://127.0.0.1:2"))
        assertEquals(FailReason.UNREACHABLE, client.await<ConnState.Retrying>().reason)
        client.disconnect()
    }

    @Test fun publicPlainRelayIsIgnored() = runBlocking {
        val client = client()
        val creds = pairedCreds(client)
        client.disconnect()
        bridge.relayJoins.clear()
        client.connect(creds.copy(port = 1, relayUrl = "ws://8.8.8.8:80"))
        client.await<ConnState.Retrying>()
        assertTrue(bridge.relayJoins.isEmpty())
        client.disconnect()
    }
}
