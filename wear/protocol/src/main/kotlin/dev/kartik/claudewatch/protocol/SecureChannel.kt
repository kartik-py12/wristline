package dev.kartik.claudewatch.protocol

import java.nio.ByteBuffer
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Encrypted frame codec, PROTOCOL.md section 3:
 * frame = nonce(12) || AES-256-GCM ciphertext || tag(16), no AAD,
 * nonce = 4-byte direction prefix || 8-byte big-endian counter starting at 0.
 * The receiver accepts only counter == last + 1 (so the first frame must be 0).
 */
class SecureChannel(
    private val sendKey: ByteArray,
    private val receiveKey: ByteArray,
    private val sendPrefix: Int,
    private val receivePrefix: Int,
) {
    init {
        require(sendKey.size == 32 && receiveKey.size == 32) { "AES-256 keys must be 32 bytes" }
    }

    private var sendCounter = 0L
    private var receiveCounter = 0L

    @Synchronized
    fun seal(plaintext: ByteArray): ByteArray {
        val nonce = nonce(sendPrefix, sendCounter)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(sendKey, "AES"), GCMParameterSpec(TAG_BITS, nonce))
        val ct = cipher.doFinal(plaintext)
        sendCounter++
        return concat(nonce, ct)
    }

    @Synchronized
    fun open(frame: ByteArray): ByteArray {
        if (frame.size < NONCE_LENGTH + TAG_BITS / 8) throw ProtocolException("frame too short")
        val buf = ByteBuffer.wrap(frame, 0, NONCE_LENGTH)
        val prefix = buf.int
        val counter = buf.long
        if (prefix != receivePrefix) throw ProtocolException("wrong direction prefix $prefix")
        if (counter != receiveCounter) throw ProtocolException("counter $counter, expected $receiveCounter")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            SecretKeySpec(receiveKey, "AES"),
            GCMParameterSpec(TAG_BITS, frame, 0, NONCE_LENGTH),
        )
        val plain = try {
            cipher.doFinal(frame, NONCE_LENGTH, frame.size - NONCE_LENGTH)
        } catch (e: AEADBadTagException) {
            throw ProtocolException("frame failed authentication", e)
        }
        receiveCounter++
        return plain
    }

    companion object {
        const val PREFIX_WATCH_TO_BRIDGE = 1
        const val PREFIX_BRIDGE_TO_WATCH = 2
        const val NONCE_LENGTH = 12
        const val TAG_BITS = 128

        fun forWatch(keys: SessionKeys) =
            SecureChannel(keys.watchToBridge, keys.bridgeToWatch, PREFIX_WATCH_TO_BRIDGE, PREFIX_BRIDGE_TO_WATCH)

        /** Bridge-side view, used by tests and the fake bridge. */
        fun forBridge(keys: SessionKeys) =
            SecureChannel(keys.bridgeToWatch, keys.watchToBridge, PREFIX_BRIDGE_TO_WATCH, PREFIX_WATCH_TO_BRIDGE)

        fun nonce(prefix: Int, counter: Long): ByteArray =
            ByteBuffer.allocate(NONCE_LENGTH).putInt(prefix).putLong(counter).array()
    }
}
