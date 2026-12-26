package dev.kartik.claudewatch.protocol

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress

/**
 * Where the watch is willing to open its plaintext ws:// socket: loopback, private LAN ranges,
 * link-local, Tailscale (100.64.0.0/10 and fd7a:115c:a1e0::/48, inside fc00::/7), and .local /
 * .ts.net names. Android's network security config can't express IP ranges, so the app enforces
 * this here before connecting (see README "Cleartext").
 */
object HostPolicy {
    private val IPV4 = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")

    fun isAllowedAddress(a: InetAddress): Boolean = when (a) {
        is Inet4Address -> a.isLoopbackAddress || a.isSiteLocalAddress || a.isLinkLocalAddress || isCgnat(a)
        is Inet6Address -> a.isLoopbackAddress || a.isLinkLocalAddress || isUla(a)
        else -> false
    }

    /** Names we accept without resolving: mDNS and Tailscale MagicDNS. */
    fun isAllowedName(host: String): Boolean {
        val h = host.lowercase().trimEnd('.')
        return h == "localhost" || h.endsWith(".local") || h.endsWith(".ts.net")
    }

    /** Parses an IP literal without touching DNS; null for hostnames. */
    fun ipLiteral(host: String): InetAddress? {
        val h = host.removePrefix("[").removeSuffix("]")
        return when {
            IPV4.matches(h) -> if (h.split('.').all { it.toInt() in 0..255 }) InetAddress.getByName(h) else null
            h.contains(':') -> runCatching { InetAddress.getByName(h) }.getOrNull()
            else -> null
        }
    }

    /** True for addresses that live on the local wifi (not Tailscale), so the app pins wifi for them. */
    fun isLanHost(host: String): Boolean {
        val ip = ipLiteral(host) ?: return host.lowercase().trimEnd('.').endsWith(".local")
        return ip.isSiteLocalAddress || ip.isLinkLocalAddress || (ip is Inet6Address && isUla(ip) && !isTailscale6(ip))
    }

    /**
     * Returns null if [host] is allowed, otherwise a user-facing reason. Hostnames other than
     * .local/.ts.net are resolved with [resolve] and every address must be allowed.
     */
    fun check(host: String, resolve: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() }): String? {
        if (host.isBlank()) return "Enter an address"
        ipLiteral(host)?.let { return if (isAllowedAddress(it)) null else NOT_LOCAL }
        if (isAllowedName(host)) return null
        val addrs = try { resolve(host) } catch (e: Exception) { return "Can't find $host" }
        if (addrs.isEmpty()) return "Can't find $host"
        return if (addrs.all(::isAllowedAddress)) null else NOT_LOCAL
    }

    const val NOT_LOCAL = "Only home-network or Tailscale addresses are allowed"

    private fun isCgnat(a: Inet4Address): Boolean {
        val b = a.address
        return (b[0].toInt() and 0xff) == 100 && (b[1].toInt() and 0xc0) == 64
    }

    private fun isUla(a: Inet6Address): Boolean = (a.address[0].toInt() and 0xfe) == 0xfc

    private fun isTailscale6(a: Inet6Address): Boolean {
        val b = a.address
        return (b[0].toInt() and 0xff) == 0xfd && (b[1].toInt() and 0xff) == 0x7a &&
            (b[2].toInt() and 0xff) == 0x11 && (b[3].toInt() and 0xff) == 0x5c &&
            (b[4].toInt() and 0xff) == 0xa1 && (b[5].toInt() and 0xff) == 0xe0
    }
}

/** host:port target; parses "192.168.1.5", "mac.local:47821", "[fd7a::1]:47821". */
data class HostPort(val host: String, val port: Int = DEFAULT_PORT) {
    val urlHost: String get() = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
    override fun toString(): String = "$urlHost:$port"

    companion object {
        const val DEFAULT_PORT = 47821

        fun parse(input: String): HostPort? {
            val s = input.trim().removePrefix("ws://").removeSuffix("/v1").trimEnd('/')
            if (s.isEmpty() || s.any { it.isWhitespace() || it == '/' }) return null
            if (s.startsWith("[")) {
                val end = s.indexOf(']')
                if (end < 0) return null
                val host = s.substring(1, end)
                val rest = s.substring(end + 1)
                val port = if (rest.isEmpty()) DEFAULT_PORT else rest.removePrefix(":").toIntOrNull() ?: return null
                return HostPort(host, port).takeIf { port in 1..65535 }
            }
            val colons = s.count { it == ':' }
            if (colons > 1) return HostPort(s) // bare IPv6 without port
            val host = s.substringBefore(':')
            val port = if (colons == 1) s.substringAfter(':').toIntOrNull() ?: return null else DEFAULT_PORT
            if (host.isEmpty() || port !in 1..65535) return null
            return HostPort(host, port)
        }
    }
}
