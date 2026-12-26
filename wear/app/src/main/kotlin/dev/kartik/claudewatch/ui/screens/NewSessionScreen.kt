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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.Project
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.rememberTextInput
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Start a new Claude Code session on the Mac: pick a folder sessions have run in, then say or type
 * what it should do. The Mac starts it as a background session (`claude --bg`), which the watch can
 * follow and send to like any other.
 */
@Composable
fun NewSessionScreen(graph: AppGraph, onSpeak: (String) -> Unit, onStarted: (String?) -> Unit) {
    var projects by remember { mutableStateOf<List<Project>?>(null) }
    var picked by remember { mutableStateOf<Project?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var started by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) { projects = graph.core.projects() }
    LaunchedEffect(started) { started?.let { delay(900); onStarted(it.ifBlank { null }) } }

    fun create(text: String) {
        val p = picked ?: return
        if (busy || text.isBlank()) return
        busy = true
        status = "Starting…"
        scope.launch {
            val ack = graph.core.createSession(p.path, text)
            busy = false
            if (ack.ok) {
                graph.haptics.tick()
                status = "Started"
                started = ack.sessionId ?: ""
            } else status = ack.error ?: "Couldn't start it"
        }
    }
    val type = rememberTextInput("What should Claude do?") { create(it) }

    CwList {
        item { BodyText("New session", color = Cw.Text, size = 15.sp, weight = FontWeight.SemiBold, maxLines = 1) }
        val p = picked
        if (p == null) {
            item { BodyText("Pick a folder on your Mac", color = Cw.TextDim, size = 11.sp) }
            when (val list = projects) {
                null -> item { BodyText("Loading folders…", color = Cw.TextFaint, size = 11.sp) }
                else -> if (list.isEmpty()) {
                    item { BodyText("No folders yet. Start one session on the Mac first.", color = Cw.TextFaint, size = 11.sp) }
                } else {
                    items(list, key = { it.path }) { proj ->
                        RowCard(title = proj.name, subtitle = Fmt.shortPath(proj.path), onClick = { picked = proj })
                    }
                }
            }
        } else {
            item { BodyText("in ${p.name}", color = Cw.ClayLight, size = 12.sp, maxLines = 1) }
            item { BodyText(Fmt.shortPath(p.path), color = Cw.TextFaint, size = 10.sp, maxLines = 2) }
            item {
                PillButton("Speak the task", modifier = Modifier.fillMaxWidth(0.8f).padding(top = 6.dp), background = Cw.Clay, color = Cw.Black, bold = true, enabled = !busy) {
                    onSpeak(p.path)
                }
            }
            item {
                PillButton("Type…", modifier = Modifier.fillMaxWidth(0.8f), background = Cw.Black, color = Cw.ClayLight, border = BorderStroke(1.dp, Cw.Outline), bold = true, enabled = !busy, onClick = type)
            }
            item { PillButton("Other folder", background = Cw.Black, color = Cw.TextDim, enabled = !busy) { picked = null } }
        }
        status?.let { s -> item { BodyText(s, color = if (s == "Started" || s == "Starting…") Cw.TextDim else Cw.Bad, size = 12.sp) } }
    }
}

/** Claude's summary of a session, big and scrollable (tap "So far" on the detail screen). */
@Composable
fun SummaryScreen(graph: AppGraph, sessionId: String) {
    val state by graph.core.state.collectAsState()
    val session = state.sessions[sessionId]
    val insight = state.insights[sessionId]
    LaunchedEffect(sessionId) { graph.core.requestInsight(sessionId) }
    CwList {
        item { BodyText(session?.displayName ?: "Session", color = Cw.TextDim, size = 12.sp, maxLines = 1, inset = 28.dp) }
        item { BodyText("So far", color = Cw.ClayLight, size = 12.sp, weight = FontWeight.SemiBold) }
        item {
            BodyText(
                insight?.summary?.ifBlank { null } ?: "Claude is catching up on this session…",
                color = Cw.Text, size = 17.sp, lineHeight = 23.sp, inset = 20.dp,
            )
        }
        if (insight?.pending == true) item { BodyText("updating…", color = Cw.TextFaint, size = 10.sp) }
        session?.lastMessage?.takeIf { it.isNotBlank() }?.let { msg ->
            item { BodyText("Last message", color = Cw.TextFaint, size = 10.sp, modifier = Modifier.padding(top = 8.dp)) }
            item { BodyText(msg, color = Cw.TextMuted, size = 13.sp, lineHeight = 18.sp, inset = 22.dp) }
        }
    }
}
