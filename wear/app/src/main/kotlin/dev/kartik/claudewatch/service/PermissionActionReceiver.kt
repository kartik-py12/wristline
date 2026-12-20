package dev.kartik.claudewatch.service

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast
import dev.kartik.claudewatch.AppGraph
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Allow / Deny buttons on the permission notification. */
class PermissionActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val requestId = intent.getStringExtra(EXTRA_REQUEST_ID) ?: return
        val allow = intent.getBooleanExtra(EXTRA_ALLOW, false)
        val graph = AppGraph.get(context)
        val done = goAsync()
        graph.scope.launch {
            try {
                val ack = graph.core.respondPermission(requestId, allow)
                if (ack.ok) graph.notifier.cancelPermission(requestId)
                else withContext(Dispatchers.Main) {
                    Toast.makeText(context.applicationContext, ack.error ?: "Couldn't reach your Mac", Toast.LENGTH_SHORT).show()
                }
            } finally {
                done.finish()
            }
        }
    }

    companion object {
        private const val EXTRA_REQUEST_ID = "requestId"
        private const val EXTRA_ALLOW = "allow"

        fun pending(context: Context, requestId: String, allow: Boolean): PendingIntent {
            val i = Intent(context, PermissionActionReceiver::class.java)
                .putExtra(EXTRA_REQUEST_ID, requestId)
                .putExtra(EXTRA_ALLOW, allow)
            val code = (requestId.hashCode() * 2) + if (allow) 1 else 0
            return PendingIntent.getBroadcast(context, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
    }
}
