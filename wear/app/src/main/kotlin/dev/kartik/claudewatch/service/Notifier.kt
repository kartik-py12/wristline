package dev.kartik.claudewatch.service

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import dev.kartik.claudewatch.MainActivity
import dev.kartik.claudewatch.PermissionActivity
import dev.kartik.claudewatch.R
import dev.kartik.claudewatch.protocol.PermissionRequest
import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.protocol.UsageAlert

class Notifier(private val context: Context) {
    private val nm = NotificationManagerCompat.from(context)

    fun createChannels() {
        val mgr = context.getSystemService(NotificationManager::class.java)
        mgr.createNotificationChannel(
            NotificationChannel(CH_PERMISSION, context.getString(R.string.channel_permissions), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.channel_permissions_desc)
                // Haptics.kt plays the buzz (and honours the haptics setting), so the channel stays quiet.
                enableVibration(false)
                setSound(null, null as AudioAttributes?)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
        mgr.createNotificationChannel(
            NotificationChannel(CH_SESSIONS, context.getString(R.string.channel_sessions), NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = context.getString(R.string.channel_sessions_desc)
                // Haptics.kt buzzes with its own patterns; keep the channel itself quiet.
                enableVibration(false)
                setSound(null, null as AudioAttributes?)
            },
        )
        mgr.createNotificationChannel(
            NotificationChannel(CH_CONNECTION, context.getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN).apply {
                description = context.getString(R.string.channel_connection_desc)
                setShowBadge(false)
            },
        )
    }

    fun connectionNotification(text: String): Notification =
        NotificationCompat.Builder(context, CH_CONNECTION)
            .setSmallIcon(R.drawable.ic_complication)
            .setContentTitle("Claude Watch")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openApp(0))
            .build()

    fun updateConnection(text: String) = notifySafe(ID_CONNECTION, connectionNotification(text))

    /**
     * Heads-up + full-screen intent: when the screen is off or the watch face is showing, the
     * system launches [PermissionActivity] directly; otherwise it shows a heads-up with Allow/Deny.
     */
    fun showPermission(req: PermissionRequest) {
        val full = PendingIntent.getActivity(
            context, req.requestId.hashCode(), PermissionActivity.intent(context, req.requestId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(context, CH_PERMISSION)
            .setSmallIcon(R.drawable.ic_complication)
            .setContentTitle("${req.sessionName.ifBlank { "Claude" }} wants to ${PermissionText.verb(req.tool)}")
            .setContentText(req.summary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(req.summary))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setFullScreenIntent(full, true)
            .setContentIntent(full)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .addAction(0, "Deny", PermissionActionReceiver.pending(context, req.requestId, allow = false))
            .addAction(0, "Allow", PermissionActionReceiver.pending(context, req.requestId, allow = true))
            .apply {
                req.expiresAt?.let { exp -> setTimeoutAfter((exp - System.currentTimeMillis()).coerceAtLeast(1_000)) }
            }
            .build()
        notifySafe(permissionId(req.requestId), n)
    }

    fun cancelPermission(requestId: String) = nm.cancel(permissionId(requestId))

    fun showSessionUpdate(session: Session, needsInput: Boolean) {
        val n = NotificationCompat.Builder(context, CH_SESSIONS)
            .setSmallIcon(R.drawable.ic_complication)
            .setContentTitle(if (needsInput) "${session.displayName} is waiting for you" else "${session.displayName} is done")
            .setContentText(session.lastMessage ?: session.activity ?: "")
            .setContentIntent(openApp(session.id.hashCode(), session.id))
            .setAutoCancel(true)
            .setSilent(true)
            .build()
        notifySafe(ID_SESSION_BASE + (session.id.hashCode() and 0xffff), n)
    }

    /** An account crossed 80/95% or hit its limit. Tapping opens the switch to the roomiest other account. */
    fun showUsageAlert(alert: UsageAlert, resetText: String) {
        val title = when {
            alert.level >= 100 -> "${alert.label} is at its ${alert.windowName} limit"
            else -> "${alert.label} has used ${alert.pct.toInt()}% of its ${alert.windowName} limit"
        }
        val body = listOfNotNull(
            resetText.takeIf { it.isNotBlank() }?.let { "Back $it" },
            alert.suggestLabel?.let { "$it has the most left" },
        ).joinToString(". ")
        val i = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(MainActivity.EXTRA_SWITCH_ACCOUNT, alert.suggestId ?: "")
        }
        val open = PendingIntent.getActivity(context, ID_USAGE_BASE + (alert.accountId.hashCode() and 0xfff), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(context, CH_SESSIONS)
            .setSmallIcon(R.drawable.ic_complication)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(open)
            .apply { alert.suggestLabel?.let { addAction(0, "Switch to $it", open) } }
            .setAutoCancel(true)
            .setSilent(true)
            .build()
        notifySafe(ID_USAGE_BASE + (alert.accountId.hashCode() and 0xfff), n)
    }

    private fun openApp(requestCode: Int, sessionId: String? = null): PendingIntent {
        val i = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (sessionId != null) putExtra(MainActivity.EXTRA_SESSION_ID, sessionId)
        }
        return PendingIntent.getActivity(context, requestCode, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    @SuppressLint("MissingPermission") // checked right here; lint can't follow the variable
    private fun notifySafe(id: Int, n: Notification) {
        val granted = Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (granted) nm.notify(id, n)
    }

    private fun permissionId(requestId: String) = ID_PERMISSION_BASE + (requestId.hashCode() and 0xffff)

    companion object {
        const val CH_PERMISSION = "permission_requests"
        const val CH_SESSIONS = "session_updates"
        const val CH_CONNECTION = "connection"
        const val ID_CONNECTION = 1
        private const val ID_PERMISSION_BASE = 0x10000
        private const val ID_SESSION_BASE = 0x20000
        private const val ID_USAGE_BASE = 0x30000
    }
}

object PermissionText {
    fun verb(tool: String): String = when (tool) {
        "Bash" -> "run"
        "Edit", "MultiEdit", "Write", "NotebookEdit" -> "edit"
        "WebFetch" -> "fetch"
        "WebSearch" -> "search"
        "" -> "continue"
        else -> "use $tool"
    }
}
