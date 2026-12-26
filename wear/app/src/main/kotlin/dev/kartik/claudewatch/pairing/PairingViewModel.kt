package dev.kartik.claudewatch.pairing

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.ConnState
import dev.kartik.claudewatch.protocol.FailReason
import dev.kartik.claudewatch.protocol.HostPort
import dev.kartik.claudewatch.protocol.PairingCode
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers

sealed interface PairPhase {
    data object Connecting : PairPhase
    data object WaitingForMac : PairPhase
    data object Paired : PairPhase
    data class Error(val reason: FailReason, val message: String) : PairPhase
}

data class PairUi(
    val code: PairingCode,
    val expiresAt: Long,
    val macName: String,
    val phase: PairPhase,
)

/**
 * Drives one pairing attempt: fresh 8-digit code from SecureRandom, pair-mode connect, then the
 * client switches itself to auth mode once the Mac issues credentials. A new code is generated
 * when the 5-minute window runs out.
 */
class PairingViewModel(
    private val graph: AppGraph,
    private val target: HostPort,
    macName: String,
) : ViewModel() {
    private val _ui = MutableStateFlow(PairUi(PairingCode.generate(), 0, macName, PairPhase.Connecting))
    val ui: StateFlow<PairUi> = _ui.asStateFlow()
    private var expiryJob: Job? = null
    private var watchJob: Job? = null

    init { start() }

    fun start() {
        val code = PairingCode.generate()
        val expiresAt = System.currentTimeMillis() + CODE_LIFETIME_MS
        _ui.update { it.copy(code = code, expiresAt = expiresAt, phase = PairPhase.Connecting) }

        val baseline = graph.client.state.value
        graph.client.pair(target, code) { creds ->
            withContext(Dispatchers.Main) { graph.onPaired(creds) }
            _ui.update { it.copy(macName = creds.bridgeName, phase = PairPhase.Paired) }
        }

        watchJob?.cancel()
        watchJob = viewModelScope.launch {
            graph.client.state.collect { s ->
                if (s === baseline) return@collect // state left over from before this attempt
                when (s) {
                    is ConnState.AwaitingMac -> _ui.update { it.copy(macName = s.macName, phase = PairPhase.WaitingForMac) }
                    is ConnState.Failed -> if (_ui.value.phase != PairPhase.Paired) _ui.update { it.copy(phase = PairPhase.Error(s.reason, s.message)) }
                    else -> Unit
                }
            }
        }

        expiryJob?.cancel()
        expiryJob = viewModelScope.launch {
            delay(CODE_LIFETIME_MS)
            val p = _ui.value.phase
            if (p == PairPhase.Connecting || p == PairPhase.WaitingForMac) start()
        }
    }

    override fun onCleared() {
        if (_ui.value.phase != PairPhase.Paired) {
            // Abandoned: drop the pairing socket and go back to the previous pairing, if any.
            graph.client.disconnect()
            graph.connectIfPaired()
        }
    }

    companion object {
        const val CODE_LIFETIME_MS = 5 * 60 * 1000L
    }
}
