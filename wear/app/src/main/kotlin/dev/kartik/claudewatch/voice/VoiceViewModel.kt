package dev.kartik.claudewatch.voice

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.Inbound
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

enum class VoicePhase { Idle, Starting, Listening, Finishing, Sending, Sent, Failed }

data class VoiceUi(
    val phase: VoicePhase = VoicePhase.Idle,
    /** Text Deepgram has finalized (white). */
    val finalText: String = "",
    /** Current best guess, still changing (grey). */
    val interim: String = "",
    /** Last 8 loudness levels, 0..1, for the bars. */
    val levels: List<Float> = List(8) { 0.15f },
    /** "Deepgram" or "Watch speech" */
    val engine: String = "Deepgram",
    /** Set when the bridge can't do speech-to-text (e.g. no Deepgram key): offer the watch's recognizer. */
    val bridgeSttError: String? = null,
    val error: String? = null,
) {
    val text: String get() = listOf(finalText, interim).filter { it.isNotBlank() }.joinToString(" ").trim()
}

/**
 * Streams mic audio to the bridge as stt.audio, shows stt.result interim/final text live, then
 * sends the transcript as prompt.send. The Deepgram key never leaves the Mac.
 */
class VoiceViewModel(private val graph: AppGraph, private val sessionId: String) : ViewModel() {
    private val _ui = MutableStateFlow(VoiceUi())
    val ui: StateFlow<VoiceUi> = _ui.asStateFlow()

    private val streamer = AudioStreamer()
    private var streamId: String? = null
    private var ended = CompletableDeferred<Unit>()

    init {
        viewModelScope.launch {
            graph.client.incoming.collect { msg ->
                when (msg) {
                    is Inbound.SttResult -> if (msg.streamId == streamId) _ui.update {
                        if (msg.isFinal) it.copy(finalText = msg.text.trim(), interim = "") // bridge sends the running transcript; the final one is the whole text
                        else it.copy(interim = msg.text)
                    }
                    is Inbound.SttEnd -> if (msg.streamId == streamId) ended.complete(Unit)
                    else -> Unit
                }
            }
        }
    }

    /** Call once RECORD_AUDIO is granted. */
    fun startListening() {
        if (_ui.value.phase == VoicePhase.Starting || _ui.value.phase == VoicePhase.Listening) return
        val id = UUID.randomUUID().toString()
        streamId = id
        ended = CompletableDeferred()
        _ui.value = VoiceUi(phase = VoicePhase.Starting)
        viewModelScope.launch {
            val ack = graph.core.sttStart(id, language = null)
            if (!ack.ok) {
                streamId = null
                _ui.update { it.copy(phase = VoicePhase.Idle, bridgeSttError = ack.error ?: "Speech-to-text isn't set up on your Mac") }
                return@launch
            }
            val ok = streamer.start(viewModelScope) { pcm, level ->
                graph.core.sttAudio(id, pcm)
                _ui.update { it.copy(levels = (it.levels.drop(1) + level.coerceAtLeast(0.1f))) }
            }
            if (!ok) {
                graph.core.sttStop(id)
                _ui.update { it.copy(phase = VoicePhase.Failed, error = "Couldn't open the microphone") }
                return@launch
            }
            graph.haptics.tick()
            _ui.update { it.copy(phase = VoicePhase.Listening) }
        }
    }

    /** Text from the watch's own recognizer (fallback when the Mac has no Deepgram key). */
    fun useWatchText(text: String) {
        _ui.update { it.copy(phase = VoicePhase.Idle, finalText = text, interim = "", engine = "Watch speech") }
    }

    fun send() {
        viewModelScope.launch {
            val id = streamId
            if (id != null && _ui.value.phase == VoicePhase.Listening) {
                _ui.update { it.copy(phase = VoicePhase.Finishing) }
                streamer.stop()
                graph.core.sttStop(id)
                withTimeoutOrNull(FINAL_WAIT_MS) { ended.await() }
                streamId = null
            }
            val text = _ui.value.text
            if (text.isBlank()) {
                _ui.update { it.copy(phase = VoicePhase.Failed, error = "Didn't catch anything") }
                return@launch
            }
            _ui.update { it.copy(phase = VoicePhase.Sending) }
            // "new:<folder>" means: start a new background session there with this as its first prompt.
            val ack = if (sessionId.startsWith(NEW_SESSION_PREFIX)) graph.core.createSession(sessionId.removePrefix(NEW_SESSION_PREFIX), text)
            else graph.core.sendPrompt(sessionId, text)
            _ui.update {
                if (ack.ok) it.copy(phase = VoicePhase.Sent)
                else it.copy(phase = VoicePhase.Failed, error = ack.error ?: "Not sent")
            }
        }
    }

    fun cancel() = stopStream()

    override fun onCleared() = stopStream()

    private fun stopStream() {
        streamer.stop()
        streamId?.let { graph.core.sttStop(it) }
        streamId = null
    }

    companion object {
        private const val FINAL_WAIT_MS = 2_500L
        const val NEW_SESSION_PREFIX = "new:"
    }
}
