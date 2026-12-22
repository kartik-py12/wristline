package dev.kartik.claudewatch.ui

import android.provider.Settings
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.protocol.SessionStatus
import dev.kartik.claudewatch.ui.theme.Cw

/** Status dot: yellow needs you, orange (pulsing) working, blue done. */
@Composable
fun StatusDot(color: Color, pulsing: Boolean, size: Dp = 8.dp) {
    val alpha = if (pulsing && animationsOn()) {
        val t = rememberInfiniteTransition(label = "pulse")
        val a by t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(1000), RepeatMode.Reverse), label = "pulseAlpha")
        a
    } else 1f
    Box(Modifier.size(size).alpha(alpha).clip(CircleShape).background(color))
}

@Composable
fun animationsOn(): Boolean {
    val ctx = LocalContext.current
    return remember {
        Settings.Global.getFloat(ctx.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) != 0f
    }
}

fun statusColor(s: SessionStatus): Color = when {
    s.needsYou -> Cw.NeedsYou
    s == SessionStatus.WORKING -> Cw.Clay
    else -> Cw.Done
}

@Composable
fun SessionDot(session: Session) = StatusDot(statusColor(session.state), pulsing = session.state == SessionStatus.WORKING)

/** Round icon button from the design (44-54 dp circles). */
@Composable
fun CircleIconButton(
    icon: ImageVector,
    contentDescription: String,
    background: Color,
    tint: Color,
    size: Dp = 44.dp,
    iconSize: Dp = 20.dp,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(size)
            .alpha(if (enabled) 1f else 0.35f) // before background, so the whole button dims
            .clip(CircleShape)
            .background(background)
            .clickable(enabled = enabled, role = Role.Button, onClickLabel = contentDescription, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = contentDescription, tint = tint, modifier = Modifier.size(iconSize))
    }
}

/** Pill-shaped button (quick replies, "Type…", "Open"). */
@Composable
fun PillButton(
    label: String,
    modifier: Modifier = Modifier,
    background: Color = Cw.Surface,
    color: Color = Cw.Text,
    border: BorderStroke? = null,
    bold: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier = modifier
            .alpha(if (enabled) 1f else 0.45f)
            .clip(shape)
            .then(if (border != null) Modifier.border(border, shape) else Modifier)
            .background(background)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = color,
            fontSize = 14.sp,
            fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Row card used in lists: dot + title + subtitle, rounded 22 dp like the design. */
@Composable
fun RowCard(
    title: String,
    subtitle: String?,
    modifier: Modifier = Modifier,
    subtitleColor: Color = Cw.TextDim,
    border: Color? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(22.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .then(if (border != null) Modifier.border(1.dp, border, shape) else Modifier)
            .background(Cw.Surface)
            .clickable(role = Role.Button, onClick = onClick)
            // Generous side padding: cards near the top/bottom of a round screen lose their corners.
            .padding(start = 18.dp, end = 14.dp, top = 9.dp, bottom = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(title, color = Cw.Text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = subtitleColor, fontSize = 12.sp, lineHeight = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        trailing?.invoke()
    }
}

/** To-do progress ring hugging the round screen edge (design screen 3). */
@Composable
fun ProgressRing(progress: Float, color: Color, modifier: Modifier = Modifier, stroke: Dp = 6.dp, inset: Dp = 3.dp) {
    Canvas(modifier.fillMaxSize()) {
        val w = stroke.toPx()
        val pad = inset.toPx() + w / 2
        val arcSize = Size(size.width - 2 * pad, size.height - 2 * pad)
        val topLeft = Offset(pad, pad)
        drawArc(Cw.Surface2, 0f, 360f, useCenter = false, topLeft = topLeft, size = arcSize, style = Stroke(w))
        if (progress > 0f) {
            drawArc(
                color, -90f, 360f * progress.coerceIn(0f, 1f), useCenter = false, topLeft = topLeft, size = arcSize,
                style = Stroke(w, cap = StrokeCap.Round),
            )
        }
    }
}

/** Thin coloured ring around the whole screen (permission screen uses yellow). */
@Composable
fun EdgeRing(color: Color, width: Dp = 3.dp) {
    Canvas(Modifier.fillMaxSize()) {
        val w = width.toPx()
        drawCircle(color, radius = size.minDimension / 2 - w / 2, style = Stroke(w))
    }
}

@Composable
fun SmallLabel(text: String, color: Color = Cw.TextDim, size: TextUnit = 12.sp, modifier: Modifier = Modifier) {
    Text(text, color = color, fontSize = size, textAlign = TextAlign.Center, modifier = modifier)
}

/** A filled dot drawn in Compose (the "●" glyph is missing from Samsung's watch font). */
@Composable
fun Dot(color: Color, size: Dp = 7.dp, modifier: Modifier = Modifier) {
    Box(modifier.size(size).clip(CircleShape).background(color))
}

/** Text item inset for a round screen: keeps lines off the rim. */
@Composable
fun BodyText(
    text: String,
    color: Color = Cw.TextDim,
    size: TextUnit = 12.sp,
    lineHeight: TextUnit = 16.sp,
    maxLines: Int = Int.MAX_VALUE,
    weight: FontWeight = FontWeight.Normal,
    align: TextAlign = TextAlign.Center,
    inset: Dp = 22.dp,
    modifier: Modifier = Modifier,
) {
    Text(
        text, color = color, fontSize = size, lineHeight = lineHeight, fontWeight = weight, textAlign = align,
        maxLines = maxLines, overflow = TextOverflow.Ellipsis,
        modifier = modifier.fillMaxWidth().padding(horizontal = inset),
    )
}

@Composable
fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { content() }
}
