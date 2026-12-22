package dev.kartik.claudewatch.ui

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.navigation.NavHostController
import androidx.wear.compose.foundation.lazy.AutoCenteringParams
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.ScalingLazyListScope
import androidx.wear.compose.foundation.lazy.ScalingLazyListState
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.foundation.rotary.RotaryScrollableDefaults
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.navigation.SwipeDismissableNavHost
import androidx.wear.compose.navigation.composable
import androidx.wear.compose.navigation.rememberSwipeDismissableNavController
import dev.kartik.claudewatch.AppGraph
import dev.kartik.claudewatch.protocol.HostPort
import dev.kartik.claudewatch.ui.screens.AccountsScreen
import dev.kartik.claudewatch.ui.screens.ActivityFeedScreen
import dev.kartik.claudewatch.ui.screens.SwitchAccountScreen
import dev.kartik.claudewatch.ui.screens.DiscoveryScreen
import dev.kartik.claudewatch.ui.screens.EditRepliesScreen
import dev.kartik.claudewatch.ui.screens.NewSessionScreen
import dev.kartik.claudewatch.ui.screens.SummaryScreen
import dev.kartik.claudewatch.voice.VoiceViewModel
import dev.kartik.claudewatch.ui.screens.PairingScreen
import dev.kartik.claudewatch.ui.screens.QuickRepliesScreen
import dev.kartik.claudewatch.ui.screens.SessionDetailScreen
import dev.kartik.claudewatch.ui.screens.SessionListScreen
import dev.kartik.claudewatch.ui.screens.SettingsScreen
import dev.kartik.claudewatch.ui.screens.VoiceScreen
import dev.kartik.claudewatch.ui.theme.ClaudeWatchTheme

object Routes {
    const val DISCOVER = "discover"
    const val PAIR = "pair/{host}/{port}/{name}"
    const val SESSIONS = "sessions"
    const val SESSION = "session/{id}"
    const val FEED = "feed/{id}"
    const val REPLIES = "replies/{id}"
    const val VOICE = "voice/{id}"
    const val SETTINGS = "settings"
    const val EDIT_REPLIES = "settings/replies"
    const val NEW = "new"
    const val SUMMARY = "summary/{id}"
    const val ACCOUNTS = "accounts"
    const val SWITCH = "accounts/switch/{id}"

    fun pair(t: HostPort, name: String) = "pair/${Uri.encode(t.host)}/${t.port}/${Uri.encode(name)}"
    fun session(id: String) = "session/${Uri.encode(id)}"
    fun feed(id: String) = "feed/${Uri.encode(id)}"
    fun replies(id: String) = "replies/${Uri.encode(id)}"
    fun voice(id: String) = "voice/${Uri.encode(id)}"
    fun summary(id: String) = "summary/${Uri.encode(id)}"
    fun switchAccount(id: String) = "accounts/switch/${Uri.encode(id)}"
}

@Composable
fun ClaudeWatchApp(
    graph: AppGraph,
    openSessionId: String?,
    onOpenedSession: () -> Unit,
    openSwitchTo: String? = null,
    onOpenedSwitch: () -> Unit = {},
) {
    ClaudeWatchTheme {
        AppScaffold {
            val nav = rememberSwipeDismissableNavController()
            val start = remember { if (graph.credentials.value == null) Routes.DISCOVER else Routes.SESSIONS }
            val creds by graph.credentials.collectAsState()

            if (creds != null) AskForNotifications()

            LaunchedEffect(openSessionId, creds) {
                if (openSessionId != null && creds != null) {
                    nav.navigate(Routes.session(openSessionId)) { launchSingleTop = true }
                    onOpenedSession()
                }
            }

            LaunchedEffect(openSwitchTo, creds) {
                if (openSwitchTo != null && creds != null) {
                    // From a usage alert: "" opens the list, an id opens the switch for that account.
                    nav.navigate(Routes.ACCOUNTS) { launchSingleTop = true }
                    if (openSwitchTo.isNotEmpty()) nav.navigate(Routes.switchAccount(openSwitchTo))
                    onOpenedSwitch()
                }
            }

            SwipeDismissableNavHost(navController = nav, startDestination = start) {
                composable(Routes.DISCOVER) {
                    DiscoveryScreen(graph, onPick = { target, name -> nav.navigate(Routes.pair(target, name)) })
                }
                composable(Routes.PAIR) { entry ->
                    val a = entry.arguments
                    val host = a?.getString("host").orEmpty()
                    val port = a?.getString("port")?.toIntOrNull() ?: HostPort.DEFAULT_PORT
                    val name = a?.getString("name").orEmpty()
                    PairingScreen(graph, HostPort(host, port), name, onPaired = { nav.goHome() })
                }
                composable(Routes.SESSIONS) {
                    SessionListScreen(
                        graph,
                        onOpen = { nav.navigate(Routes.session(it)) },
                        onSettings = { nav.navigate(Routes.SETTINGS) },
                        onRepair = { nav.navigate(Routes.DISCOVER) },
                        onNew = { nav.navigate(Routes.NEW) },
                        onAccounts = { nav.navigate(Routes.ACCOUNTS) },
                    )
                }
                composable(Routes.ACCOUNTS) {
                    AccountsScreen(graph, onPick = { nav.navigate(Routes.switchAccount(it)) })
                }
                composable(Routes.SWITCH) { entry ->
                    SwitchAccountScreen(graph, entry.arguments?.getString("id").orEmpty(), onDone = { nav.popBackStack() })
                }
                composable(Routes.SESSION) { entry ->
                    val id = entry.arguments?.getString("id").orEmpty()
                    SessionDetailScreen(
                        graph, id,
                        onVoice = { nav.navigate(Routes.voice(id)) },
                        onReplies = { nav.navigate(Routes.replies(id)) },
                        onFeed = { nav.navigate(Routes.feed(id)) },
                        onSummary = { nav.navigate(Routes.summary(id)) },
                    )
                }
                composable(Routes.FEED) { entry -> ActivityFeedScreen(graph, entry.arguments?.getString("id").orEmpty()) }
                composable(Routes.REPLIES) { entry ->
                    val id = entry.arguments?.getString("id").orEmpty()
                    QuickRepliesScreen(graph, id, onSent = { nav.popBackStack() }, onVoice = { nav.navigate(Routes.voice(id)) { popUpTo(Routes.REPLIES) { inclusive = true } } })
                }
                composable(Routes.VOICE) { entry ->
                    VoiceScreen(graph, entry.arguments?.getString("id").orEmpty(), onDone = { nav.popBackStack() })
                }
                composable(Routes.SETTINGS) {
                    SettingsScreen(
                        graph,
                        onEditReplies = { nav.navigate(Routes.EDIT_REPLIES) },
                        onPairNew = { nav.navigate(Routes.DISCOVER) },
                        onUnpaired = {
                            nav.navigate(Routes.DISCOVER) { popUpTo(nav.graph.id) { inclusive = true } }
                        },
                    )
                }
                composable(Routes.EDIT_REPLIES) { EditRepliesScreen(graph) }
                composable(Routes.NEW) {
                    NewSessionScreen(
                        graph,
                        onSpeak = { path -> nav.navigate(Routes.voice(VoiceViewModel.NEW_SESSION_PREFIX + path)) { popUpTo(Routes.NEW) { inclusive = true } } },
                        onStarted = { nav.popBackStack() },
                    )
                }
                composable(Routes.SUMMARY) { entry -> SummaryScreen(graph, entry.arguments?.getString("id").orEmpty()) }
            }
        }
    }
}

private fun NavHostController.goHome() {
    val root = graph.id
    navigate(Routes.SESSIONS) { popUpTo(root) { inclusive = true } }
}

@Composable
private fun AskForNotifications() {
    if (Build.VERSION.SDK_INT < 33) return
    val ctx = LocalContext.current
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    LaunchedEffect(Unit) {
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

/**
 * Standard scrolling screen: ScreenScaffold (time text + scroll indicator) around a
 * ScalingLazyColumn that scrolls with the bezel / crown.
 *
 * Round-screen rules (from testing on a 480 px Galaxy Watch): the first item starts just below the
 * clock instead of being centred (centring left half the screen black), the last item can scroll up
 * to the middle, and the top and bottom edges fade so text never prints over the time.
 */
@Composable
fun CwList(
    modifier: Modifier = Modifier,
    state: ScalingLazyListState = rememberScalingLazyListState(initialCenterItemIndex = 0),
    autoCenterIndex: Int? = null,
    content: ScalingLazyListScope.() -> Unit,
) {
    ScreenScaffold(scrollState = state) {
        Box(Modifier.fillMaxSize()) {
            ScalingLazyColumn(
                modifier = modifier.fillMaxSize(),
                state = state,
                contentPadding = PaddingValues(start = 8.dp, end = 8.dp, top = 34.dp, bottom = 56.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                autoCentering = autoCenterIndex?.let { AutoCenteringParams(itemIndex = it) },
                // Bezel / crown: scroll the list with rotary input (with haptic detents).
                rotaryScrollableBehavior = RotaryScrollableDefaults.behavior(state),
                content = content,
            )
            EdgeFade()
        }
    }
}

/** Black-to-clear fades at the top (under the clock) and bottom of a round screen. */
@Composable
fun EdgeFade(top: Dp = 36.dp, bottom: Dp = 26.dp) {
    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier.fillMaxWidth().height(top).align(Alignment.TopCenter)
                .background(Brush.verticalGradient(listOf(Color.Black, Color.Black.copy(alpha = 0.85f), Color.Transparent))),
        )
        Box(
            Modifier.fillMaxWidth().height(bottom).align(Alignment.BottomCenter)
                .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black))),
        )
    }
}
