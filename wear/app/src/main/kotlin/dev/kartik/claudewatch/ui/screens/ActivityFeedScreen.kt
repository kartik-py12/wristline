package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.itemsIndexed
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.Event
import dev.kartik.claudewatch.protocol.Todo
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.theme.Cw

/** Design screen 4: every prompt, read, edit and command, then the to-do list. Tap a line to expand. */
@Composable
fun ActivityFeedScreen(graph: AppGraph, sessionId: String) {
    DisposableEffect(sessionId) {
        val release = graph.watchSession(sessionId)
        onDispose { release() }
    }
    val state by graph.core.state.collectAsState()
    val session = state.sessions[sessionId]
    val events = state.events[sessionId].orEmpty()
    val listState = rememberScalingLazyListState()
    var expanded by remember { mutableStateOf(setOf<Int>()) }
    var scrolledOnce by rememberSaveable { mutableStateOf(false) }

    // Open at the newest activity once the snapshot has arrived.
    LaunchedEffect(events.isNotEmpty()) {
        if (events.isNotEmpty() && !scrolledOnce) {
            listState.scrollToItem(events.size) // header is item 0, so the last event is at events.size
            scrolledOnce = true
        }
    }

    CwList(state = listState, autoCenterIndex = null) {
        item {
            Text("${session?.displayName ?: "Session"} · Activity", color = Cw.TextDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (events.isEmpty()) {
            item { Text("No activity yet", color = Cw.TextFaint, fontSize = 12.sp) }
        }
        itemsIndexed(events) { i, e ->
            val open = i in expanded
            EventRow(e, open) { expanded = if (open) expanded - i else expanded + i }
        }
        val todos = session?.todos.orEmpty()
        if (todos.isNotEmpty()) {
            item {
                Column(Modifier.fillMaxWidth().padding(top = 8.dp, start = 12.dp, end = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    todos.forEach { TodoRow(it) }
                }
            }
        }
    }
}

@Composable
private fun EventRow(e: Event, expanded: Boolean, onToggle: () -> Unit) {
    val (label, labelColor, bold) = labelFor(e)
    val textColor = when (e.kind) {
        "user_prompt", "assistant_text" -> Cw.Text
        "error" -> Cw.Bad
        else -> Cw.TextSoft
    }
    Row(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onToggle).padding(horizontal = 6.dp, vertical = 3.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(label, color = labelColor, fontSize = 12.sp, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal, modifier = Modifier.width(38.dp), maxLines = 1)
        val suffix = when {
            e.kind == "tool_result" && e.ok == true -> " ✓"
            e.kind == "tool_result" && e.ok == false -> " ✗"
            else -> ""
        }
        Text(
            e.text + suffix,
            color = if (e.kind == "tool_result" && e.ok == false) Cw.Bad else textColor,
            fontSize = 12.sp, lineHeight = 16.sp,
            maxLines = if (expanded) Int.MAX_VALUE else 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

private fun labelFor(e: Event): Triple<String, Color, Boolean> = when (e.kind) {
    "user_prompt" -> Triple("You", Cw.Done, true)
    "assistant_text" -> Triple("AI", Cw.ClayLight, true)
    "tool_use" -> Triple(e.tool ?: "Tool", Cw.TextFaint, false)
    "tool_result" -> Triple(e.tool ?: "Result", if (e.ok == false) Cw.Bad else Cw.TextFaint, false)
    "permission" -> Triple("Ask", Cw.NeedsYou, true)
    "todos" -> Triple("Todo", Cw.TextFaint, false)
    "status" -> Triple("•", Cw.TextFaint, false)
    "notification" -> Triple("Note", Cw.NeedsYou, false)
    "stop" -> Triple("Done", Cw.Done, true)
    "error" -> Triple("Error", Cw.Bad, true)
    else -> Triple(e.kind.take(5), Cw.TextFaint, false)
}

@Composable
private fun TodoRow(t: Todo) {
    val (mark, markColor, textColor) = when {
        t.isCompleted -> Triple("✓", Cw.Good, Cw.TextMuted)
        t.isInProgress -> Triple("●", Cw.Clay, Cw.Text)
        else -> Triple("○", Cw.TextFaint, Cw.TextMuted)
    }
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(mark, color = markColor, fontSize = 11.sp)
        Text(t.content, color = textColor, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}
