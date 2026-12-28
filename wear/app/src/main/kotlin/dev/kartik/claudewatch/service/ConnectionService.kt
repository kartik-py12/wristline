package dev.kartik.claudewatch.service

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.ConnState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Foreground service (type connectedDevice: a live link to an external device, the Mac) that
 * keeps the process and its WebSocket alive while the app is in the background, so permission
 * requests still buzz the watch. The connection itself lives in [AppGraph]; this only holds the
 * process in the foreground and shows the ongoing notification.
 */
class ConnectionService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var watcher: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val graph = AppGraph.get(this)
        try {
            ServiceCompat.startForeground(
                this,
                Notifier.ID_CONNECTION,
                graph.notifier.connectionNotification("Connecting to your Mac…"),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        } catch (e: Exception) {
            // e.g. ForegroundServiceStartNotAllowedException if started from the background.
            Log.w(TAG, "could not enter foreground", e)
            stopSelf()
            return START_NOT_STICKY
        }
        graph.connectIfPaired()
        if (watcher == null) {
            watcher = scope.launch {
                graph.client.state.map(::describe).distinctUntilChanged().collect { graph.notifier.updateConnection(it) }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun describe(s: ConnState): String = when (s) {
        is ConnState.Connected -> if (s.viaRelay) "Connected to ${s.bridgeName} via relay" else "Connected to ${s.bridgeName}"
        is ConnState.Connecting -> "Connecting to your Mac…"
        is ConnState.Retrying -> "Reconnecting…"
        is ConnState.AwaitingMac -> "Pairing…"
        is ConnState.Failed -> s.message
        ConnState.Idle -> "Not connected"
    }

    companion object {
        private const val TAG = "ConnectionService"

        fun start(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, ConnectionService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "start failed", e)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, ConnectionService::class.java))
        }
    }
}
