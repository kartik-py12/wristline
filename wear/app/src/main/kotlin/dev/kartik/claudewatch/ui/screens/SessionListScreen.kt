package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.protocol.FailReason
import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.SessionDot
import dev.kartik.claudewatch.ui.StatusDot
import dev.kartik.claudewatch.ui.theme.Cw

private const val FIRST_PAGE = 6
private const val PAGE = 10

/**
 * Design screen 2. Shows the sessions you're working on first (needs you, working, then the most
 * recent), a page at a time with "Load more". The order is frozen while you look: rows only move
 * when a session starts needing you, or when you reopen the list, so a tap never lands on a
 * different session than the one you aimed at.
 */
@Composable
fun SessionListScreen(
    graph: AppGraph,
    onOpen: (String) -> Unit,
    onSettings: () -> Unit,
    onRepair: () -> Unit,
    onNew: () -> Unit = {},
    onAccounts: () -> Unit = {},
) {
    val state by graph.core.state.collectAsState()
    val conn by graph.client.state.collectAsState()
    val creds by graph.credentials.collectAsState()
    val needs = state.counts.needsYou

    var order by remember { mutableStateOf(emptyList<String>()) }
    var shown by rememberSaveable { mutableIntStateOf(FIRST_PAGE) }
    order = stableOrder(order, state.sortedSessions)
    val sessions = order.mapNotNull { state.sessions[it] }
    // Everything that needs you or is working is always on the first page.
    val mustShow = sessions.count { it.state.needsYou || it.state == dev.kartik.claudewatch.protocol.SessionStatus.WORKING }
    val visible = sessions.take(maxOf(shown, mustShow))
    val hidden = sessions.size - visible.size

    CwList {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Sessions", color = Cw.Text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                if (needs > 0) {
                    Text(
                        "$needs needs you",
                        color = Cw.OnNeedsYou, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(Cw.NeedsYou).padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            }
        }

        // Only once the Mac has more than one account: the active one and how full it is.
        val active = state.activeAccount
        if (active != null && state.accounts.size > 1) {
            item { AccountChip(active, onClick = onAccounts) }
        }

        connectionBanner(conn, creds?.bridgeName)?.let { (text, isFatal) ->
            item {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        StatusDot(if (isFatal) Cw.Bad else Cw.Clay, pulsing = !isFatal, size = 6.dp)
                        Text(text, color = if (isFatal) Cw.Bad else Cw.TextDim, fontSize = 11.sp, lineHeight = 14.sp, textAlign = TextAlign.Center, maxLines = 3)
                    }
                    if (conn is ConnState.Failed && (conn as ConnState.Failed).reason in setOf(FailReason.BAD_DEVICE, FailReason.WRONG_MAC)) {
                        PillButton("Pair again", modifier = Modifier.padding(top = 4.dp), background = Cw.Clay, color = Cw.Black, bold = true, onClick = onRepair)
                    } else {
                        PillButton("Reconnect", modifier = Modifier.padding(top = 4.dp), onClick = { graph.reconnectNow() })
                    }
                }
            }
        }

        if (conn is ConnState.Connected) {
            item { PillButton("+ New session", background = Cw.Surface2, color = Cw.ClayLight, bold = true, onClick = onNew) }
        }

        if (sessions.isEmpty()) {
            item {
                BodyText(
                    if (conn is ConnState.Connected) "No Claude Code sessions on your Mac right now."
                    else "Sessions show up here once your Mac is connected.",
                    color = Cw.TextMuted,
                )
            }
        }

        items(visible, key = { it.id }) { s ->
            val needsYou = s.state.needsYou
            val onOther = s.account != null && state.accounts.size > 1 && s.account != state.activeAccountId
            val sub = Fmt.listSubtitle(s, state.permissionFor(s)?.summary)
            RowCard(
                title = s.displayName,
                subtitle = when {
                    s.limited -> "Stopped at its limit · ${state.account(s.account)?.displayName ?: "its account"}"
                    onOther -> "$sub · ${state.account(s.account)?.displayName}"
                    else -> sub
                },
                subtitleColor = if (s.limited) Cw.Bad else if (needsYou) Cw.NeedsYou else Cw.TextDim,
                border = if (needsYou) Cw.NeedsYou else null,
                leading = { SessionDot(s) },
                modifier = Modifier.alpha(if (s.state.isDone && !s.open) 0.7f else 1f),
                onClick = { onOpen(s.id) },
            )
        }

        if (hidden > 0) {
            item {
                PillButton(
                    "Load more ($hidden)",
                    modifier = Modifier.padding(top = 4.dp),
                    background = Cw.Surface2, color = Cw.Text,
                    onClick = { shown = visible.size + PAGE },
                )
            }
        }

        item {
            PillButton("Settings", modifier = Modifier.padding(top = 6.dp), background = Cw.Black, color = Cw.TextDim, onClick = onSettings)
        }
    }
}

/**
 * Keep the previous order; new sessions go in at their sorted position, sessions that now need you
 * jump to the top (that's the point of the list), removed ones disappear.
 */
internal fun stableOrder(previous: List<String>, sorted: List<Session>): List<String> {
    if (previous.isEmpty()) return sorted.map { it.id }
    val byId = sorted.associateBy { it.id }
    val needsYou = sorted.filter { it.state.needsYou }.map { it.id }
    val kept = previous.filter { it in byId && it !in needsYou }
    val known = previous.toSet()
    val result = ArrayList<String>(sorted.size)
    result += needsYou
    // Insert newcomers where the fresh sort puts them relative to the kept rows.
    val newcomers = sorted.filter { it.id !in known && it.id !in needsYou }.map { it.id }.toMutableList()
    for (id in kept) {
        while (newcomers.isNotEmpty() && sorted.indexOfFirst { it.id == newcomers[0] } < sorted.indexOfFirst { it.id == id }) {
            result += newcomers.removeAt(0)
        }
        result += id
    }
    result += newcomers
    return result
}

/** Returns banner text and whether it's a hard failure, or null when connected. */
private fun connectionBanner(c: ConnState, macName: String?): Pair<String, Boolean>? {
    val mac = macName ?: "your Mac"
    return when (c) {
        is ConnState.Connected -> null
        is ConnState.Connecting -> (if (c.viaRelay) "Reaching $mac through your relay…" else "Connecting to $mac…") to false
        is ConnState.AwaitingMac -> "Pairing…" to false
        is ConnState.Retrying -> "Can't reach $mac. Trying again…" to false
        is ConnState.Failed -> when (c.reason) {
            FailReason.BAD_DEVICE -> "$mac doesn't know this watch anymore" to true
            else -> c.message to true
        }
        ConnState.Idle -> "Not connected" to false
    }
}
