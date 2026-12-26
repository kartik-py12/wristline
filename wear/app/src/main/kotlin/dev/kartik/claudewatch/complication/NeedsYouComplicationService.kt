package dev.kartik.claudewatch.complication

import android.app.PendingIntent
import android.content.Intent
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService
import dev.kartik.claudewatch.MainActivity
import dev.kartik.claudewatch.data.TileSnapshotStore

/** Watch-face complication: how many Claude Code sessions need you right now. */
class NeedsYouComplicationService : SuspendingComplicationDataSourceService() {

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        if (request.complicationType != ComplicationType.SHORT_TEXT) return null
        return data(TileSnapshotStore(this).read().needsYou)
    }

    override fun getPreviewData(type: ComplicationType): ComplicationData? =
        if (type == ComplicationType.SHORT_TEXT) data(1) else null

    private fun data(needsYou: Int): ComplicationData {
        val tap = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val desc = if (needsYou == 1) "1 Claude session needs you" else "$needsYou Claude sessions need you"
        return ShortTextComplicationData.Builder(
            text = PlainComplicationText.Builder(needsYou.toString()).build(),
            contentDescription = PlainComplicationText.Builder(desc).build(),
        )
            .setTitle(PlainComplicationText.Builder("Claude").build())
            .setTapAction(tap)
            .build()
    }
}
