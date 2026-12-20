package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.protocol.FailReason
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.SessionDot
import dev.kartik.claudewatch.ui.StatusDot
import dev.kartik.claudewatch.ui.theme.Cw

/** Design screen 2: every session, needs-you first; live via session.updated. */
@Composable
fun SessionListScreen(graph: AppGraph, onOpen: (String) -> Unit, onSettings: () -> Unit, onRepair: () -> Unit) {
    val state by graph.core.state.collectAsState()
    val conn by graph.client.state.collectAsState()
    val creds by graph.credentials.collectAsState()
    val sessions = state.sortedSessions
    val needs = state.counts.needsYou

    CwList {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Sessions", color = Cw.Text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                if (needs > 0) {
                    Text(
                        "$needs needs you",
                        color = Cw.OnNeedsYou, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(Cw.NeedsYou).padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            }
        }

        connectionBanner(conn, creds?.bridgeName)?.let { (text, isFatal) ->
            item {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        StatusDot(if (isFatal) Cw.Bad else Cw.Clay, pulsing = !isFatal, size = 6.dp)
                        Text(text, color = if (isFatal) Cw.Bad else Cw.TextDim, fontSize = 11.sp, textAlign = TextAlign.Center)
                    }
                    if (conn is ConnState.Failed && (conn as ConnState.Failed).reason in setOf(FailReason.BAD_DEVICE, FailReason.WRONG_MAC)) {
                        PillButton("Pair again", modifier = Modifier.padding(top = 4.dp), background = Cw.Clay, color = Cw.Black, bold = true, onClick = onRepair)
                    } else if (conn is ConnState.Failed || conn is ConnState.Retrying) {
                        PillButton("Retry now", modifier = Modifier.padding(top = 4.dp), onClick = { graph.connectIfPaired(); graph.client.nudge() })
                    }
                }
            }
        }

        if (sessions.isEmpty()) {
            item {
                Text(
                    if (conn is ConnState.Connected) "No Claude Code sessions yet. Start one on your Mac with claude-watch run."
                    else "Sessions show up here once your Mac is connected.",
                    color = Cw.TextMuted, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.padding(8.dp),
                )
            }
        }

        items(sessions, key = { it.id }) { s ->
            val needsYou = s.state.needsYou
            RowCard(
                title = s.displayName,
                subtitle = Fmt.listSubtitle(s, state.permissionFor(s)?.summary),
                subtitleColor = if (needsYou) Cw.NeedsYou else Cw.TextDim,
                border = if (needsYou) Cw.NeedsYou else null,
                leading = { SessionDot(s) },
                modifier = Modifier.alpha(if (s.state.isDone) 0.7f else 1f),
                onClick = { onOpen(s.id) },
            )
        }

        item {
            PillButton("Settings", modifier = Modifier.padding(top = 6.dp), background = Cw.Surface2, color = Cw.TextDim, onClick = onSettings)
        }
    }
}

/** Returns banner text and whether it's a hard failure, or null when connected. */
private fun connectionBanner(c: ConnState, macName: String?): Pair<String, Boolean>? {
    val mac = macName ?: "your Mac"
    return when (c) {
        is ConnState.Connected -> null
        is ConnState.Connecting -> "Connecting to $mac…" to false
        is ConnState.AwaitingMac -> "Pairing…" to false
        is ConnState.Retrying -> "Reconnecting to $mac…" to false
        is ConnState.Failed -> when (c.reason) {
            FailReason.BAD_DEVICE -> "$mac doesn't know this watch anymore" to true
            FailReason.WRONG_MAC -> c.message to true
            else -> c.message to true
        }
        ConnState.Idle -> "Not connected" to false
    }
}
