package dev.kartik.claudewatch.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * A minimal bridge written straight from PROTOCOL.md, used to drive [WatchClient] end to end over
 * a real WebSocket (OkHttp MockWebServer). It is test code, not the real bridge.
 */
class FakeBridge {
    val bridgeId = "a1b2c3d4"
    val name = "Test Mac"
    private val server = MockWebServer()
    private val random = SecureRandom()

    @Volatile var pairingOpen = true
    /** Completed with what the user "types" in the Mac terminal. */
    @Volatile var typedCode = CompletableFuture<String>()
    @Volatile var sttAvailable = false
    @Volatile var answerPings = true
    val devices = ConcurrentHashMap<String, ByteArray>()
    val sessions = CopyOnWriteArrayList<JsonObject>()
    val received = CopyOnWriteArrayList<JsonObject>()
    val connections = CopyOnWriteArrayList<Conn>()
    /** Paths of sockets that came in as relay joins (/v1/join/<room>): this fake doubles as a relay. */
    val relayJoins = CopyOnWriteArrayList<String>()
    /** Device ids removed by a revoke first frame. */
    val revoked = CopyOnWriteArrayList<String>()

    val host: String get() = server.hostName
    val port: Int get() = server.port

    fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                if (path.startsWith("/v1/join/")) relayJoins += path
                else require(path == "/v1") { "wrong path ${request.url}" }
                return MockResponse.Builder().webSocketUpgrade(Conn().also { connections += it }).build()
            }
        }
        server.start()
    }

    fun close() = server.close()

    fun live(): Conn? = connections.lastOrNull { it.channel != null && it.open }

    /** The client can report Connected a moment before this side has registered the open
     *  encrypted connection (and right after pairing, the pair connection may still be closing),
     *  so tests wait for it instead of racing it. */
    fun awaitLive(timeoutMs: Long = 3_000): Conn {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            live()?.let { return it }
            Thread.sleep(10)
        }
        error("no live encrypted connection within ${timeoutMs} ms")
    }

    inner class Conn : WebSocketListener() {
        lateinit var ws: WebSocket
        @Volatile var open = false
        @Volatile var channel: SecureChannel? = null
        private var mode = ""
        private var watchPub = ByteArray(0)
        private var watchNonce = ByteArray(0)
        private var deviceSecret: ByteArray? = null
        private var deviceId: String? = null
        private val kp = P256.generateKeyPair(random)
        private val pub = P256.rawPublic(kp.public)
        private val nonce = ByteArray(16).also(random::nextBytes)
        private val lock = Any()

        override fun onOpen(webSocket: WebSocket, response: Response) { ws = webSocket; open = true }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { open = false }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { open = false; webSocket.close(1000, null) }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { open = false }

        override fun onMessage(webSocket: WebSocket, text: String) {
            ws = webSocket
            val o = Wire.parseObject(text)
            when (o.str("t")) {
                "hello" -> {
                    mode = o.str("mode")!!
                    watchPub = B64.decode(o.str("pub")!!)
                    watchNonce = B64.decode(o.str("nonce")!!)
                    if (mode == "pair" && !pairingOpen) return fail("not_pairing")
                    if (mode == "auth") {
                        deviceId = o.str("deviceId")
                        deviceSecret = devices[deviceId] ?: return fail("bad_device")
                    }
                    ws.send(Wire.encode(buildJsonObject {
                        put("t", "hello"); put("v", 1); put("bridgeId", bridgeId); put("name", name)
                        put("pub", B64.encode(pub)); put("nonce", B64.encode(nonce))
                    }))
                }
                "revoke" -> {
                    // PROTOCOL.md 2a: delete the record if the token matches; unknown ids are already gone.
                    val id = o.str("deviceId")!!
                    val secret = devices[id]
                    val ok = secret == null || HmacSha256.equalsConstantTime(Revoke.token(secret, id), B64.decode(o.str("token")!!))
                    if (!ok) return fail("bad_token")
                    devices.remove(id)
                    revoked += id
                    ws.send(Wire.encode(buildJsonObject { put("t", "revoked"); put("deviceId", id) }))
                    ws.close(1000, "revoked")
                }
                "confirm" -> {
                    val mac = B64.decode(o.str("mac")!!)
                    if (mode == "auth") finishConfirm(deviceSecret!!, mac, "bad_device")
                    else thread { finishConfirm(typedCode.get().toByteArray(Charsets.US_ASCII), mac, "bad_code") } // hold until typed
                }
            }
        }

        private fun finishConfirm(secret: ByteArray, mac: ByteArray, errorCode: String) {
            val z = P256.ecdh(kp.private, watchPub)
            val t = KeySchedule.transcript(watchPub, pub, watchNonce, nonce)
            val keys = KeySchedule.derive(z, t, secret)
            if (!HmacSha256.equalsConstantTime(mac, KeySchedule.confirmMac(keys.confirmWatch, t))) return fail(errorCode)
            ws.send(Wire.encode(buildJsonObject { put("t", "confirm"); put("mac", B64.encode(KeySchedule.confirmMac(keys.confirmBridge, t))) }))
            channel = SecureChannel.forBridge(keys)
            if (mode == "pair") {
                val id = UUID.randomUUID().toString()
                val s = ByteArray(32).also(random::nextBytes)
                devices[id] = s
                deviceId = id
                send(buildJsonObject { put("t", "paired"); put("deviceId", id); put("deviceSecret", B64.encode(s)); put("bridgeId", bridgeId); put("name", name) })
            }
        }

        private fun fail(code: String) {
            ws.send(Wire.encode(buildJsonObject { put("t", "error"); put("code", code); put("message", code) }))
            ws.close(1008, code)
        }

        fun send(obj: JsonObject) = synchronized(lock) { ws.send(channel!!.seal(Wire.encode(obj).toByteArray()).toByteString()) }

        /** Sends a raw frame with a bogus counter to test the watch's replay check. */
        fun sendWithWrongCounter() = synchronized(lock) {
            val f = channel!!.seal("""{"t":"pong","id":"x"}""".toByteArray())
            f[11] = (f[11] + 5).toByte()
            ws.send(f.toByteString())
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val o = Wire.parseObject(String(channel!!.open(bytes.toByteArray())))
            received += o
            val id = o.str("id")
            when (o.str("t")) {
                "device.unpair" -> {
                    deviceId?.let { devices.remove(it) }
                    send(buildJsonObject { put("t", "device.unpaired"); put("id", id); put("ok", true) })
                    ws.close(1000, "unpaired")
                }
                "ping" -> if (answerPings) send(buildJsonObject { put("t", "pong"); put("id", id) })
                "sessions.list" -> send(buildJsonObject { put("t", "sessions"); put("id", id); put("sessions", buildJsonArray { sessions.forEach { add(it) } }) })
                "session.subscribe" -> send(buildJsonObject {
                    put("t", "session.snapshot"); put("id", id)
                    put("session", sessions.first { it.str("id") == o.str("sessionId") })
                    put("events", buildJsonArray { add(buildJsonObject { put("ts", 1); put("kind", "user_prompt"); put("text", "hi") }) })
                })
                "prompt.send", "permission.respond", "session.interrupt" ->
                    send(buildJsonObject { put("t", "ack"); put("id", id); put("ok", true); put("via", "tmux") })
                "stt.start" -> send(buildJsonObject {
                    put("t", "ack"); put("id", id); put("ok", sttAvailable)
                    if (!sttAvailable) put("error", "no_deepgram_key")
                })
            }
        }
    }
}

fun sessionJson(id: String, status: String) = buildJsonObject {
    put("id", id); put("name", id); put("cwd", "/Users/k/code/$id"); put("status", status)
    put("lastActivityAt", 1766217000000)
}
