package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RevokeTest {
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

    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    @Test fun tokenMatchesTheBridgeVector() {
        // Same vector as bridge/test/revoke.test.ts: deviceSecret = 32 x 0x07, deviceId = "d1".
        val tok = Revoke.token(ByteArray(32) { 7 }, "d1")
        assertEquals("6f6a160ff3f365569a8677fa26882b37de624cafcdcda6ae41beec7722e6aab3", hex(tok))
    }

    @Test fun pendingKeepsNoSecret() {
        val secret = ByteArray(32) { 7 }
        val creds = Credentials("d1", B64.encode(secret), "a1b2c3d4", "Mac", "192.168.1.5", 47821, relayUrl = "wss://r.example.com")
        val p = Revoke.pendingFor(creds)
        assertEquals("d5a4b0772967b070edaa1a2d8c8dc9865ecd0d990d7caeaaefc1c0a985f3d960", p.relayRoom)
        val json = Wire.json.encodeToString(PendingRevoke.serializer(), p)
        assertFalse("secret must not be kept", json.contains(creds.deviceSecret))
        val noRelay = Revoke.pendingFor(creds.copy(relayUrl = null))
        assertNull(noRelay.relayRoom)
        assertEquals("revoke", Revoke.frame(p).str("t"))
    }

    private fun paired(client: WatchClient): Credentials = runBlocking {
        var stored: Credentials? = null
        val code = PairingCode.generate()
        client.pair(HostPort(bridge.host, bridge.port), code) { stored = it }
        withTimeout(5_000) { client.state.first { it is ConnState.AwaitingMac } }
        bridge.typedCode.complete(code.digits)
        withTimeout(5_000) { client.state.first { it is ConnState.Connected } }
        stored!!
    }

    @Test fun unpairOnMacOverTheLiveConnection() = runBlocking {
        val client = WatchClient(scope = scope, deviceName = "Galaxy Watch7", timings = fast)
        val creds = paired(client)
        bridge.awaitLive()
        assertTrue(client.unpairOnMac())
        assertFalse(bridge.devices.containsKey(creds.deviceId))
        client.disconnect()
        // Not connected: false, never throws.
        assertFalse(client.unpairOnMac())
    }

    @Test fun pendingRevokeLaterOverTheLan() = runBlocking {
        val client = WatchClient(scope = scope, deviceName = "Galaxy Watch7", timings = fast)
        val creds = paired(client)
        client.disconnect()
        val p = Revoke.pendingFor(creds)

        // A wrong token is final but deletes nothing.
        val wrong = p.copy(token = B64.encode(ByteArray(32)))
        assertEquals(RevokeResult.BAD_TOKEN, Revoke.send(wrong))
        assertTrue(bridge.devices.containsKey(creds.deviceId))

        assertEquals(RevokeResult.REVOKED, Revoke.send(p))
        assertFalse(bridge.devices.containsKey(creds.deviceId))
        assertEquals(listOf(creds.deviceId), bridge.revoked.toList())
        // Again (the answer was lost the first time): still fine.
        assertEquals(RevokeResult.REVOKED, Revoke.send(p))
    }

    @Test fun pendingRevokeFallsBackToTheRelayRoom() = runBlocking {
        val client = WatchClient(scope = scope, deviceName = "Galaxy Watch7", timings = fast)
        val creds = paired(client)
        client.disconnect()
        // The Mac's direct address is dead; the fake bridge doubles as the relay.
        val p = Revoke.pendingFor(creds.copy(relayUrl = "ws://${bridge.host}:${bridge.port}")).copy(host = "127.0.0.1", port = 1)
        assertEquals(RevokeResult.REVOKED, Revoke.send(p, timeoutMs = 3_000))
        assertEquals(listOf("/v1/join/${p.relayRoom}"), bridge.relayJoins.toList())
    }

    @Test fun unreachableEverywhereMeansTryLater() = runBlocking {
        val p = PendingRevoke("a1b2c3d4", "Mac", "d1", B64.encode(ByteArray(32)), "127.0.0.1", 1)
        assertEquals(RevokeResult.UNREACHABLE, Revoke.send(p, timeoutMs = 2_000))
    }
}
