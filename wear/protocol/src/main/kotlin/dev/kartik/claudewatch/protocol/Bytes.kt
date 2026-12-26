package dev.kartik.claudewatch.protocol

import java.util.Base64

/** Standard base64 with padding, as PROTOCOL.md requires for every binary value. */
object B64 {
    fun encode(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    /** Throws [ProtocolException] on malformed input instead of IllegalArgumentException. */
    fun decode(text: String): ByteArray = try {
        Base64.getDecoder().decode(text)
    } catch (e: IllegalArgumentException) {
        throw ProtocolException("bad base64", e)
    }
}

object Hex {
    private const val DIGITS = "0123456789abcdef"

    fun encode(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xff
            sb.append(DIGITS[v ushr 4]).append(DIGITS[v and 0x0f])
        }
        return sb.toString()
    }

    fun decode(hex: String): ByteArray {
        val clean = hex.filterNot { it.isWhitespace() }
        require(clean.length % 2 == 0) { "odd hex length" }
        return ByteArray(clean.length / 2) { i ->
            ((Character.digit(clean[2 * i], 16) shl 4) or Character.digit(clean[2 * i + 1], 16)).toByte()
        }
    }
}

fun concat(vararg parts: ByteArray): ByteArray {
    val out = ByteArray(parts.sumOf { it.size })
    var pos = 0
    for (p in parts) {
        System.arraycopy(p, 0, out, pos, p.size)
        pos += p.size
    }
    return out
}

internal fun String.ascii(): ByteArray = toByteArray(Charsets.US_ASCII)

/** Raised for anything the peer sent that breaks PROTOCOL.md. The connection must be closed. */
open class ProtocolException(message: String, cause: Throwable? = null) : Exception(message, cause)
