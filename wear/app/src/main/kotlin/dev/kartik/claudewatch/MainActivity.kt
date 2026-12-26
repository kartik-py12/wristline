package dev.kartik.claudewatch

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.kartik.claudewatch.ui.ClaudeWatchApp

class MainActivity : ComponentActivity() {
    private var openSessionId by mutableStateOf<String?>(null)
    private var openSwitchTo by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        openSessionId = intent?.getStringExtra(EXTRA_SESSION_ID)
        openSwitchTo = intent?.getStringExtra(EXTRA_SWITCH_ACCOUNT)
        val graph = AppGraph.get(this)
        setContent {
            ClaudeWatchApp(
                graph, openSessionId, onOpenedSession = { openSessionId = null },
                openSwitchTo = openSwitchTo, onOpenedSwitch = { openSwitchTo = null },
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.getStringExtra(EXTRA_SESSION_ID)?.let { openSessionId = it }
        intent.getStringExtra(EXTRA_SWITCH_ACCOUNT)?.let { openSwitchTo = it }
    }

    companion object {
        const val EXTRA_SESSION_ID = "sessionId"
        /** Open the accounts screen ("") or the switch confirm for this account id (from a usage alert). */
        const val EXTRA_SWITCH_ACCOUNT = "switchAccount"
    }
}

object BuildConfigInfo {
    fun versionName(context: Context): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: ""
}
