package dev.kartik.claudewatch.protocol

import java.security.SecureRandom

/** The 8-digit one-time pairing code shown on the watch and typed on the Mac. */
@JvmInline
value class PairingCode(val digits: String) {
    init {
        require(digits.length == 8 && digits.all { it in '0'..'9' }) { "pairing code must be 8 digits" }
    }

    /** "48217730" -> "4821 7730" */
    val display: String get() = digits.substring(0, 4) + " " + digits.substring(4)

    /** S for pair mode: ASCII bytes of the digits, no spaces. */
    fun secretBytes(): ByteArray = digits.toByteArray(Charsets.US_ASCII)

    companion object {
        /** Uniform over 00000000..99999999 (nextInt(bound) is unbiased). */
        fun generate(random: SecureRandom = SecureRandom()): PairingCode =
            PairingCode(random.nextInt(100_000_000).toString().padStart(8, '0'))
    }
}
