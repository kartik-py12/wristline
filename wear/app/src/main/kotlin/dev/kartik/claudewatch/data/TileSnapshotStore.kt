package dev.kartik.claudewatch.data

import android.content.Context

/** Tiny synchronous snapshot the tile and complication read (they run without the app's UI). */
data class TileSnapshot(
    val working: Int = 0,
    val needsYou: Int = 0,
    val done: Int = 0,
    /** e.g. "pulse-api is waiting for your approval" */
    val headline: String = "",
    val connected: Boolean = false,
    val paired: Boolean = false,
)

class TileSnapshotStore(context: Context) {
    private val prefs = context.getSharedPreferences("tile_snapshot", Context.MODE_PRIVATE)

    fun read() = TileSnapshot(
        working = prefs.getInt("working", 0),
        needsYou = prefs.getInt("needs", 0),
        done = prefs.getInt("done", 0),
        headline = prefs.getString("headline", "") ?: "",
        connected = prefs.getBoolean("connected", false),
        paired = prefs.getBoolean("paired", false),
    )

    /** Returns true if anything changed. */
    fun write(s: TileSnapshot): Boolean {
        if (s == read()) return false
        prefs.edit()
            .putInt("working", s.working).putInt("needs", s.needsYou).putInt("done", s.done)
            .putString("headline", s.headline).putBoolean("connected", s.connected).putBoolean("paired", s.paired)
            .apply()
        return true
    }
}
