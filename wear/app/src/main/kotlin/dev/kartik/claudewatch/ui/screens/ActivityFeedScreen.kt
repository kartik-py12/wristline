package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.Event
import dev.kartik.claudewatch.protocol.Todo
import dev.kartik.claudewatch.ui.BodyText
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.Dot
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.launch

/**
 * Design screen 4, "what happened": Claude's summary and a tally at the top, then every prompt,
 * read, edit and command, oldest first. Scroll to the top (or tap "Load earlier") to page back
 * through the whole session; it opens at the newest line and follows new ones.
 */
@Composable
fun ActivityFeedScreen(graph: AppGraph, sessionId: String) {
    DisposableEffect(sessionId) {
        val release = graph.watchSession(sessionId)
        onDispose { release() }
    }
    val state by graph.core.state.collectAsState()
    val session = state.sessions[sessionId]
    val events = state.events[sessionId].orEmpty()
    val insight = state.insights[sessionId]
    val more = state.historyMore[sessionId] ?: true
    val listState = rememberScalingLazyListState(initialCenterItemIndex = 0)
    val scope = rememberCoroutineScope()
    var expanded by remember { mutableStateOf(setOf<String>()) }
    var loading by remember { mutableStateOf(false) }
    var openedAtEnd by remember { mutableStateOf(false) }

    // Header rows before the events: title, summary, load-earlier.
    val headerCount = 3
    val lastIndex = headerCount + events.size - 1

    fun loadOlder() {
        if (loading || !more) return
        loading = true
        scope.launch {
            val anchor = events.firstOrNull()
            val got = graph.core.loadOlder(sessionId)
            loading = false
            // Keep the line the user was looking at in place after older lines are prepended.
            if (got && anchor != null) {
                val idx = graph.core.state.value.events[sessionId].orEmpty().indexOf(anchor)
                if (idx >= 0) listState.scrollToItem(headerCount + idx)
            }
        }
    }

    // Open at the newest line once the snapshot is in, then follow new lines while at the bottom.
    val atBottom by remember { derivedStateOf { (listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) >= lastIndex - 1 } }
    LaunchedEffect(events.size) {
        if (events.isEmpty()) return@LaunchedEffect
        if (!openedAtEnd) {
            listState.scrollToItem(lastIndex)
            openedAtEnd = true
        } else if (atBottom) {
            listState.animateScrollToItem(lastIndex)
        }
    }
    // Scrolled to the top: fetch the previous page.
    val atTop by remember { derivedStateOf { openedAtEnd && (listState.layoutInfo.visibleItemsInfo.firstOrNull()?.index ?: 99) <= 1 } }
    LaunchedEffect(atTop) { if (atTop) loadOlder() }

    CwList(state = listState) {
        item {
            BodyText("${session?.displayName ?: "Session"} · what happened", color = Cw.TextDim, size = 12.sp, maxLines = 1, inset = 28.dp)
        }
        item { Summary(events, insight?.summary.orEmpty()) }
        item {
            when {
                loading -> BodyText("Loading earlier…", color = Cw.TextFaint, size = 11.sp)
                more -> PillButton("Load earlier", background = Cw.Surface2, color = Cw.TextDim, onClick = ::loadOlder)
                else -> BodyText("Start of session", color = Cw.TextFaint, size = 10.sp)
            }
        }
        items(events, key = { "${it.ts}:${it.kind}:${it.text.hashCode()}" }) { e ->
            val k = "${e.ts}:${e.kind}:${e.text.hashCode()}"
            EventRow(e, k in expanded) { expanded = if (k in expanded) expanded - k else expanded + k }
        }
        val todos = session?.todos.orEmpty()
        if (todos.isNotEmpty()) {
            item {
                Column(Modifier.fillMaxWidth().padding(top = 8.dp, start = 26.dp, end = 22.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text("To-dos", color = Cw.TextDim, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                    todos.forEach { TodoRow(it) }
                }
            }
        }
    }
}

/** Claude's summary plus a tally of what the loaded events contain. */
@Composable
private fun Summary(events: List<Event>, summary: String) {
    val prompts = events.count { it.kind == "user_prompt" }
    val commands = events.filter { it.kind == "tool_result" && it.tool == "Bash" }
    val failed = commands.count { it.ok == false }
    val edits = events.count { it.kind == "tool_result" && it.tool in setOf("Edit", "MultiEdit", "Write", "NotebookEdit") }
    val tally = listOfNotNull(
        prompts.takeIf { it > 0 }?.let { "$it prompt${if (it == 1) "" else "s"}" },
        commands.size.takeIf { it > 0 }?.let { "$it command${if (it == 1) "" else "s"}${if (failed > 0) ", $failed failed" else ""}" },
        edits.takeIf { it > 0 }?.let { "$it edit${if (it == 1) "" else "s"}" },
    ).joinToString(" · ")
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp)
            .clip(RoundedCornerShape(14.dp)).background(Cw.Surface)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (summary.isNotBlank()) {
            Text(summary, color = Cw.TextSoft, fontSize = 12.sp, lineHeight = 15.sp, textAlign = TextAlign.Center)
        }
        if (tally.isNotBlank()) {
            Text(tally, color = if (failed > 0) Cw.Bad else Cw.TextFaint, fontSize = 10.sp, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 2.dp))
        }
        if (summary.isBlank() && tally.isBlank()) Text("Nothing yet", color = Cw.TextFaint, fontSize = 11.sp)
    }
}

@Composable
private fun EventRow(e: Event, expanded: Boolean, onToggle: () -> Unit) {
    val failed = e.ok == false
    val (label, labelColor) = labelFor(e)
    val textColor: Color = when {
        failed -> Cw.Bad
        e.kind == "user_prompt" || e.kind == "assistant_text" -> Cw.Text
        e.kind == "tool_result" -> Cw.TextMuted
        e.kind == "error" -> Cw.Bad
        else -> Cw.TextSoft
    }
    val indent = if (e.kind == "tool_result") 34.dp else 22.dp
    val bubble = e.kind == "user_prompt"
    Column(
        Modifier.fillMaxWidth()
            .padding(start = indent, end = 20.dp, top = 2.dp, bottom = 2.dp)
            .then(if (bubble) Modifier.clip(RoundedCornerShape(12.dp)).background(Cw.Surface) else Modifier)
            .clickable(onClick = onToggle)
            .padding(horizontal = if (bubble) 10.dp else 0.dp, vertical = if (bubble) 6.dp else 1.dp),
    ) {
        Text(label, color = labelColor, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        Text(
            e.text,
            color = textColor,
            fontSize = if (e.kind == "tool_result") 11.sp else 12.sp,
            lineHeight = if (e.kind == "tool_result") 14.sp else 16.sp,
            maxLines = if (expanded) Int.MAX_VALUE else if (e.kind == "tool_result") 1 else 3,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun labelFor(e: Event): Pair<String, Color> = when (e.kind) {
    "user_prompt" -> "You" to Cw.Done
    "assistant_text" -> "Claude" to Cw.ClayLight
    "tool_use" -> (e.tool ?: "Tool") to Cw.TextFaint
    "tool_result" -> if (e.ok == false) "✗ ${e.tool ?: "Result"} failed" to Cw.Bad else "✓ ${e.tool ?: "Result"}" to Cw.Good
    "permission" -> "Approval" to Cw.NeedsYou
    "todos" -> "To-dos" to Cw.TextFaint
    "status" -> "Status" to Cw.TextFaint
    "notification" -> "Note" to Cw.NeedsYou
    "stop" -> "Turn done" to Cw.Done
    "error" -> "Error" to Cw.Bad
    else -> e.kind to Cw.TextFaint
}

@Composable
private fun TodoRow(t: Todo) {
    val (dot, textColor) = when {
        t.isCompleted -> Cw.Good to Cw.TextMuted
        t.isInProgress -> Cw.Clay to Cw.Text
        else -> Cw.TextFaint to Cw.TextMuted
    }
    Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
        Dot(dot, size = 7.dp)
        Text(t.content, color = textColor, fontSize = 11.sp, lineHeight = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}
