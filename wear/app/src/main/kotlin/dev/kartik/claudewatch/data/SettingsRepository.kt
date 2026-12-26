package dev.kartik.claudewatch.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dev.kartik.claudewatch.protocol.Wire
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer

private val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "settings")

data class Settings(
    val quickReplies: List<String> = SettingsRepository.DEFAULT_REPLIES,
    val haptics: Boolean = true,
    /** Keep the WebSocket open while the app is in the background so permission requests still buzz. */
    val stayConnected: Boolean = true,
    /** Last host typed by hand (e.g. a Tailscale IP). Not secret. */
    val lastManualHost: String = "",
)

class SettingsRepository(private val context: Context) {
    private val listSer = ListSerializer(String.serializer())

    val settings: Flow<Settings> = context.dataStore.data.map { p ->
        Settings(
            quickReplies = p[QUICK_REPLIES]?.let { runCatching { Wire.json.decodeFromString(listSer, it) }.getOrNull() } ?: DEFAULT_REPLIES,
            haptics = p[HAPTICS] ?: true,
            stayConnected = p[STAY_CONNECTED] ?: true,
            lastManualHost = p[LAST_HOST] ?: "",
        )
    }

    suspend fun setQuickReplies(list: List<String>) {
        context.dataStore.edit { it[QUICK_REPLIES] = Wire.json.encodeToString(listSer, list.map(String::trim).filter(String::isNotEmpty)) }
    }

    suspend fun setHaptics(on: Boolean) { context.dataStore.edit { it[HAPTICS] = on } }
    suspend fun setStayConnected(on: Boolean) { context.dataStore.edit { it[STAY_CONNECTED] = on } }
    suspend fun setLastManualHost(host: String) { context.dataStore.edit { it[LAST_HOST] = host } }

    companion object {
        /** No built-in replies: suggestions come from Claude per session; these are only the user's own. */
        val DEFAULT_REPLIES = emptyList<String>()
        private val QUICK_REPLIES = stringPreferencesKey("quick_replies")
        private val HAPTICS = booleanPreferencesKey("haptics")
        private val STAY_CONNECTED = booleanPreferencesKey("stay_connected")
        private val LAST_HOST = stringPreferencesKey("last_manual_host")
    }
}
