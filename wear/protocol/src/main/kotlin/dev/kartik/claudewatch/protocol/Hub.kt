package dev.kartik.claudewatch.protocol

import java.net.URI
import java.net.URLDecoder

/**
 * Hub-level pieces a client of any app needs (PROTOCOL.md 2b and 4c). The Wristline watch itself
 * pairs with a typed code and never needs hub.hello (it is Wristline protocol 1 implicitly).
 */

/**
 * What the Mac's pairing QR code holds:
 *   wristline://pair?v=1&id=<bridgeId>&addr=<host:port>[,...]&s=<secret>&exp=<unix seconds>
 * The secret (22 base64url chars, 128 bits) is the pairing secret S, as ASCII, in the v1 handshake.
 */
data class QrPairing(val bridgeId: String, val addrs: List<HostPort>, val secret: String, val expiresAtMs: Long) {
    fun secretBytes(): ByteArray = secret.toByteArray(Charsets.US_ASCII)

    companion object {
        private val SECRET = Regex("^[A-Za-z0-9_-]{22}$")
        private val BRIDGE_ID = Regex("^[0-9a-f]{8}$")

        /** Parses a scanned or pasted pairing URI; throws [ProtocolException] if it isn't one. */
        fun parse(text: String): QrPairing {
            val u = try { URI(text.trim()) } catch (e: Exception) { throw ProtocolException("not a pairing code") }
            if (u.scheme != "wristline" || !u.schemeSpecificPart.startsWith("//pair?")) throw ProtocolException("not a pairing code")
            val q = u.rawSchemeSpecificPart.substringAfter('?').split('&').filter { it.contains('=') }.associate {
                URLDecoder.decode(it.substringBefore('='), "UTF-8") to URLDecoder.decode(it.substringAfter('='), "UTF-8")
            }
            if (q["v"] != "1") throw ProtocolException("unsupported pairing code version")
            val id = q["id"]?.takeIf { BRIDGE_ID.matches(it) } ?: throw ProtocolException("pairing code without a Mac id")
            val secret = q["s"]?.takeIf { SECRET.matches(it) } ?: throw ProtocolException("pairing code without a secret")
            val addrs = (q["addr"] ?: "").split(',').mapNotNull { hp ->
                val host = hp.substringBeforeLast(':', "")
                val port = hp.substringAfterLast(':', "").toIntOrNull()
                if (host.isNotEmpty() && port != null && port in 1..65535) HostPort(host, port) else null
            }
            if (addrs.isEmpty()) throw ProtocolException("pairing code without an address")
            val exp = (q["exp"]?.toLongOrNull() ?: 0L) * 1000
            return QrPairing(id, addrs, secret, exp)
        }
    }
}
