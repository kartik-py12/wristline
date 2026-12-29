package dev.kartik.claudewatch.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import dev.kartik.claudewatch.protocol.Credentials
import dev.kartik.claudewatch.protocol.PendingRevoke
import dev.kartik.claudewatch.protocol.Wire
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.builtins.ListSerializer

/**
 * Pairing credentials (deviceId, deviceSecret, bridgeId, host), and the revoke tokens of unpairs the
 * Mac hasn't confirmed yet, encrypted at rest with an AES-256-GCM
 * key that lives in the Android Keystore and never leaves it. The ciphertext sits in a private
 * SharedPreferences file, excluded from backup. (Jetpack security-crypto is deprecated, so this is
 * the same idea done directly.)
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("secure_store", Context.MODE_PRIVATE)

    @Synchronized
    fun load(): Credentials? {
        val json = decrypt(KEY_CREDS) ?: return null
        return try {
            Wire.json.decodeFromString(Credentials.serializer(), json)
        } catch (e: Exception) {
            clear()
            null
        }
    }

    @Synchronized
    fun save(creds: Credentials) = encrypt(KEY_CREDS, Wire.json.encodeToString(Credentials.serializer(), creds))

    /** Forgets the credentials (the deviceSecret with them). Pending revokes are kept. */
    @Synchronized
    fun clear() {
        prefs.edit().remove(KEY_CREDS).apply()
    }

    /** Unpairs the Mac hasn't confirmed yet (PROTOCOL.md 2a): one-way tokens, no secrets. */
    @Synchronized
    fun pendingRevokes(): List<PendingRevoke> {
        val json = decrypt(KEY_REVOKES) ?: return emptyList()
        return try {
            Wire.json.decodeFromString(ListSerializer(PendingRevoke.serializer()), json)
        } catch (e: Exception) {
            prefs.edit().remove(KEY_REVOKES).apply()
            emptyList()
        }
    }

    @Synchronized
    fun addPendingRevoke(p: PendingRevoke) = savePendingRevokes(pendingRevokes().filter { it.deviceId != p.deviceId } + p)

    @Synchronized
    fun removePendingRevoke(deviceId: String) = savePendingRevokes(pendingRevokes().filter { it.deviceId != deviceId })

    private fun savePendingRevokes(list: List<PendingRevoke>) {
        if (list.isEmpty()) prefs.edit().remove(KEY_REVOKES).apply()
        else encrypt(KEY_REVOKES, Wire.json.encodeToString(ListSerializer(PendingRevoke.serializer()), list.takeLast(MAX_REVOKES)))
    }

    private fun decrypt(prefKey: String): String? {
        val blob = prefs.getString(prefKey, null) ?: return null
        return try {
            val raw = Base64.decode(blob, Base64.NO_WRAP)
            val iv = raw.copyOfRange(0, IV_LEN)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(raw, IV_LEN, raw.size - IV_LEN), Charsets.UTF_8)
        } catch (e: Exception) {
            // Key lost (e.g. device restored) or data corrupt: treat as absent.
            prefs.edit().remove(prefKey).apply()
            null
        }
    }

    private fun encrypt(prefKey: String, plain: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key()) // Keystore picks a fresh random IV
        val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        check(iv.size == IV_LEN)
        prefs.edit().putString(prefKey, Base64.encodeToString(iv + ct, Base64.NO_WRAP)).apply()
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
        const val KEY_REVOKES = "pending_revokes"
        const val MAX_REVOKES = 10
        const val IV_LEN = 12
    }
}
