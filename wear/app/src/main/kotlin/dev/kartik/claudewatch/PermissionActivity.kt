package dev.kartik.claudewatch

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.wear.compose.material3.AppScaffold
import dev.kartik.claudewatch.ui.screens.PermissionScreen
import dev.kartik.claudewatch.ui.theme.ClaudeWatchTheme

/**
 * Full-screen approve/deny. Started by the permission notification's full-screen intent (so it
 * shows even over the watch face / when the screen was off), by its content tap, or directly by
 * the app when it is in the foreground.
 */
class PermissionActivity : ComponentActivity() {
    private var requestId by mutableStateOf("")
    private var sessionId by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        readIntent(intent)
        val graph = AppGraph.get(this)
        // Make sure we are (re)connecting so the answer can be delivered.
        graph.connectIfPaired()
        setContent {
            ClaudeWatchTheme {
                AppScaffold {
                    PermissionScreen(graph, requestId, sessionId, onFinish = { finish() })
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        readIntent(intent)
    }

    private fun readIntent(i: Intent?) {
        requestId = i?.getStringExtra(EXTRA_REQUEST_ID).orEmpty()
        sessionId = i?.getStringExtra(EXTRA_SESSION_ID)
    }

    companion object {
        private const val EXTRA_REQUEST_ID = "requestId"
        private const val EXTRA_SESSION_ID = "sessionId"

        fun intent(context: Context, requestId: String, sessionId: String? = null): Intent =
            Intent(context, PermissionActivity::class.java)
                .putExtra(EXTRA_REQUEST_ID, requestId)
                .apply { if (sessionId != null) putExtra(EXTRA_SESSION_ID, sessionId) }
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
