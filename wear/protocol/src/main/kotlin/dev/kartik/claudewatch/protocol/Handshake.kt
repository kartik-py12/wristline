package dev.kartik.claudewatch.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.KeyPair
import java.security.SecureRandom

const val PROTOCOL_VERSION = 1

enum class HelloMode(val wire: String) { PAIR("pair"), AUTH("auth") }

/** Keys derived in PROTOCOL.md section 2 step 3. */
class SessionKeys(
    val watchToBridge: ByteArray,
    val bridgeToWatch: ByteArray,
    val confirmWatch: ByteArray,
    val confirmBridge: ByteArray,
    val transcript: ByteArray,
)

object KeySchedule {
    private val TRANSCRIPT_LABEL = "cw1".ascii()
    const val INFO_W2B = "cw1 w2b"
    const val INFO_B2W = "cw1 b2w"
    const val INFO_CONFIRM_WATCH = "cw1 confirm watch"
    const val INFO_CONFIRM_BRIDGE = "cw1 confirm bridge"

    /** T = SHA-256("cw1" || watchPub || bridgePub || watchNonce || bridgeNonce) */
    fun transcript(watchPub: ByteArray, bridgePub: ByteArray, watchNonce: ByteArray, bridgeNonce: ByteArray): ByteArray =
        Sha256.digest(TRANSCRIPT_LABEL, watchPub, bridgePub, watchNonce, bridgeNonce)

    /**
     * HKDF-SHA256 with salt = SHA-256(S) and ikm = Z || T, L = 32, one expand per label.
     * [secret] is S: the ASCII pairing code (pair mode) or the 32-byte deviceSecret (auth mode).
     */
    fun derive(z: ByteArray, transcript: ByteArray, secret: ByteArray): SessionKeys {
        val prk = Hkdf.extract(Sha256.digest(secret), concat(z, transcript))
        fun k(info: String) = Hkdf.expand(prk, info.ascii(), 32)
        return SessionKeys(
            watchToBridge = k(INFO_W2B),
            bridgeToWatch = k(INFO_B2W),
            confirmWatch = k(INFO_CONFIRM_WATCH),
            confirmBridge = k(INFO_CONFIRM_BRIDGE),
            transcript = transcript,
        )
    }

    fun confirmMac(confirmKey: ByteArray, transcript: ByteArray): ByteArray = HmacSha256.mac(confirmKey, transcript)
}

/** The bridge's plaintext hello (step 2). */
data class BridgeHello(
    val version: Int,
    val bridgeId: String,
    val name: String,
    val pub: ByteArray,
    val nonce: ByteArray,
) {
    companion object {
        fun parse(obj: JsonObject): BridgeHello {
            val v = obj.int("v") ?: throw ProtocolException("hello without v")
            if (v != PROTOCOL_VERSION) throw ProtocolException("unsupported protocol version $v")
            val pub = B64.decode(obj.str("pub") ?: throw ProtocolException("hello without pub"))
            val nonce = B64.decode(obj.str("nonce") ?: throw ProtocolException("hello without nonce"))
            if (nonce.size != 16) throw ProtocolException("bridge nonce must be 16 bytes")
            P256.validateRaw(pub)
            return BridgeHello(
                version = v,
                bridgeId = obj.str("bridgeId") ?: throw ProtocolException("hello without bridgeId"),
                name = obj.str("name") ?: "Mac",
                pub = pub,
                nonce = nonce,
            )
        }
    }
}

/**
 * Watch side of the handshake. One instance per connection attempt: it owns a fresh ephemeral
 * key pair and nonce, so nothing is reused across connections.
 */
class WatchHandshake(
    val mode: HelloMode,
    private val secret: ByteArray,
    private val deviceId: String?,
    private val deviceName: String,
    random: SecureRandom = SecureRandom(),
    keyPair: KeyPair? = null,
    nonce: ByteArray? = null,
) {
    private val keyPair: KeyPair = keyPair ?: P256.generateKeyPair(random)
    val publicRaw: ByteArray = P256.rawPublic(this.keyPair.public)
    val nonce: ByteArray = nonce ?: ByteArray(16).also { random.nextBytes(it) }

    init {
        require(this.nonce.size == 16)
        require(mode == HelloMode.PAIR || deviceId != null) { "auth mode needs deviceId" }
    }

    fun hello(): JsonObject = buildJsonObject {
        put("t", "hello")
        put("v", PROTOCOL_VERSION)
        put("mode", mode.wire)
        if (mode == HelloMode.AUTH) put("deviceId", deviceId)
        put("deviceName", deviceName)
        put("pub", B64.encode(publicRaw))
        put("nonce", B64.encode(nonce))
    }

    fun deriveKeys(bridge: BridgeHello): SessionKeys {
        val z = P256.ecdh(keyPair.private, bridge.pub)
        val t = KeySchedule.transcript(publicRaw, bridge.pub, nonce, bridge.nonce)
        return KeySchedule.derive(z, t, secret)
    }

    fun confirm(keys: SessionKeys): JsonObject = buildJsonObject {
        put("t", "confirm")
        put("mac", B64.encode(KeySchedule.confirmMac(keys.confirmWatch, keys.transcript)))
    }

    fun verifyBridgeConfirm(keys: SessionKeys, macB64: String): Boolean {
        val got = try { B64.decode(macB64) } catch (e: ProtocolException) { return false }
        val want = KeySchedule.confirmMac(keys.confirmBridge, keys.transcript)
        return HmacSha256.equalsConstantTime(got, want)
    }
}
