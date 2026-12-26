package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.pairing.PairPhase
import dev.kartik.claudewatch.pairing.PairingViewModel
import dev.kartik.claudewatch.protocol.FailReason
import dev.kartik.claudewatch.protocol.HostPort
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.Fmt
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.StatusDot
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.delay

/** Design screen 1: the code is shown big on the watch and typed in the Mac terminal. */
@Composable
fun PairingScreen(graph: AppGraph, target: HostPort, name: String, onPaired: () -> Unit) {
    val vm = viewModel(key = "pair-$target") { PairingViewModel(graph, target, name) }
    val ui by vm.ui.collectAsState()

    // The user needs a minute at the Mac; don't let the watch screen time out meanwhile.
    val view = LocalView.current
    DisposableEffect(Unit) {
        view.keepScreenOn = true
        onDispose { view.keepScreenOn = false }
    }

    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { now = System.currentTimeMillis(); delay(1_000) } }

    LaunchedEffect(ui.phase) {
        if (ui.phase == PairPhase.Paired) {
            graph.haptics.done()
            delay(1_200)
            onPaired()
        }
    }

    ScreenScaffold {
        Column(
            modifier = Modifier.fillMaxSize().padding(horizontal = 26.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            when (val p = ui.phase) {
                PairPhase.Connecting, PairPhase.WaitingForMac -> {
                    Icon(CwIcons.Laptop, contentDescription = null, tint = Cw.ClayLight, modifier = Modifier.size(26.dp))
                    Text(
                        "Type this code on\n${ui.macName.ifBlank { "your Mac" }}",
                        color = Cw.TextDim, fontSize = 13.sp, textAlign = TextAlign.Center, lineHeight = 17.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    Text(
                        ui.code.display,
                        // 9 monospace chars at 32 sp (~173 dp) wrapped onto two clipped lines on a 480 px round
                        // screen; 26 sp on one line fits with room to spare.
                        color = Cw.Text, fontSize = 26.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace,
                        maxLines = 1, softWrap = false, modifier = Modifier.padding(vertical = 6.dp),
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        StatusDot(Cw.Clay, pulsing = true)
                        Text(
                            if (p == PairPhase.Connecting) "Connecting to your Mac" else "Waiting for your Mac",
                            color = Cw.ClayLight, fontSize = 12.sp,
                        )
                    }
                    Text(
                        "Code expires in ${Fmt.countdown(ui.expiresAt - now)}",
                        color = Cw.TextFaint, fontSize = 11.sp, modifier = Modifier.padding(top = 6.dp),
                    )
                }

                PairPhase.Paired -> {
                    Icon(CwIcons.Check, contentDescription = null, tint = Cw.Good, modifier = Modifier.size(30.dp))
                    Text("Paired with ${ui.macName}", color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                }

                is PairPhase.Error -> {
                    val (title, body) = when (p.reason) {
                        FailReason.BAD_CODE -> "Code didn't match" to "The code typed on the Mac was different. Try again with a new code."
                        FailReason.NOT_PAIRING -> "Mac isn't pairing" to "Run claude-watch pair in your Mac's terminal, then try again."
                        FailReason.UNREACHABLE -> "Can't reach ${ui.macName.ifBlank { target.host }}" to
                            "Check the watch is on the same wifi (or Tailscale) and the bridge is running."
                        FailReason.NOT_ALLOWED -> "Address not allowed" to p.message
                        FailReason.SECURITY -> "Pairing stopped" to p.message
                        FailReason.CLOSED -> "Mac hung up" to p.message
                        else -> "Pairing failed" to p.message
                    }
                    Icon(CwIcons.Shield, contentDescription = null, tint = Cw.NeedsYou, modifier = Modifier.size(24.dp))
                    Text(title, color = Cw.Text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 4.dp))
                    Text(body, color = Cw.TextMuted, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.padding(vertical = 6.dp))
                    PillButton("Try again", modifier = Modifier.fillMaxWidth(0.7f), background = Cw.Clay, color = Cw.Black, bold = true, onClick = vm::start)
                }
            }
        }
    }
}
