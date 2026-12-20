package dev.kartik.claudewatch.protocol

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object Sha256 {
    fun digest(vararg parts: ByteArray): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        for (p in parts) md.update(p)
        return md.digest()
    }
}

object HmacSha256 {
    const val LENGTH = 32

    fun mac(key: ByteArray, vararg data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        for (d in data) mac.update(d)
        return mac.doFinal()
    }

    /** Constant-time comparison (MessageDigest.isEqual is constant time on Java 7+ and Android). */
    fun equalsConstantTime(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)
}

/** HKDF-SHA256 exactly as RFC 5869. Written by hand because neither the JDK nor Android ships it. */
object Hkdf {
    fun extract(salt: ByteArray?, ikm: ByteArray): ByteArray {
        // RFC 5869 2.2: if salt is not provided it is set to HashLen zeros.
        val realSalt = if (salt == null || salt.isEmpty()) ByteArray(HmacSha256.LENGTH) else salt
        return HmacSha256.mac(realSalt, ikm)
    }

    fun expand(prk: ByteArray, info: ByteArray, length: Int): ByteArray {
        require(length in 1..255 * HmacSha256.LENGTH) { "HKDF length out of range" }
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        val out = ByteArrayOutputStream(length + HmacSha256.LENGTH)
        var t = ByteArray(0)
        var counter = 1
        while (out.size() < length) {
            mac.update(t)
            mac.update(info)
            mac.update(counter.toByte())
            t = mac.doFinal() // doFinal also resets the Mac for the next block
            out.write(t)
            counter++
        }
        return out.toByteArray().copyOf(length)
    }

    fun derive(salt: ByteArray?, ikm: ByteArray, info: ByteArray, length: Int): ByteArray =
        expand(extract(salt, ikm), info, length)
}

/**
 * NIST P-256 helpers using only java.security / javax.crypto.
 * Public keys on the wire are the 65-byte uncompressed point 0x04 || X || Y.
 */
object P256 {
    const val RAW_PUBLIC_LENGTH = 65

    private val P = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
    private val A = P.subtract(BigInteger.valueOf(3))
    private val B = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)

    /**
     * DER SubjectPublicKeyInfo header for an id-ecPublicKey / prime256v1 key with an uncompressed
     * 65-byte point. Prefixing the raw point with it gives an X.509 encoding that KeyFactory("EC")
     * accepts on every JVM and on Android (Conscrypt), without needing AlgorithmParameters.
     */
    private val SPKI_PREFIX = Hex.decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")

    fun generateKeyPair(random: SecureRandom = SecureRandom()): KeyPair {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"), random)
        return kpg.generateKeyPair()
    }

    fun rawPublic(key: PublicKey): ByteArray {
        val ec = key as? ECPublicKey ?: throw IllegalArgumentException("not an EC key")
        return concat(byteArrayOf(0x04), fixed32(ec.w.affineX), fixed32(ec.w.affineY))
    }

    /** Parses and validates a raw uncompressed point. Throws [ProtocolException] if it is not on the curve. */
    fun publicFromRaw(raw: ByteArray): PublicKey {
        validateRaw(raw)
        return try {
            KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(concat(SPKI_PREFIX, raw)))
        } catch (e: Exception) {
            throw ProtocolException("invalid public key", e)
        }
    }

    /** Rejects wrong length, compressed/infinity encodings, coordinates >= p and points off the curve. */
    fun validateRaw(raw: ByteArray) {
        if (raw.size != RAW_PUBLIC_LENGTH || raw[0] != 0x04.toByte()) throw ProtocolException("public key must be 65-byte uncompressed point")
        val x = BigInteger(1, raw.copyOfRange(1, 33))
        val y = BigInteger(1, raw.copyOfRange(33, 65))
        if (x >= P || y >= P) throw ProtocolException("public key coordinate out of range")
        val lhs = y.multiply(y).mod(P)
        val rhs = x.multiply(x).multiply(x).add(A.multiply(x)).add(B).mod(P)
        if (lhs != rhs) throw ProtocolException("public key not on P-256")
    }

    /** ECDH shared secret Z: the 32-byte X coordinate of d * Q. */
    fun ecdh(privateKey: PrivateKey, peerRaw: ByteArray): ByteArray {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(privateKey)
        ka.doPhase(publicFromRaw(peerRaw), true)
        val z = ka.generateSecret()
        // Providers return the field-size X coordinate; pad defensively if one ever strips a leading zero.
        return when {
            z.size == 32 -> z
            z.size < 32 -> ByteArray(32 - z.size) + z
            else -> throw ProtocolException("unexpected ECDH secret length ${z.size}")
        }
    }

    internal fun fixed32(v: BigInteger): ByteArray {
        val b = v.toByteArray() // big-endian two's complement, may have a leading 0x00 or be short
        return when {
            b.size == 32 -> b
            b.size == 33 && b[0] == 0.toByte() -> b.copyOfRange(1, 33)
            b.size < 32 -> ByteArray(32 - b.size) + b
            else -> throw IllegalArgumentException("coordinate too large")
        }
    }
}
