package dev.kartik.claudewatch.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.foundation.BorderStroke
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.net.FoundMac
import dev.kartik.claudewatch.net.NetworkBinder
import dev.kartik.claudewatch.protocol.HostPolicy
import dev.kartik.claudewatch.protocol.HostPort
import dev.kartik.claudewatch.ui.CwIcons
import dev.kartik.claudewatch.ui.CwList
import dev.kartik.claudewatch.ui.PillButton
import dev.kartik.claudewatch.ui.RowCard
import dev.kartik.claudewatch.ui.StatusDot
import dev.kartik.claudewatch.ui.rememberTextInput
import dev.kartik.claudewatch.ui.theme.Cw
import kotlinx.coroutines.launch

/** Find Macs running the bridge on this wifi (mDNS), or type host:port (e.g. a Tailscale IP). */
@Composable
fun DiscoveryScreen(graph: AppGraph, onPick: (HostPort, String) -> Unit) {
    // Bring wifi up while this screen is open (Wear often sits on Bluetooth or LTE).
    DisposableEffect(Unit) {
        graph.network.acquireWifi(NetworkBinder.HOLDER_DISCOVERY)
        onDispose { graph.network.releaseWifi(NetworkBinder.HOLDER_DISCOVERY) }
    }
    val wifi by graph.network.wifi.collectAsState()
    // Restart browsing when wifi (re)appears so services on the new network are found.
    val macs by produceState(initialValue = emptyList<FoundMac>(), wifi) {
        graph.nsd.discover().collect { value = it }
    }
    val settings by graph.settings.collectAsState()
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }

    val typeAddress = rememberTextInput("Mac address, e.g. 100.101.1.2") { input ->
        val hp = HostPort.parse(input)
        when {
            hp == null -> error = "Couldn't read \"$input\". Use host or host:port."
            else -> {
                val reason = HostPolicy.ipLiteral(hp.host)?.let { if (HostPolicy.isAllowedAddress(it)) null else HostPolicy.NOT_LOCAL }
                if (reason != null) error = reason
                else {
                    error = null
                    scope.launch { graph.settingsRepo.setLastManualHost(hp.toString()) }
                    onPick(hp, hp.host)
                }
            }
        }
    }

    CwList {
        item {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Icon(CwIcons.Laptop, contentDescription = null, tint = Cw.ClayLight, modifier = Modifier.size(26.dp))
                Text("Pick your Mac", color = Cw.Text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    "Run claude-watch pair on the Mac first",
                    color = Cw.TextDim, fontSize = 12.sp, textAlign = TextAlign.Center,
                )
            }
        }
        if (macs.isEmpty()) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(vertical = 6.dp)) {
                    StatusDot(Cw.Clay, pulsing = true)
                    Text(if (wifi == null) "Turning on wifi…" else "Looking on this wifi…", color = Cw.ClayLight, fontSize = 12.sp)
                }
            }
        }
        items(macs, key = { it.serviceName }) { mac ->
            RowCard(
                title = mac.name,
                subtitle = "${mac.host}:${mac.port}",
                leading = { StatusDot(Cw.Clay, pulsing = false) },
                onClick = { onPick(HostPort(mac.host, mac.port), mac.name) },
            )
        }
        if (settings.lastManualHost.isNotBlank()) {
            item {
                RowCard(
                    title = "Last used",
                    subtitle = settings.lastManualHost,
                    onClick = { HostPort.parse(settings.lastManualHost)?.let { onPick(it, it.host) } },
                )
            }
        }
        item {
            PillButton(
                "Type address…",
                modifier = Modifier.fillMaxWidth(0.8f),
                background = Cw.Black,
                color = Cw.ClayLight,
                border = BorderStroke(1.dp, Cw.Outline),
                bold = true,
                onClick = typeAddress,
            )
        }
        error?.let { msg -> item { Text(msg, color = Cw.Bad, fontSize = 12.sp, textAlign = TextAlign.Center) } }
    }
}
