package dev.kartik.claudewatch.ui.screens

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.ui.CircleIconButton
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.voice.VoicePhase
import dev.kartik.claudewatch.voice.VoiceViewModel
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay

/**
 * Design screen 5: listening starts on open, words appear live (grey = still being guessed),
 * Send lands the text in that session's terminal. Falls back to the watch's own recognizer when
 * the Mac has no Deepgram key.
 */
@Composable
fun VoiceScreen(graph: AppGraph, sessionId: String, onDone: () -> Unit) {
    val vm = viewModel(key = "voice-$sessionId") { VoiceViewModel(graph, sessionId) }
    val ui by vm.ui.collectAsState()
    val state by graph.core.state.collectAsState()
    val name = if (sessionId.startsWith(VoiceViewModel.NEW_SESSION_PREFIX)) "a new session in ${sessionId.substringAfterLast('/')}"
    else state.sessions[sessionId]?.displayName ?: "session"
    val context = LocalContext.current
    var micDenied by remember { mutableStateOf(false) }

    val view = LocalView.current
    DisposableEffect(Unit) {
        view.keepScreenOn = true
        onDispose { view.keepScreenOn = false }
    }

    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) vm.startListening() else micDenied = true
    }
    val watchSpeech = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let(vm::useWatchText)
        }
    }
    fun launchWatchSpeech() {
        val i = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, "Talk to $name")
        try { watchSpeech.launch(i) } catch (e: ActivityNotFoundException) { micDenied = true }
    }

    LaunchedEffect(Unit) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) vm.startListening()
        else micPermission.launch(Manifest.permission.RECORD_AUDIO)
    }
    LaunchedEffect(ui.phase) {
        if (ui.phase == VoicePhase.Sent) { graph.haptics.tick(); delay(600); onDone() }
    }

    ScreenScaffold {
        Column(
            // Round screen: start below the clock, end well above the bottom edge.
            Modifier.fillMaxSize().padding(start = 26.dp, end = 26.dp, top = 34.dp, bottom = 26.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterVertically),
        ) {
            Text("Talk to $name", color = Cw.TextDim, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)

            Bars(ui.levels, active = ui.phase == VoicePhase.Listening)

            val transcript = buildAnnotatedString {
                append(ui.finalText)
                if (ui.interim.isNotBlank()) {
                    if (ui.finalText.isNotBlank()) append(" ")
                    withStyle(SpanStyle(color = Cw.TextFaint)) { append(ui.interim) }
                }
            }
            when {
                ui.bridgeSttError != null && ui.text.isBlank() -> {
                    Text("Mac voice isn't available", color = Cw.Text, fontSize = 13.sp, textAlign = TextAlign.Center)
                    Text(ui.bridgeSttError!!.substringBefore(". ").take(70), color = Cw.TextFaint, fontSize = 10.sp, lineHeight = 13.sp, textAlign = TextAlign.Center, maxLines = 2)
                    PillButton("Use watch speech", modifier = Modifier.padding(top = 2.dp), background = Cw.Clay, color = Cw.Black, bold = true, onClick = ::launchWatchSpeech)
                }
                micDenied && ui.text.isBlank() -> {
                    Text("Microphone is off for Claude Watch", color = Cw.Text, fontSize = 13.sp, textAlign = TextAlign.Center)
                    PillButton("Use watch speech", modifier = Modifier.padding(top = 6.dp), onClick = ::launchWatchSpeech)
                }
                else -> Text(
                    if (transcript.isEmpty()) buildAnnotatedString { withStyle(SpanStyle(color = Cw.TextFaint)) { append("Listening…") } } else transcript,
                    color = Cw.Text, fontSize = 14.sp, lineHeight = 18.sp, textAlign = TextAlign.Center,
                    maxLines = 4, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 190.dp),
                )
            }

            Row(horizontalArrangement = Arrangement.spacedBy(18.dp), modifier = Modifier.padding(top = 4.dp)) {
                CircleIconButton(CwIcons.Close, "Cancel", Cw.Surface2, Cw.Text, size = 44.dp) { vm.cancel(); onDone() }
                CircleIconButton(
                    CwIcons.Send, "Send prompt", Cw.Clay, Cw.Black, size = 44.dp, iconSize = 20.dp,
                    enabled = ui.text.isNotBlank() && ui.phase !in setOf(VoicePhase.Sending, VoicePhase.Finishing, VoicePhase.Sent),
                    onClick = vm::send,
                )
            }

            Text(
                footer(ui.phase, ui.engine, ui.error),
                color = if (ui.phase == VoicePhase.Failed) Cw.Bad else Cw.TextFaint,
                fontSize = 10.sp, textAlign = TextAlign.Center, maxLines = 1,
            )
        }
    }
}

private fun footer(phase: VoicePhase, engine: String, error: String?): String = when (phase) {
    VoicePhase.Idle -> if (engine == "Deepgram") "" else "$engine · ready"
    VoicePhase.Starting -> "$engine · starting"
    VoicePhase.Listening -> "$engine · listening"
    VoicePhase.Finishing -> "$engine · finishing"
    VoicePhase.Sending -> "Sending…"
    VoicePhase.Sent -> "Sent"
    VoicePhase.Failed -> error ?: "Something went wrong"
}

@Composable
private fun Bars(levels: List<Float>, active: Boolean) {
    Row(
        modifier = Modifier.height(30.dp).padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        levels.forEach { level ->
            val h by animateDpAsState((5 + 22 * (if (active) level else 0.15f)).dp, label = "bar")
            Box(Modifier.width(4.dp).height(h).clip(RoundedCornerShape(2.dp)).background(if (active) Cw.Clay else Cw.Surface2))
        }
    }
}
