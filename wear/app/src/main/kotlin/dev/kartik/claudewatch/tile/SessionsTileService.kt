package dev.kartik.claudewatch.tile

import androidx.concurrent.futures.CallbackToFutureAdapter
import androidx.wear.protolayout.ActionBuilders
import androidx.wear.protolayout.ColorBuilders.argb
import androidx.wear.protolayout.DimensionBuilders.dp
import androidx.wear.protolayout.DimensionBuilders.expand
import androidx.wear.protolayout.DimensionBuilders.sp
import androidx.wear.protolayout.LayoutElementBuilders
import androidx.wear.protolayout.ModifiersBuilders
import androidx.wear.protolayout.ResourceBuilders
import androidx.wear.protolayout.TimelineBuilders
import androidx.wear.tiles.RequestBuilders
import androidx.wear.tiles.TileBuilders
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import dev.kartik.claudewatch.MainActivity
import dev.kartik.claudewatch.data.TileSnapshot
import dev.kartik.claudewatch.data.TileSnapshotStore

/**
 * Tile (design screen 8): "Claude Code", three counts (working / needs you / idle), the top
 * needs-you line and an Open pill. Reads the snapshot the app writes; the app pushes an update
 * whenever the counts change.
 */
class SessionsTileService : TileService() {

    override fun onTileRequest(requestParams: RequestBuilders.TileRequest): ListenableFuture<TileBuilders.Tile> {
        val snap = TileSnapshotStore(this).read()
        val tile = TileBuilders.Tile.Builder()
            .setResourcesVersion(RESOURCES_VERSION)
            .setFreshnessIntervalMillis(15 * 60 * 1000L)
            .setTileTimeline(TimelineBuilders.Timeline.fromLayoutElement(layout(snap)))
            .build()
        return immediate(tile)
    }

    // Tile hosts still ask for resources separately; we use none (text and shapes only).
    @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
    override fun onTileResourcesRequest(requestParams: RequestBuilders.ResourcesRequest): ListenableFuture<ResourceBuilders.Resources> =
        immediate(ResourceBuilders.Resources.Builder().setVersion(RESOURCES_VERSION).build())

    private fun layout(s: TileSnapshot): LayoutElementBuilders.LayoutElement {
        val openApp = ModifiersBuilders.Clickable.Builder()
            .setId("open")
            .setOnClick(
                ActionBuilders.LaunchAction.Builder()
                    .setAndroidActivity(
                        ActionBuilders.AndroidActivity.Builder()
                            .setPackageName(packageName)
                            .setClassName(MainActivity::class.java.name)
                            .build(),
                    )
                    .build(),
            )
            .build()

        val column = LayoutElementBuilders.Column.Builder()
            .setHorizontalAlignment(LayoutElementBuilders.HORIZONTAL_ALIGN_CENTER)
            .addContent(text("Claude Code", 13f, ACCENT_LIGHT, bold = true))
            .addContent(spacer(8f))
            .addContent(
                LayoutElementBuilders.Row.Builder()
                    .setVerticalAlignment(LayoutElementBuilders.VERTICAL_ALIGN_CENTER)
                    .addContent(count(s.working, "working", CLAY))
                    .addContent(hSpacer(16f))
                    .addContent(count(s.needsYou, "needs you", NEEDS_YOU))
                    .addContent(hSpacer(16f))
                    .addContent(count(s.done, "idle", DONE))
                    .build(),
            )
            .addContent(spacer(8f))
            .addContent(
                LayoutElementBuilders.Text.Builder()
                    .setText(s.headline.ifBlank { "Open Claude Watch" })
                    .setMaxLines(2)
                    .setMultilineAlignment(LayoutElementBuilders.TEXT_ALIGN_CENTER)
                    .setFontStyle(font(12f, TEXT_DIM, bold = false))
                    .build(),
            )
            .addContent(spacer(8f))
            .addContent(
                LayoutElementBuilders.Box.Builder()
                    .setModifiers(
                        ModifiersBuilders.Modifiers.Builder()
                            .setClickable(openApp)
                            .setBackground(
                                ModifiersBuilders.Background.Builder()
                                    .setColor(argb(CLAY))
                                    .setCorner(ModifiersBuilders.Corner.Builder().setRadius(dp(18f)).build())
                                    .build(),
                            )
                            .setPadding(
                                ModifiersBuilders.Padding.Builder()
                                    .setStart(dp(22f)).setEnd(dp(22f)).setTop(dp(8f)).setBottom(dp(8f))
                                    .build(),
                            )
                            .build(),
                    )
                    .addContent(text("Open", 13f, BLACK, bold = true))
                    .build(),
            )
            .build()

        return LayoutElementBuilders.Box.Builder()
            .setWidth(expand())
            .setHeight(expand())
            .setHorizontalAlignment(LayoutElementBuilders.HORIZONTAL_ALIGN_CENTER)
            .setVerticalAlignment(LayoutElementBuilders.VERTICAL_ALIGN_CENTER)
            .setModifiers(ModifiersBuilders.Modifiers.Builder().setClickable(openApp).build())
            .addContent(column)
            .build()
    }

    private fun count(n: Int, label: String, color: Int) =
        LayoutElementBuilders.Column.Builder()
            .setHorizontalAlignment(LayoutElementBuilders.HORIZONTAL_ALIGN_CENTER)
            .addContent(text(n.toString(), 30f, color, bold = true))
            .addContent(text(label, 11f, TEXT_DIM, bold = false))
            .build()

    private fun text(t: String, size: Float, color: Int, bold: Boolean) =
        LayoutElementBuilders.Text.Builder().setText(t).setFontStyle(font(size, color, bold)).build()

    private fun font(size: Float, color: Int, bold: Boolean) =
        LayoutElementBuilders.FontStyle.Builder()
            .setSize(sp(size))
            .setColor(argb(color))
            .setWeight(if (bold) LayoutElementBuilders.FONT_WEIGHT_BOLD else LayoutElementBuilders.FONT_WEIGHT_NORMAL)
            .build()

    private fun spacer(h: Float) = LayoutElementBuilders.Spacer.Builder().setHeight(dp(h)).build()
    private fun hSpacer(w: Float) = LayoutElementBuilders.Spacer.Builder().setWidth(dp(w)).build()

    private fun <T> immediate(value: T): ListenableFuture<T> =
        CallbackToFutureAdapter.getFuture { completer -> completer.set(value); "immediate" }

    private companion object {
        const val RESOURCES_VERSION = "1"
        const val CLAY = 0xFFD97757.toInt()
        const val ACCENT_LIGHT = 0xFFE89A7E.toInt()
        const val NEEDS_YOU = 0xFFFFD166.toInt()
        const val DONE = 0xFF7AB8FF.toInt()
        const val TEXT_DIM = 0xFFB8B0A8.toInt()
        const val BLACK = 0xFF000000.toInt()
    }
}
