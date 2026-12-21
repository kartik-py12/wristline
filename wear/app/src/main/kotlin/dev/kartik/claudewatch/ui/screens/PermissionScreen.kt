package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.service.PermissionText
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CircleIconButton
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.EdgeRing
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Design screen 7: full-screen approve / deny with a countdown to the moment the request goes back
 * to the normal terminal prompt.
 */
@Composable
fun PermissionScreen(graph: AppGraph, requestId: String, sessionIdHint: String?, onFinish: () -> Unit) {
    val state by graph.core.state.collectAsState()
    val req = state.permissions[requestId]
    val resolved = state.resolved[requestId]
    val session = state.sessions[req?.sessionId ?: sessionIdHint ?: ""]
    val scope = rememberCoroutineScope()

    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { now = System.currentTimeMillis(); delay(500) } }

    var busy by remember { mutableStateOf(false) }
    var outcome by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var showDetail by remember { mutableStateOf(false) }

    val expired = req?.expiresAt?.let { now > it } ?: false
    val closedElsewhere = req == null && resolved != null && outcome == null

    LaunchedEffect(outcome, closedElsewhere, expired) {
        if (outcome != null || closedElsewhere || expired) { delay(1_300); onFinish() }
    }

    fun respond(allow: Boolean) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            val ack = graph.core.respondPermission(requestId, allow)
            busy = false
            if (ack.ok) {
                graph.haptics.tick()
                graph.notifier.cancelPermission(requestId)
                outcome = if (allow) "Allowed" else "Denied"
            } else {
                error = ack.error ?: "Your Mac didn't take it"
            }
        }
    }

    Box(Modifier.fillMaxSize()) {
        EdgeRing(Cw.NeedsYou)
        when {
            outcome != null -> Message(if (outcome == "Allowed") CwIcons.Check else CwIcons.Close, outcome!!, if (outcome == "Allowed") Cw.Good else Cw.Bad)
            closedElsewhere -> Message(
                CwIcons.Check,
                when (resolved!!.by) { "terminal" -> "Answered in the terminal"; "timeout" -> "Went back to the terminal"; else -> "Already answered" },
                Cw.TextDim,
            )
            expired -> Message(CwIcons.Shield, "Went back to the terminal", Cw.TextDim)
            req == null -> {
                // We know a request is pending (from the session) but its details never reached the watch,
                // e.g. it was sent while the watch was offline. Don't approve blind.
                CwList {
                    item { Icon(CwIcons.Shield, null, tint = Cw.NeedsYou, modifier = Modifier.size(24.dp)) }
                    item { Text("${session?.displayName ?: "A session"} is waiting for approval", color = Cw.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center) }
                    item { Text("The details didn't reach the watch. Answer it in your terminal, or deny it here.", color = Cw.TextMuted, fontSize = 12.sp, textAlign = TextAlign.Center) }
                    item { CircleIconButton(CwIcons.Close, "Deny", Cw.Surface2, Cw.Bad, size = 54.dp, iconSize = 22.dp, enabled = !busy) { respond(false) } }
                    error?.let { e -> item { Text(e, color = Cw.Bad, fontSize = 11.sp, textAlign = TextAlign.Center) } }
                }
            }
            showDetail -> CwList {
                // Full request (command with description, or the diff), scrollable; tap to go back.
                item { BodyText("${req.sessionName.ifBlank { session?.displayName ?: "Claude" }} wants to ${PermissionText.verb(req.tool)}", color = Cw.Text, size = 13.sp, weight = FontWeight.SemiBold, inset = 26.dp) }
                item {
                    Text(
                        req.detail.ifBlank { req.summary },
                        color = Cw.Text, fontSize = 11.sp, fontFamily = FontFamily.Monospace, lineHeight = 14.sp,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp).clip(RoundedCornerShape(8.dp))
                            .background(Cw.Surface).clickable { showDetail = false }.padding(horizontal = 9.dp, vertical = 7.dp),
                    )
                }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(20.dp), modifier = Modifier.padding(top = 6.dp)) {
                        CircleIconButton(CwIcons.Close, "Deny", Cw.Surface2, Cw.Bad, size = 48.dp, iconSize = 20.dp, enabled = !busy) { respond(false) }
                        CircleIconButton(CwIcons.Check, "Allow", Cw.Clay, Cw.Black, size = 48.dp, iconSize = 22.dp, enabled = !busy) { respond(true) }
                    }
                }
            }
            else -> Column(
                // Sized for a round screen: content stays inside the circle, buttons sit where it's still wide.
                Modifier.fillMaxSize().padding(start = 24.dp, end = 24.dp, top = 30.dp, bottom = 30.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
            ) {
                Text(
                    "${req.sessionName.ifBlank { session?.displayName ?: "Claude" }} wants to ${PermissionText.verb(req.tool)}",
                    color = Cw.Text, fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                Text(
                    Fmt.permissionBody(req.tool, req.summary.ifBlank { req.detail }),
                    color = Cw.Text, fontSize = 12.sp, fontFamily = FontFamily.Monospace, lineHeight = 15.sp,
                    maxLines = 3, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(Cw.Surface)
                        .clickable { showDetail = true }
                        .padding(horizontal = 8.dp, vertical = 5.dp),
                )
                val where = session?.cwd?.let(Fmt::shortPath)?.substringAfterLast('/')
                Text(
                    error ?: listOfNotNull(
                        req.tool.ifBlank { null },
                        where,
                        req.expiresAt?.let { Fmt.countdown(it - now) },
                    ).joinToString(" · "),
                    color = if (error != null) Cw.Bad else Cw.TextFaint, fontSize = 10.sp, textAlign = TextAlign.Center, maxLines = 2,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(20.dp), modifier = Modifier.padding(top = 2.dp)) {
                    CircleIconButton(CwIcons.Close, "Deny", Cw.Surface2, Cw.Bad, size = 48.dp, iconSize = 20.dp, enabled = !busy) { respond(false) }
                    CircleIconButton(CwIcons.Check, "Allow", Cw.Clay, Cw.Black, size = 48.dp, iconSize = 22.dp, enabled = !busy) { respond(true) }
                }
            }
        }
    }
}

@Composable
private fun Message(icon: androidx.compose.ui.graphics.vector.ImageVector, text: String, tint: androidx.compose.ui.graphics.Color) {
    Column(Modifier.fillMaxSize().padding(30.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Icon(icon, null, tint = tint, modifier = Modifier.size(30.dp))
        Text(text, color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 6.dp))
    }
}
