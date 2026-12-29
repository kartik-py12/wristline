package dev.kartik.claudewatch.protocol

import java.net.URI

/**
 * The watch's side of the optional relay (docs/RELAY.md). The relay only joins two WebSockets; the
 * handshake and frames through it are the same as on the LAN, so all this does is work out where
 * to dial.
 *
 *   hostKey = HKDF-SHA256(deviceSecret, "wristline relay v1", "host " + deviceId)   (the Mac shows this)
 *   room    = hex(SHA-256(hostKey))                                                (the watch shows this)
 */
object Relay {
    private val SALT = "wristline relay v1".toByteArray(Charsets.US_ASCII)

    fun hostKey(deviceSecret: ByteArray, deviceId: String): ByteArray =
        Hkdf.derive(SALT, deviceSecret, "host $deviceId".toByteArray(Charsets.US_ASCII), 32)

    fun room(deviceSecret: ByteArray, deviceId: String): String = Sha256.digest(hostKey(deviceSecret, deviceId)).toHex()

    fun room(creds: Credentials): String = room(B64.decode(creds.deviceSecret), creds.deviceId)

    /** wss://relay.example.com -> wss://relay.example.com/v1/join/<room> */
    fun joinUrl(relayUrl: String, creds: Credentials): String = joinUrlForRoom(relayUrl, room(creds))

    /** Same, from a room kept without the secret (a pending revoke, see [Revoke]). */
    fun joinUrlForRoom(relayUrl: String, room: String): String = "${relayUrl.trimEnd('/')}/v1/join/$room"

    /**
     * Null if [url] is acceptable, otherwise a reason. wss:// to any host. Plain ws:// only where the
     * watch would also open a direct plaintext socket (LAN, Tailscale), because a relay on the
     * internet must use TLS even though the frames inside are encrypted anyway.
     */
    fun check(url: String): String? {
        val u = try { URI(url) } catch (e: Exception) { return "Not a relay address" }
        val host = u.host ?: return "Not a relay address"
        if (u.rawQuery != null || u.rawFragment != null) return "Not a relay address"
        return when (u.scheme?.lowercase()) {
            "wss" -> null
            "ws" -> {
                val ip = HostPolicy.ipLiteral(host)
                val local = if (ip != null) HostPolicy.isAllowedAddress(ip) else HostPolicy.isAllowedName(host)
                if (local) null else "A relay on the internet must use wss://"
            }
            else -> "Not a relay address"
        }
    }

    /** host:port of the relay, so the app can pick the network to dial it on. */
    fun hostPort(url: String): HostPort? = runCatching {
        val u = URI(url)
        val port = if (u.port > 0) u.port else if (u.scheme.equals("wss", true)) 443 else 80
        HostPort(u.host.removePrefix("[").removeSuffix("]"), port)
    }.getOrNull()

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }
}
