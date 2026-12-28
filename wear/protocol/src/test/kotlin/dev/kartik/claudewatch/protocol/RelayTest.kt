package dev.kartik.claudewatch.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class RelayTest {
    // Same vector as bridge/test/relay.test.ts: deviceSecret = 32 x 0x07, deviceId = "d1".
    private val secret = ByteArray(32) { 7 }

    @Test fun hostKeyAndRoomMatchTheBridge() {
        val key = Relay.hostKey(secret, "d1").joinToString("") { "%02x".format(it) }
        assertEquals("a21dd212d13798360d4bbed991afc78b56ca76f87722f21cd1dbd9d82ef2fbc4", key)
        assertEquals("d5a4b0772967b070edaa1a2d8c8dc9865ecd0d990d7caeaaefc1c0a985f3d960", Relay.room(secret, "d1"))
    }

    @Test fun joinUrlTrimsSlashes() {
        val creds = Credentials("d1", B64.encode(secret), "a1b2c3d4", "Mac", "192.168.1.5", 47821)
        assertEquals("wss://r.example.com/v1/join/d5a4b0772967b070edaa1a2d8c8dc9865ecd0d990d7caeaaefc1c0a985f3d960", Relay.joinUrl("wss://r.example.com/", creds))
    }

    @Test fun onlyWssOnTheInternet() {
        assertNull(Relay.check("wss://relay.example.com"))
        assertNull(Relay.check("wss://relay.example.com:8443/base"))
        assertNull(Relay.check("ws://192.168.1.20:8080"))
        assertNull(Relay.check("ws://100.100.1.2"))
        assertNull(Relay.check("ws://box.tail123.ts.net"))
        assertNotNull(Relay.check("ws://relay.example.com"))
        assertNotNull(Relay.check("ws://8.8.8.8"))
        assertNotNull(Relay.check("https://relay.example.com"))
        assertNotNull(Relay.check("wss://relay.example.com/?a=1"))
        assertNotNull(Relay.check("nonsense"))
    }

    @Test fun hostPortDefaults() {
        assertEquals(HostPort("relay.example.com", 443), Relay.hostPort("wss://relay.example.com"))
        assertEquals(HostPort("10.0.0.2", 8080), Relay.hostPort("ws://10.0.0.2:8080"))
    }

    @Test fun relayMessageParses() {
        assertEquals(Inbound.RelayInfo("wss://r.example.com"), Wire.parse("""{"t":"relay","url":"wss://r.example.com"}"""))
        assertEquals(Inbound.RelayInfo(null), Wire.parse("""{"t":"relay","url":null}"""))
        assertEquals(Inbound.RelayInfo(null), Wire.parse("""{"t":"relay","url":" "}"""))
    }
}
