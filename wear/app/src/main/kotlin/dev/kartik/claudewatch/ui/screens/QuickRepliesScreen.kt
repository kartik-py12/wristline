package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.rememberTextInput
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Design screen 6: one-tap prompts (editable in Settings) plus the system keyboard / handwriting. */
@Composable
fun QuickRepliesScreen(graph: AppGraph, sessionId: String, onSent: () -> Unit) {
    val state by graph.core.state.collectAsState()
    val settings by graph.settings.collectAsState()
    val name = state.sessions[sessionId]?.displayName ?: "session"
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }

    fun send(text: String) {
        if (busy) return
        busy = true
        status = "Sending…"
        scope.launch {
            val ack = graph.core.sendPrompt(sessionId, text)
            busy = false
            if (ack.ok) {
                graph.haptics.tick()
                status = "Sent"
                sent = true
            } else {
                status = ack.error ?: "Not sent"
            }
        }
    }

    LaunchedEffect(sent) { if (sent) { delay(700); onSent() } }

    val type = rememberTextInput("Message to $name") { send(it) }

    CwList {
        item { Text("Reply to $name", color = Cw.TextDim, fontSize = 12.sp, maxLines = 1) }
        items(settings.quickReplies) { reply ->
            PillButton(reply, modifier = Modifier.fillMaxWidth(0.9f), enabled = !busy, onClick = { send(reply) })
        }
        item {
            PillButton(
                "Type…",
                modifier = Modifier.fillMaxWidth(0.7f),
                background = Cw.Black,
                color = Cw.ClayLight,
                border = BorderStroke(1.dp, Cw.Outline),
                bold = true,
                enabled = !busy,
                onClick = type,
            )
        }
        status?.let { s ->
            item { Text(s, color = if (s == "Sent" || s == "Sending…") Cw.TextDim else Cw.Bad, fontSize = 12.sp, textAlign = TextAlign.Center) }
        }
    }
}
