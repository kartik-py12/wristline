package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.Account
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.protocol.SessionStatus
import dev.kartik.claudewatch.protocol.UsageWindow
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Calendar
import java.util.Date

/** Green under 80%, yellow to 95%, red above (and at a limit). */
fun usageColor(pct: Double?, limited: Boolean = false): Color = when {
    limited || (pct ?: 0.0) >= 95.0 -> Cw.Bad
    (pct ?: 0.0) >= 80.0 -> Cw.NeedsYou
    else -> Cw.Good
}

/** Two rings: outer = 5-hour window, inner = week. Grey track when there's no reading yet. */
@Composable
fun UsageRings(fiveHour: UsageWindow?, sevenDay: UsageWindow?, limited: Boolean, size: Dp = 30.dp, modifier: Modifier = Modifier) {
    val label = buildString {
        append("5 hours ").append(fiveHour?.let { "${it.pct.toInt()}%" } ?: "unknown")
        append(", week ").append(sevenDay?.let { "${it.pct.toInt()}%" } ?: "unknown")
        if (limited) append(", at limit")
    }
    Canvas(modifier.size(size).semantics { contentDescription = label }) {
        val outerW = 3.2.dp.toPx()
        val innerW = 3.dp.toPx()
        val gap = 2.dp.toPx()
        fun ring(inset: Float, w: Float, pct: Double?, color: Color) {
            val pad = inset + w / 2
            val arc = Size(this.size.width - 2 * pad, this.size.height - 2 * pad)
            val tl = Offset(pad, pad)
            drawArc(Cw.Outline, 0f, 360f, useCenter = false, topLeft = tl, size = arc, style = Stroke(w))
            val p = ((pct ?: 0.0) / 100.0).coerceIn(0.0, 1.0).toFloat()
            if (p > 0f) drawArc(color, -90f, 360f * p, useCenter = false, topLeft = tl, size = arc, style = Stroke(w, cap = StrokeCap.Round))
        }
        if (limited && fiveHour == null) ring(0f, outerW, 100.0, Cw.Bad)
        else ring(0f, outerW, fiveHour?.pct, usageColor(fiveHour?.pct, limited))
        ring(outerW + gap, innerW, sevenDay?.pct, usageColor(sevenDay?.pct))
    }
}

object AccountFmt {
    /** 3:40 PM today, or Thu 9:00 AM. */
    fun clock(ms: Long?, now: Long = System.currentTimeMillis()): String {
        if (ms == null || ms <= 0) return ""
        val c = Calendar.getInstance().apply { timeInMillis = ms }
        val today = Calendar.getInstance().apply { timeInMillis = now }
        val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(ms))
        val sameDay = c.get(Calendar.YEAR) == today.get(Calendar.YEAR) && c.get(Calendar.DAY_OF_YEAR) == today.get(Calendar.DAY_OF_YEAR)
        if (sameDay) return time
        val day = c.getDisplayName(Calendar.DAY_OF_WEEK, Calendar.SHORT, java.util.Locale.getDefault()) ?: ""
        return "$day $time".trim()
    }

    fun pct(w: UsageWindow?): String = w?.let { "${it.pct.toInt()}%" } ?: "–"

    fun subtitle(a: Account): String = when {
        !a.loggedIn -> "Not logged in on your Mac"
        a.limited -> "At limit" + (a.limitedUntil?.let { " · back ${clock(it)}" } ?: "")
        a.fiveHour == null && a.sevenDay == null -> "No usage seen yet"
        else -> "5h ${pct(a.fiveHour)} · wk ${pct(a.sevenDay)}"
    }
}

/** Header chip on the sessions list: the active account and how full its 5-hour window is. */
@Composable
fun AccountChip(account: Account, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(Cw.Surface2)
            .clickable(role = Role.Button, onClickLabel = "Accounts", onClick = onClick)
            .padding(start = 6.dp, end = 10.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        UsageRings(account.fiveHour, account.sevenDay, account.limited, size = 18.dp)
        val tail = when {
            account.limited -> "at limit"
            account.fiveHour != null -> AccountFmt.pct(account.fiveHour)
            else -> null
        }
        Text(
            listOfNotNull(account.displayName, tail).joinToString(" · "),
            color = if (account.limited) Cw.Bad else Cw.Text, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Every Claude account on the Mac with its usage; tap one to switch to it. */
@Composable
fun AccountsScreen(graph: AppGraph, onPick: (String) -> Unit) {
    val state by graph.core.state.collectAsState()
    val conn by graph.client.state.collectAsState()
    LaunchedEffect(conn) { if (conn is ConnState.Connected) graph.core.refreshAccounts() }
    val accounts = state.accounts

    CwList {
        item { Text("Accounts", color = Cw.Text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
        if (accounts.isEmpty()) {
            item {
                BodyText(
                    if (conn is ConnState.Connected) "Add accounts on your Mac with: claude-watch accounts add <name>"
                    else "Accounts show up here once your Mac is connected.",
                    color = Cw.TextMuted,
                )
            }
        }
        items(accounts, key = { it.id }) { a ->
            val onBadge: (@Composable () -> Unit)? =
                if (a.active) { { Text("on", color = Cw.Clay, fontSize = 12.sp, fontWeight = FontWeight.SemiBold) } } else null
            RowCard(
                title = a.displayName,
                subtitle = AccountFmt.subtitle(a),
                subtitleColor = if (a.limited || !a.loggedIn) Cw.Bad else Cw.TextDim,
                border = if (a.active) Cw.Clay else null,
                leading = { UsageRings(a.fiveHour, a.sevenDay, a.limited) },
                trailing = onBadge,
                onClick = { if (!a.active) onPick(a.id) },
            )
        }
        if (accounts.any { it.updatedAt != null }) {
            item {
                BodyText("Outer ring: 5 hours. Inner ring: week. Readings come from your sessions.", color = Cw.TextFaint, size = 11.sp, lineHeight = 14.sp)
            }
        } else if (accounts.isNotEmpty()) {
            item {
                BodyText("No usage yet. On your Mac run: claude-watch install-statusline", color = Cw.TextFaint, size = 11.sp, lineHeight = 14.sp)
            }
        }
    }
}

/** Sessions worth offering to move: not mid-turn, not already on the target unless a limit stopped them. */
internal fun movable(sessions: Collection<Session>, targetId: String): List<Session> =
    sessions.filter { s ->
        val busy = s.state == SessionStatus.WORKING || s.state == SessionStatus.NEEDS_PERMISSION
        !busy && s.account != null && (s.account != targetId || s.limited) && (s.open || s.limited)
    }.sortedWith(compareByDescending<Session> { it.limited }.thenByDescending { it.lastActivityAt ?: 0L }).take(6)

/**
 * Switch confirm: new sessions start on [accountId]; running ones keep going. Sessions that a limit
 * stopped are ticked to move (resumed on the new account and told to carry on); idle ones can be ticked.
 */
@Composable
fun SwitchAccountScreen(graph: AppGraph, accountId: String, onDone: () -> Unit) {
    val state by graph.core.state.collectAsState()
    val scope = rememberCoroutineScope()
    val target = state.account(accountId)
    val candidates = remember(accountId) { movable(state.sessions.values, accountId) }
    var picked by remember(accountId) { mutableStateOf(candidates.filter { it.limited }.map { it.id }.toSet()) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }

    CwList {
        item {
            Text(
                "Switch to ${target?.displayName ?: "this account"}?",
                color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
                modifier = Modifier.padding(horizontal = 20.dp),
            )
        }
        if (target != null) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    UsageRings(target.fiveHour, target.sevenDay, target.limited, size = 26.dp)
                    Text(AccountFmt.subtitle(target), color = if (target.limited) Cw.Bad else Cw.TextDim, fontSize = 12.sp)
                }
            }
        }
        item { BodyText("New sessions start here. Running ones keep going.", color = Cw.TextDim) }
        if (candidates.isNotEmpty()) {
            item { BodyText("Move these over too:", color = Cw.TextMuted, size = 11.sp) }
            items(candidates, key = { it.id }) { s ->
                val on = s.id in picked
                RowCard(
                    title = s.displayName,
                    subtitle = if (s.limited) "Stopped at its limit" else "Idle on ${state.account(s.account)?.displayName ?: "another account"}",
                    subtitleColor = if (s.limited) Cw.Bad else Cw.TextDim,
                    leading = { CheckBox(on) },
                    onClick = { picked = if (on) picked - s.id else picked + s.id },
                )
            }
        }
        result?.let { msg -> item { BodyText(msg, color = Cw.TextSoft) } }
        item {
            PillButton(
                if (busy) "Switching…" else "Switch",
                modifier = Modifier.padding(top = 6.dp),
                background = Cw.Clay, color = Cw.Black, bold = true,
                enabled = !busy && target != null && result == null,
                onClick = {
                    busy = true
                    scope.launch {
                        val r = graph.core.switchAccount(accountId, picked.toList())
                        busy = false
                        if (!r.ok) {
                            result = r.error ?: "Couldn't switch"
                            return@launch
                        }
                        graph.haptics.tick()
                        val failed = r.moved.filter { !it.ok }
                        if (failed.isEmpty()) onDone()
                        else result = failed.joinToString("\n") { f ->
                            "${state.sessions[f.sessionId]?.displayName ?: "A session"}: ${f.error ?: "didn't move"}"
                        }
                    }
                },
            )
        }
        if (result != null) item { PillButton("Done", background = Cw.Surface2, onClick = onDone) }
    }
}

@Composable
private fun CheckBox(on: Boolean) {
    val shape = RoundedCornerShape(5.dp)
    Box(
        modifier = Modifier
            .size(18.dp)
            .clip(shape)
            .then(if (on) Modifier.background(Cw.Clay) else Modifier.border(BorderStroke(1.5.dp, Cw.TextFaint), shape)),
        contentAlignment = Alignment.Center,
    ) {
        if (on) Icon(CwIcons.Check, contentDescription = "Selected", tint = Cw.Black, modifier = Modifier.size(13.dp))
    }
}
