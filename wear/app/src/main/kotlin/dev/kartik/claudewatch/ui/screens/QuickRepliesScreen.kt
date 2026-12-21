package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.rememberTextInput
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Design screen 6: replies Claude suggests for where this session is right now (made on the Mac
 * from the session's recent activity), the user's own saved replies, typing, and voice.
 */
@Composable
fun QuickRepliesScreen(graph: AppGraph, sessionId: String, onSent: () -> Unit, onVoice: () -> Unit = {}) {
    val state by graph.core.state.collectAsState()
    val settings by graph.settings.collectAsState()
    val session = state.sessions[sessionId]
    val name = session?.displayName ?: "session"
    val insight = state.insights[sessionId]
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }

    LaunchedEffect(sessionId) { graph.core.requestInsight(sessionId) }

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
    val suggestions = insight?.replies.orEmpty()
    val saved = settings.quickReplies.filter { it !in suggestions }

    CwList {
        item { BodyText("Reply to $name", color = Cw.TextDim, size = 12.sp, maxLines = 1, inset = 28.dp) }
        session?.let { s -> Fmt.sendPath(s)?.let { path -> item { BodyText("via $path", color = Cw.TextFaint, size = 9.sp, maxLines = 1) } } }

        when {
            suggestions.isNotEmpty() -> items(suggestions) { reply ->
                PillButton(reply, modifier = Modifier.fillMaxWidth(0.88f), background = Cw.Surface, enabled = !busy, onClick = { send(reply) })
            }
            insight?.failed == true -> item { BodyText("No suggestions right now", color = Cw.TextFaint, size = 11.sp) }
            else -> item { BodyText("Claude is thinking of replies…", color = Cw.TextFaint, size = 11.sp) }
        }
        if (insight?.pending == true && suggestions.isNotEmpty()) {
            item { BodyText("updating for the latest turn…", color = Cw.TextFaint, size = 9.sp) }
        }

        if (saved.isNotEmpty()) {
            item { BodyText("Saved", color = Cw.TextFaint, size = 10.sp, modifier = Modifier.padding(top = 4.dp)) }
            items(saved) { reply ->
                PillButton(reply, modifier = Modifier.fillMaxWidth(0.88f), background = Cw.Surface2, enabled = !busy, onClick = { send(reply) })
            }
        }
        item {
            PillButton(
                "Type…",
                modifier = Modifier.fillMaxWidth(0.7f).padding(top = 4.dp),
                background = Cw.Black,
                color = Cw.ClayLight,
                border = BorderStroke(1.dp, Cw.Outline),
                bold = true,
                enabled = !busy,
                onClick = type,
            )
        }
        item {
            PillButton("Speak…", modifier = Modifier.fillMaxWidth(0.7f), background = Cw.Black, color = Cw.ClayLight, border = BorderStroke(1.dp, Cw.Outline), bold = true, enabled = !busy, onClick = onVoice)
        }
        status?.let { s ->
            item { BodyText(s, color = if (s == "Sent" || s == "Sending…") Cw.TextDim else Cw.Bad, size = 12.sp) }
        }
    }
}
