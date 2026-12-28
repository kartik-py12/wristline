package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.BuildConfigInfo
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.service.ConnectionService
import dev.kartik.claudewatch.ui.CircleIconButton
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.StatusDot
import dev.kartik.claudewatch.ui.rememberTextInput
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(graph: AppGraph, onEditReplies: () -> Unit, onPairNew: () -> Unit, onUnpaired: () -> Unit) {
    val creds by graph.credentials.collectAsState()
    val conn by graph.client.state.collectAsState()
    val settings by graph.settings.collectAsState()
    val scope = rememberCoroutineScope()
    var armUnpair by remember { mutableStateOf(false) }

    CwList {
        item { Text("Settings", color = Cw.Text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
        item {
            RowCard(
                title = creds?.bridgeName ?: "No Mac paired",
                subtitle = creds?.let { c ->
                    val state = when {
                        (conn as? ConnState.Connected)?.viaRelay == true -> "connected via relay"
                        conn is ConnState.Connected -> "connected"
                        else -> "offline"
                    }
                    "${c.target} · $state" + if (c.relayUrl != null) " · away: relay" else " · away: off"
                },
                leading = { Icon(CwIcons.Laptop, null, tint = Cw.ClayLight, modifier = Modifier.size(20.dp)) },
                trailing = { StatusDot(if (conn is ConnState.Connected) Cw.Good else Cw.TextFaint, pulsing = false) },
                onClick = { graph.connectIfPaired(); graph.client.nudge() },
            )
        }
        item {
            RowCard(
                title = "Saved replies",
                subtitle = if (settings.quickReplies.isEmpty()) "Claude suggests replies · add your own" else "${settings.quickReplies.size} saved · edit",
                onClick = onEditReplies,
            )
        }
        item {
            ToggleRow("Haptics", "Buzz for approvals, replies and done", settings.haptics) {
                scope.launch { graph.settingsRepo.setHaptics(it) }
            }
        }
        item {
            ToggleRow("Stay connected", "Keeps buzzing when the app is closed. Uses more battery.", settings.stayConnected) { on ->
                scope.launch { graph.settingsRepo.setStayConnected(on) }
                if (on && creds != null) ConnectionService.start(graph.context) else if (!on) ConnectionService.stop(graph.context)
            }
        }
        item { PillButton("Pair a different Mac", modifier = Modifier.fillMaxWidth(0.85f), onClick = onPairNew) }
        if (creds != null) {
            item {
                PillButton(
                    if (armUnpair) "Tap again to unpair" else "Unpair this watch",
                    modifier = Modifier.fillMaxWidth(0.85f),
                    background = if (armUnpair) Cw.Bad else Cw.Black,
                    color = if (armUnpair) Cw.Black else Cw.Bad,
                    border = BorderStroke(1.dp, Cw.Outline),
                    onClick = {
                        if (!armUnpair) armUnpair = true
                        else { graph.unpair(); onUnpaired() }
                    },
                )
            }
            item {
                Text(
                    "Unpairing also makes the Mac forget this watch: now if it's connected, otherwise the next time the watch can reach it.",
                    color = Cw.TextFaint, fontSize = 10.sp, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = 8.dp),
                )
            }
        }
        item { Text("Wristline ${BuildConfigInfo.versionName(graph.context)}", color = Cw.TextFaint, fontSize = 10.sp) }
    }
}

@Composable
private fun ToggleRow(title: String, subtitle: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    RowCard(
        title = title,
        subtitle = subtitle,
        trailing = { Switch(checked) },
        onClick = { onChange(!checked) },
    )
}

/** Small drawn switch (keeps the look of the design without depending on a component's API). */
@Composable
private fun Switch(checked: Boolean) {
    Box(
        modifier = Modifier.width(34.dp).height(20.dp).clip(RoundedCornerShape(10.dp)).background(if (checked) Cw.Clay else Cw.Surface2),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Box(Modifier.padding(3.dp).size(14.dp).clip(CircleShape).background(if (checked) Cw.Black else Cw.TextDim))
    }
}

/** Design screen 6's list, editable: tap to rewrite, x to delete, add new ones. */
@Composable
fun EditRepliesScreen(graph: AppGraph) {
    val settings by graph.settings.collectAsState()
    val scope = rememberCoroutineScope()
    var editing by remember { mutableStateOf<Int?>(null) }
    val replies = settings.quickReplies

    fun save(list: List<String>) = scope.launch { graph.settingsRepo.setQuickReplies(list) }

    val edit = rememberTextInput("Edit reply") { text ->
        val i = editing
        if (i != null && i in replies.indices) save(replies.toMutableList().also { it[i] = text })
        editing = null
    }
    val add = rememberTextInput("New quick reply") { text -> save(replies + text) }

    CwList {
        item { Text("Quick replies", color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold) }
        replies.forEachIndexed { i, r ->
            item(key = "$i-$r") {
                RowCard(
                    title = r,
                    subtitle = null,
                    trailing = {
                        CircleIconButton(CwIcons.Close, "Delete $r", Cw.Surface2, Cw.Bad, size = 30.dp, iconSize = 14.dp) {
                            save(replies.filterIndexed { j, _ -> j != i })
                        }
                    },
                    onClick = { editing = i; edit() },
                )
            }
        }
        item {
            PillButton("Add reply", modifier = Modifier.fillMaxWidth(0.7f), background = Cw.Clay, color = Cw.Black, bold = true, onClick = add)
        }
        item {
            PillButton("Reset to defaults", modifier = Modifier.fillMaxWidth(0.7f), color = Cw.TextDim) {
                save(dev.kartik.claudewatch.data.SettingsRepository.DEFAULT_REPLIES)
            }
        }
    }
}
