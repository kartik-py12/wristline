package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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

/** Design screen 3: to-do ring around the edge, what it's doing now, last words, actions. */
@Composable
fun SessionDetailScreen(graph: AppGraph, sessionId: String, onVoice: () -> Unit, onReplies: () -> Unit, onFeed: () -> Unit) {
    DisposableEffect(sessionId) {
        val release = graph.watchSession(sessionId)
        onDispose { release() }
    }
    val state by graph.core.state.collectAsState()
    val session = state.sessions[sessionId]
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var armedStop by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf<String?>(null) }

    Box(Modifier.fillMaxSize()) {
        if (session != null && session.todos.isNotEmpty()) {
            ProgressRing(session.todosDone.toFloat() / session.todos.size, statusColor(session.state))
        } else {
            ProgressRing(0f, Cw.Clay)
        }

        CwList(autoCenterIndex = 2) {
            if (session == null) {
                item { Text("This session has ended", color = Cw.TextDim, fontSize = 13.sp, textAlign = TextAlign.Center) }
                return@CwList
            }
            item { Text(session.displayName, color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            item {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    SessionDot(session)
                    Text(statusLine(session), color = Cw.TextDim, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            item {
                Text(
                    headline(session),
                    color = if (session.state.needsYou) Cw.NeedsYou else Cw.Text,
                    fontSize = 17.sp, fontWeight = FontWeight.SemiBold, lineHeight = 21.sp, textAlign = TextAlign.Center,
                    maxLines = 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp),
                )
            }
            taskLine(session)?.let { line ->
                item { Text(line, color = Cw.ClayLight, fontSize = 12.sp, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            }
            session.lastMessage?.takeIf { it.isNotBlank() }?.let { msg ->
                item {
                    Text(
                        "\u201C$msg\u201D", color = Cw.TextMuted, fontSize = 12.sp, lineHeight = 16.sp, textAlign = TextAlign.Center,
                        maxLines = 5, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 210.dp),
                    )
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
            item {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 6.dp)) {
                    CircleIconButton(CwIcons.Mic, "Speak a prompt", Cw.Clay, Cw.Black, onClick = onVoice)
                    CircleIconButton(CwIcons.Keyboard, "Quick replies and keyboard", Cw.Surface2, Cw.Text, onClick = onReplies)
                    CircleIconButton(CwIcons.Feed, "Activity feed", Cw.Surface2, Cw.Text, onClick = onFeed)
                }
            }
            if (session.state == SessionStatus.WORKING && session.controllable.tmux) {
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
            note?.let { n -> item { Text(n, color = Cw.TextDim, fontSize = 11.sp) } }
        }
    }
}

private fun statusLine(s: Session): String = listOfNotNull(
    Fmt.statusWord(s.state),
    s.branch?.takeIf { it.isNotBlank() },
    Fmt.duration(s.startedAt).takeIf { it.isNotBlank() && s.state == SessionStatus.WORKING }
        ?: Fmt.ago(s.lastActivityAt).takeIf { it.isNotBlank() },
).joinToString(" · ")

private fun headline(s: Session): String = when (s.state) {
    SessionStatus.NEEDS_PERMISSION -> s.activity?.takeIf { it.isNotBlank() } ?: "Waiting for your approval"
    SessionStatus.WAITING_INPUT -> "Waiting for your reply"
    SessionStatus.WORKING -> s.activity?.takeIf { it.isNotBlank() } ?: "Working"
    SessionStatus.IDLE -> "Done"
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
