package dev.kartik.claudewatch.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import dev.kartik.claudewatch.protocol.Credentials
import dev.kartik.claudewatch.protocol.Wire
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pairing credentials (deviceId, deviceSecret, bridgeId, host) encrypted at rest with an AES-256-GCM
 * key that lives in the Android Keystore and never leaves it. The ciphertext sits in a private
 * SharedPreferences file, excluded from backup. (Jetpack security-crypto is deprecated, so this is
 * the same idea done directly.)
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("secure_store", Context.MODE_PRIVATE)

    @Synchronized
    fun load(): Credentials? {
        val blob = prefs.getString(KEY_CREDS, null) ?: return null
        return try {
            val raw = Base64.decode(blob, Base64.NO_WRAP)
            val iv = raw.copyOfRange(0, IV_LEN)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            val json = String(cipher.doFinal(raw, IV_LEN, raw.size - IV_LEN), Charsets.UTF_8)
            Wire.json.decodeFromString(Credentials.serializer(), json)
        } catch (e: Exception) {
            // Key lost (e.g. device restored) or data corrupt: treat as unpaired.
            clear()
            null
        }
    }

    @Synchronized
    fun save(creds: Credentials) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key()) // Keystore picks a fresh random IV
        val ct = cipher.doFinal(Wire.json.encodeToString(Credentials.serializer(), creds).toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        check(iv.size == IV_LEN)
        prefs.edit().putString(KEY_CREDS, Base64.encodeToString(iv + ct, Base64.NO_WRAP)).apply()
    }

    @Synchronized
    fun clear() {
        prefs.edit().remove(KEY_CREDS).apply()
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return gen.generateKey()
    }

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "claudewatch_credentials_v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val KEY_CREDS = "creds"
        const val IV_LEN = 12
    }
}
