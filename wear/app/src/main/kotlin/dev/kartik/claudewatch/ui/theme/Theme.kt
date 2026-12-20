package dev.kartik.claudewatch.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.MaterialTheme

/** Colors from the approved design (Main.dc.html). Black backgrounds keep the AMOLED cheap. */
object Cw {
    val Clay = Color(0xFFD97757)
    val ClayLight = Color(0xFFE89A7E)
    val NeedsYou = Color(0xFFFFD166)
    val OnNeedsYou = Color(0xFF1A1400)
    val Done = Color(0xFF7AB8FF)
    val Text = Color(0xFFF2EDE8)
    val TextDim = Color(0xFFB8B0A8)
    val TextMuted = Color(0xFFA39B93)
    val TextFaint = Color(0xFF8F8780)
    val TextSoft = Color(0xFFD6CFC8)
    val Surface = Color(0xFF1C1A19)
    val Surface2 = Color(0xFF2A2826)
    val Outline = Color(0xFF3A3735)
    val Good = Color(0xFF8FD19E)
    val Bad = Color(0xFFF08A7E)
    val Black = Color(0xFF000000)
}

private val scheme = ColorScheme(
    primary = Cw.Clay,
    onPrimary = Cw.Black,
    primaryContainer = Cw.Surface2,
    onPrimaryContainer = Cw.Text,
    secondary = Cw.ClayLight,
    onSecondary = Cw.Black,
    background = Cw.Black,
    onBackground = Cw.Text,
    onSurface = Cw.Text,
    onSurfaceVariant = Cw.TextDim,
    surfaceContainerLow = Cw.Surface,
    surfaceContainer = Cw.Surface,
    surfaceContainerHigh = Cw.Surface2,
    outline = Cw.Outline,
    error = Cw.Bad,
    onError = Cw.Black,
)

@Composable
fun ClaudeWatchTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = scheme, content = content)
}
