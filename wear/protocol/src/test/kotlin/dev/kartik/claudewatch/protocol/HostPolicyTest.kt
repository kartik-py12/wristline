package dev.kartik.claudewatch.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

class HostPolicyTest {
    @Test fun allowsLocalAndTailscale() {
        for (h in listOf("192.168.1.20", "10.0.0.5", "172.16.4.1", "172.31.255.1", "100.64.0.1", "100.101.102.103",
            "127.0.0.1", "169.254.10.10", "fd7a:115c:a1e0::1", "fe80::1", "macbook.local", "mac.tail1234.ts.net", "localhost")) {
            assertNull(h, HostPolicy.check(h) { error("should not resolve $h") })
        }
    }

    @Test fun blocksPublic() {
        for (h in listOf("8.8.8.8", "100.128.0.1", "172.32.0.1", "2001:4860:4860::8888", "1.1.1.1")) {
            assertNotNull(h, HostPolicy.check(h))
        }
        assertNotNull(HostPolicy.check("example.com") { listOf(InetAddress.getByName("93.184.216.34")) })
        assertNull(HostPolicy.check("mymac") { listOf(InetAddress.getByName("192.168.1.9")) })
    }

    @Test fun lanVsTailscale() {
        assertTrue(HostPolicy.isLanHost("192.168.1.20"))
        assertTrue(HostPolicy.isLanHost("mac.local"))
        assertFalse(HostPolicy.isLanHost("100.101.102.103"))
        assertFalse(HostPolicy.isLanHost("fd7a:115c:a1e0::1"))
        assertFalse(HostPolicy.isLanHost("mac.tail1234.ts.net"))
    }

    @Test fun parsesHostPort() {
        assertEquals(HostPort("192.168.1.5", 47821), HostPort.parse("192.168.1.5"))
        assertEquals(HostPort("192.168.1.5", 9000), HostPort.parse(" 192.168.1.5:9000 "))
        assertEquals(HostPort("mac.local", 47821), HostPort.parse("ws://mac.local:47821/v1"))
        assertEquals(HostPort("fd7a:115c:a1e0::1", 47821), HostPort.parse("[fd7a:115c:a1e0::1]:47821"))
        assertEquals(HostPort("fd7a:115c:a1e0::1", 47821), HostPort.parse("fd7a:115c:a1e0::1"))
        assertEquals("[fd7a:115c:a1e0::1]:47821", HostPort("fd7a:115c:a1e0::1").toString())
        assertNull(HostPort.parse("mac.local:99999"))
        assertNull(HostPort.parse("mac local"))
        assertNull(HostPort.parse(""))
    }
}
