package dev.kartik.claudewatch.protocol

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Revocation from the watch side (PROTOCOL.md section 2a).
 *
 * When the user unpairs, the watch deletes its deviceSecret at once and keeps only a one-way
 * revoke token. The token can delete this watch's record on the Mac later, over the LAN or the
 * relay, but can't log in as the watch.
 *
 *   revokeKey = HKDF-SHA256(ikm = deviceSecret, salt = "wristline revoke v1", info = "revoke", L = 32)
 *   token     = HMAC-SHA256(revokeKey, deviceId as ASCII)
 */
object Revoke {
    private val SALT = "wristline revoke v1".ascii()

    fun token(deviceSecret: ByteArray, deviceId: String): ByteArray =
        HmacSha256.mac(Hkdf.derive(SALT, deviceSecret, "revoke".ascii(), 32), deviceId.ascii())

    /** Everything needed to revoke later, with the secret already gone. */
    fun pendingFor(creds: Credentials): PendingRevoke {
        val secret = B64.decode(creds.deviceSecret)
        return PendingRevoke(
            bridgeId = creds.bridgeId,
            bridgeName = creds.bridgeName,
            deviceId = creds.deviceId,
            token = B64.encode(token(secret, creds.deviceId)),
            host = creds.host,
            port = creds.port,
            relayUrl = creds.relayUrl?.takeIf { Relay.check(it) == null },
            // The room is what the relay already sees; it is not secret-equivalent.
            relayRoom = creds.relayUrl?.let { Relay.room(secret, creds.deviceId) },
        )
    }

    /** The plaintext first frame. */
    fun frame(p: PendingRevoke) = buildJsonObject {
        put("t", "revoke"); put("v", PROTOCOL_VERSION); put("deviceId", p.deviceId); put("token", p.token)
    }

    /**
     * Tries the Mac directly, then the relay. [RevokeResult.REVOKED] and [RevokeResult.BAD_TOKEN]
     * are final (forget the pending revoke); [RevokeResult.UNREACHABLE] means try again later.
     */
    suspend fun send(
        p: PendingRevoke,
        httpClientFor: suspend (HostPort) -> OkHttpClient = { WatchClient.defaultHttpClient() },
        hostCheck: (HostPort) -> String? = { HostPolicy.check(it.host) },
        timeoutMs: Long = 8_000,
    ): RevokeResult {
        val direct = HostPort(p.host, p.port)
        val routes = buildList {
            if (withContext(Dispatchers.IO) { hostCheck(direct) } == null) add(direct to "ws://${direct.urlHost}:${direct.port}/v1")
            val relay = p.relayUrl?.takeIf { Relay.check(it) == null }
            val hp = relay?.let { Relay.hostPort(it) }
            if (relay != null && hp != null && p.relayRoom != null) add(hp to Relay.joinUrlForRoom(relay, p.relayRoom))
        }
        for ((hp, url) in routes) {
            val r = try { once(httpClientFor(hp), url, p, timeoutMs) } catch (e: Exception) { RevokeResult.UNREACHABLE }
            if (r != RevokeResult.UNREACHABLE) return r
        }
        return RevokeResult.UNREACHABLE
    }

    private suspend fun once(http: OkHttpClient, url: String, p: PendingRevoke, timeoutMs: Long): RevokeResult {
        val answer = CompletableDeferred<RevokeResult>()
        val ws = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { webSocket.send(Wire.encode(frame(p))) }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val o = try { Wire.parseObject(text) } catch (e: ProtocolException) { null }
                answer.complete(
                    when {
                        o?.str("t") == "revoked" -> RevokeResult.REVOKED
                        o?.str("t") == "error" && o.str("code") == "bad_token" -> RevokeResult.BAD_TOKEN
                        else -> RevokeResult.UNREACHABLE
                    },
                )
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { answer.complete(RevokeResult.UNREACHABLE) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { answer.complete(RevokeResult.UNREACHABLE) }
        })
        return try {
            withTimeoutOrNull(timeoutMs) { answer.await() } ?: RevokeResult.UNREACHABLE
        } finally {
            ws.cancel()
        }
    }
}

/** Kept (encrypted at rest by the app) after an unpair until the Mac has confirmed it forgot this watch. */
@Serializable
data class PendingRevoke(
    val bridgeId: String,
    val bridgeName: String,
    val deviceId: String,
    /** base64 of the 32-byte revoke token. Can delete this watch's record; can't authenticate. */
    val token: String,
    val host: String,
    val port: Int,
    val relayUrl: String? = null,
    val relayRoom: String? = null,
)

enum class RevokeResult {
    /** The Mac forgot this watch (or had already). */
    REVOKED,
    /** The Mac has a record with this id but the token doesn't match it: nothing more this watch can do. */
    BAD_TOKEN,
    /** Couldn't reach the Mac on any route: keep the pending revoke and try later. */
    UNREACHABLE,
}
