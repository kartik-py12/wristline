package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.PermissionActivity
import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.protocol.SessionStatus
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CircleIconButton
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.ProgressRing
import dev.kartik.claudewatch.ui.SessionDot
import dev.kartik.claudewatch.ui.statusColor
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.launch

/**
 * Design screen 3, laid out for a round screen: name, status, what it's doing now, task progress
 * (ring at the edge), Claude's "so far" summary, last words, then the actions.
 */
@Composable
fun SessionDetailScreen(graph: AppGraph, sessionId: String, onVoice: () -> Unit, onReplies: () -> Unit, onFeed: () -> Unit, onSummary: () -> Unit = {}) {
    DisposableEffect(sessionId) {
        val release = graph.watchSession(sessionId)
        onDispose { release() }
    }
    LaunchedEffect(sessionId) { graph.core.requestInsight(sessionId) }
    val state by graph.core.state.collectAsState()
    val session = state.sessions[sessionId]
    val insight = state.insights[sessionId]
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var armedStop by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }

    Box(Modifier.fillMaxSize()) {
        if (session != null && session.todos.isNotEmpty()) {
            ProgressRing(session.todosDone.toFloat() / session.todos.size, statusColor(session.state))
        }

        CwList {
            if (session == null) {
                item { BodyText("This session has ended", color = Cw.TextDim, size = 13.sp) }
                return@CwList
            }
            item {
                BodyText(session.displayName, color = Cw.Text, size = 15.sp, weight = FontWeight.SemiBold, maxLines = 1, inset = 26.dp)
            }
            item {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 26.dp),
                ) {
                    SessionDot(session)
                    Text(statusLine(session), color = Cw.TextDim, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            session.branch?.takeIf { it.isNotBlank() }?.let { b ->
                item { BodyText(b, color = Cw.TextFaint, size = 10.sp, lineHeight = 12.sp, maxLines = 1, inset = 34.dp) }
            }
            item {
                BodyText(
                    headline(session),
                    color = if (session.state.needsYou) Cw.NeedsYou else Cw.Text,
                    size = 15.sp, lineHeight = 19.sp, weight = FontWeight.SemiBold, maxLines = 2, inset = 20.dp,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            taskLine(session)?.let { line ->
                item { BodyText(line, color = Cw.ClayLight, size = 12.sp, maxLines = 2, inset = 22.dp) }
            }
            if (insight != null && (insight.summary.isNotBlank() || insight.pending)) {
                item { SoFar(insight.summary, insight.pending, onSummary) }
            }
            session.lastMessage?.takeIf { it.isNotBlank() }?.let { msg ->
                item {
                    BodyText("\u201C$msg\u201D", color = Cw.TextMuted, size = 12.sp, maxLines = 5, inset = 24.dp, modifier = Modifier.padding(top = 2.dp))
                }
            }
            val permission = state.permissionFor(session)
            if (session.state == SessionStatus.NEEDS_PERMISSION) {
                item {
                    PillButton(
                        if (permission != null) "Review request" else "Approve in terminal",
                        background = Cw.NeedsYou, color = Cw.OnNeedsYou, bold = true,
                        enabled = permission != null || session.pendingPermissionId != null,
                        onClick = {
                            val rid = permission?.requestId ?: session.pendingPermissionId ?: return@PillButton
                            context.startActivity(PermissionActivity.intent(context, rid, session.id))
                        },
                    )
                }
            }
            val canSend = Fmt.sendPath(session) != null
            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 6.dp)) {
                    CircleIconButton(CwIcons.Mic, "Speak a prompt", Cw.Clay, Cw.Black, enabled = canSend, onClick = onVoice)
                    CircleIconButton(CwIcons.Keyboard, "Reply", Cw.Surface2, Cw.Text, enabled = canSend, onClick = onReplies)
                    CircleIconButton(CwIcons.Feed, "What happened", Cw.Surface2, Cw.Text, onClick = onFeed)
                }
            }
            if (!canSend) {
                item {
                    BodyText(
                        if (session.open) "Open in a terminal the watch can't type into. Start it with claude-watch run, or in Terminal.app."
                        else "Can't send to this session right now.",
                        color = Cw.TextFaint, size = 10.sp, lineHeight = 13.sp, inset = 30.dp,
                    )
                }
            }
            if (session.state == SessionStatus.WORKING && (session.controllable.tmux || session.controllable.terminal)) {
                item {
                    PillButton(
                        if (armedStop) "Tap again to stop" else "Stop (Esc)",
                        background = if (armedStop) Cw.Bad else Cw.Black,
                        color = if (armedStop) Cw.Black else Cw.TextDim,
                        border = BorderStroke(1.dp, Cw.Outline),
                        modifier = Modifier.padding(top = 4.dp),
                        onClick = {
                            if (!armedStop) armedStop = true
                            else {
                                armedStop = false
                                scope.launch {
                                    val ack = graph.core.interrupt(session.id)
                                    note = if (ack.ok) "Sent Esc" else ack.error ?: "Couldn't stop it"
                                }
                            }
                        },
                    )
                }
            }
            note?.let { n -> item { BodyText(n, color = Cw.TextDim, size = 11.sp) } }
        }
    }
}

/** Claude's one-line summary of the session so far. */
@Composable
private fun SoFar(summary: String, pending: Boolean, onOpen: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp)
            .clip(RoundedCornerShape(14.dp)).background(Cw.Surface)
            .clickable(onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("So far · tap to read", color = Cw.ClayLight, fontSize = 10.sp, fontWeight = FontWeight.SemiBold)
        Text(
            summary.ifBlank { "Catching up on this session…" },
            color = if (summary.isBlank()) Cw.TextFaint else Cw.Text,
            fontSize = 13.sp, lineHeight = 17.sp, textAlign = TextAlign.Center, maxLines = 5, overflow = TextOverflow.Ellipsis,
        )
        if (pending && summary.isNotBlank()) Text("updating…", color = Cw.TextFaint, fontSize = 9.sp)
    }
}

private fun statusLine(s: Session): String = listOfNotNull(
    Fmt.statusWord(s.state, s.open),
    if (s.state == SessionStatus.WORKING) Fmt.duration(s.startedAt).takeIf { it.isNotBlank() } else Fmt.ago(s.lastActivityAt).takeIf { it.isNotBlank() },
).joinToString(" · ")

private fun headline(s: Session): String = when (s.state) {
    SessionStatus.NEEDS_PERMISSION -> s.activity?.takeIf { it.isNotBlank() } ?: "Waiting for your approval"
    SessionStatus.WAITING_INPUT -> "Waiting for your reply"
    SessionStatus.WORKING -> s.activity?.takeIf { it.isNotBlank() } ?: "Working"
    SessionStatus.IDLE -> if (s.open) "Idle" else "Done"
    SessionStatus.ENDED -> "Session ended"
}

private fun taskLine(s: Session): String? {
    if (s.todos.isEmpty()) return null
    val n = s.todos.size
    val idx = s.todos.indexOfFirst { it.isInProgress }
    return when {
        idx >= 0 -> "Task ${idx + 1} of $n · ${s.todos[idx].content}"
        s.todosDone == n -> "All $n tasks done"
        else -> "${s.todosDone} of $n tasks done"
    }
}
