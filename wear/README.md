# Claude Watch — Wear OS app

Standalone Wear OS app for the Galaxy Watch7 (Wear OS 5, API 34) that follows and steers your
Claude Code sessions through the Mac bridge (`../bridge/`). It speaks the protocol in
[`../PROTOCOL.md`](../PROTOCOL.md) exactly; the UI follows the approved design (8 round screens).

## What's in here

```
wear/
├── settings.gradle.kts, build.gradle.kts, gradle.properties
├── gradle/libs.versions.toml          version catalog (all versions in one place)
├── gradle/wrapper/                    Gradle 8.14.3 wrapper (gradlew / gradlew.bat)
├── protocol/                          PURE Kotlin/JVM module, no Android
│   ├── src/main/kotlin/dev/kartik/claudewatch/protocol/
│   │   ├── Crypto.kt          SHA-256, HMAC, HKDF (RFC 5869, hand-written), P-256 raw<->ECPublicKey, ECDH
│   │   ├── Handshake.kt       hello / confirm, transcript T, key schedule (k_w2b, k_b2w, c_w, c_b)
│   │   ├── SecureChannel.kt   AES-256-GCM frames, 4-byte direction prefix + 8-byte counter, strict last+1
│   │   ├── Messages.kt        Session / Event / Todo models, inbound parser, outbound builders
│   │   ├── WatchClient.kt     OkHttp WebSocket engine: pair + auth modes, ping 20 s, 60 s silence, backoff
│   │   ├── WatchCore.kt       feeds messages into SessionStore, re-syncs after reconnect, typed requests
│   │   ├── SessionStore.kt    state reducer, needs-you-first sort, counts, haptic signals
│   │   ├── HostPolicy.kt      which hosts the plaintext ws:// may go to + host:port parsing
│   │   └── PairingCode.kt     8-digit SecureRandom code, "4821 7730" formatting
│   ├── src/test/kotlin/...    50 JVM tests incl. a fake bridge over a real WebSocket
│   └── testvectors/           gen-vectors.mjs (Node/OpenSSL) + vectors.json — shareable with the bridge
└── app/                               Android app (Compose for Wear OS, Material 3)
    └── src/main/
        ├── AndroidManifest.xml
        ├── res/xml/network_security_config.xml, data_extraction_rules.xml
        └── kotlin/dev/kartik/claudewatch/
            ├── ClaudeWatchApp.kt, AppGraph.kt     singletons, lifecycle, haptics/notifications/tile glue
            ├── MainActivity.kt, PermissionActivity.kt
            ├── data/       SecureStore (Keystore AES-GCM), SettingsRepository (DataStore), TileSnapshotStore
            ├── net/        NsdDiscovery (mDNS _claudewatch._tcp), NetworkBinder (pins wifi for LAN hosts)
            ├── service/    ConnectionService (foreground, connectedDevice), Notifier, Haptics, PermissionActionReceiver
            ├── pairing/    PairingViewModel
            ├── voice/      AudioStreamer (16 kHz PCM16, 100 ms chunks), VoiceViewModel
            ├── tile/       SessionsTileService (protolayout)
            ├── complication/ NeedsYouComplicationService (SHORT_TEXT count)
            └── ui/         theme, icons (from the design SVGs), components, nav, screens/
```

Screens (all match `Main.dc.html`): pick Mac / type address → pairing code → session list → session
detail (to-do ring) → activity feed / quick replies / voice; permission approve/deny pops over
everything; settings; edit quick replies. Lists are `ScalingLazyColumn`s that scroll with the
rotating bezel (`rotaryScrollableBehavior = RotaryScrollableDefaults.behavior(state)` in `ui/App.kt`).

## Build and run (Mac)

1. Install Android Studio (current stable). It brings its own JDK and the Android SDK.
2. **File → Open…** and pick this `wear/` folder. Let Gradle sync (it downloads Gradle 8.14.3, AGP and
   the AndroidX libraries the first time). If it asks to install SDK Platform 36, accept.
3. Put the watch in developer mode: on the watch **Settings → About watch → Software information**, tap
   **Software version** 5 times. Then **Settings → Developer options**: turn on **ADB debugging** and
   **Wireless debugging**. Watch and Mac on the same wifi.
4. In Wireless debugging tap **Pair new device**; on the Mac:
   ```sh
   adb pair <watch-ip>:<pair-port>      # type the 6-digit code the watch shows
   adb connect <watch-ip>:<port>        # the port on the main Wireless debugging screen
   ```
   (Or use Android Studio's **Device Manager → Pair devices using Wi-Fi**.)
5. Pick the watch in the device dropdown and press **Run**, or from a terminal:
   ```sh
   cd wear
   chmod +x gradlew            # the shared folder this came from drops the executable bit
   ./gradlew :app:assembleDebug
   adb install -r app/build/outputs/apk/debug/app-debug.apk
   ```
   `./gradlew :app:assembleRelease` gives a minified APK, signed with the debug key so it installs
   (replace the signing config before distributing it anywhere).
6. JVM tests (no device, no Android SDK needed for the module itself): `./gradlew :protocol:test`.

First run: start the bridge on the Mac and run `claude-watch pair`, open Claude Watch on the watch,
pick the Mac (or **Type address…** for a Tailscale IP / MagicDNS name), and type the 8-digit code the
watch shows into the Mac terminal. Add the tile by swiping left from the watch face and long-pressing;
the complication is under the watch face's edit screen ("Claude needs you").

## Versions

| | chosen | latest seen (Dec 2026) |
|---|---|---|
| Gradle | 8.14.3 | 9.6 |
| Android Gradle Plugin | 8.13.2 | 9.4 (needs Gradle 9.6) |
| Kotlin + Compose compiler plugin | 2.3.21 | 2.5.0 |
| compileSdk / targetSdk / minSdk | 36 / 35 / 30 | |
| Wear Compose (material3, foundation, navigation) | 1.5.0 | 1.7.2 (1.8 alphas need compileSdk 37) |
| tiles / protolayout / complications | 1.5.0 / 1.3.0 / 1.2.1 | |
| OkHttp / kotlinx.serialization / coroutines | 5.5.1 / 1.11.0 / 1.10.2 | |

Why not the newest: the brief asked for Gradle 8.x, and AGP 9.x requires Gradle 9. AGP 8.13 is the last
AGP for Gradle 8 and caps compileSdk at 36, and the Dec 2026 AndroidX releases (Compose 1.13, core
1.20, Wear Compose 1.8) move to compileSdk 37. So the AndroidX libraries are pinned to the 2025
releases that are known to build on compileSdk 36, and Kotlin to 2.3.21 (the newest whose metadata
AGP 8.13.2's R8 supports; kotlinx.serialization 1.12+ needs Kotlin 2.4). This app was written
against those exact APIs and could not be compiled here, so moving everything forward is a separate
step: in Android Studio run **Tools → AGP Upgrade Assistant** (AGP 9 + Gradle 9, built-in Kotlin:
drop the `kotlin-android` plugin), then bump the catalog and fix any deprecations.

## Security notes

- **Cleartext.** The socket is plain `ws://`; confidentiality and integrity come from the app-layer
  encryption in PROTOCOL.md. Android's network security config can only match host names, not IP
  ranges, so `network_security_config.xml` allows cleartext at the base and `HostPolicy` refuses any
  host outside loopback, private LAN (10/8, 172.16/12, 192.168/16), link-local, Tailscale
  (100.64.0.0/10, fd7a:115c:a1e0::/48) and `.local` / `.ts.net` names before a socket is opened. The
  app makes no other HTTP requests.
- **Keys.** Ephemeral P-256 keys and nonces are new for every connection. Incoming public keys are
  checked to be on the curve. Confirm MACs are compared in constant time. Frames with a wrong
  direction prefix or a counter other than last+1 close the connection.
- **At rest.** deviceId / deviceSecret / bridgeId / host are AES-256-GCM encrypted with a key that
  lives in the Android Keystore; backups and device transfer are disabled.
- **Auth mode** also checks the bridge's `bridgeId` against the paired one before answering.

## How it behaves

- **Connection.** `WatchClient` holds one WebSocket. After a drop in auth mode it reconnects with
  exponential backoff (1 s up to 30 s, jittered); coming to the foreground or wifi returning skips
  the wait. After each (re)connect it re-reads `sessions.list` and re-subscribes open sessions.
- **Background.** With **Stay connected** on (default), a `connectedDevice` foreground service keeps
  the link so permission requests still buzz. Turn it off to save battery; the app then connects only
  while open.
- **Wifi vs LTE.** Wear OS usually routes traffic over the phone's Bluetooth or LTE, which can't reach
  a Mac on your LAN. For LAN addresses the app requests the wifi network (this wakes the radio) and
  binds its sockets to it. Tailscale addresses use the default network, so LTE works **only if the
  watch itself is on your tailnet**.
- **Permission requests** arrive as a high-priority notification with a full-screen intent (shows
  over the watch face), Allow/Deny actions, and a distinct vibration. In the app, the approve screen
  opens directly. It counts down to `expiresAt`, after which the bridge falls back to the terminal.
- **Voice.** Mic audio (16 kHz mono PCM16, 100 ms chunks) goes to the bridge as `stt.audio`; the
  Deepgram key stays on the Mac. Grey text is interim, white is final. If `stt.start` is refused
  (e.g. no Deepgram key), the screen offers the watch's own speech recognizer instead.
- **Haptics.** Different patterns for approval needed, waiting for your reply, and session done
  (toggle in Settings).

## What was verified, and what wasn't

Verified in a plain JVM build (Maven Central only, no Android SDK):

- `:protocol` compiles; **50 unit tests pass**, repeatedly:
  - HKDF against RFC 5869 test cases 1 and 3.
  - The full key schedule, confirm MACs and encrypted frames against vectors produced
    independently by Node.js/OpenSSL (`protocol/testvectors/`), for both pair and auth mode.
  - P-256 point encoding round trips, off-curve / compressed / out-of-range keys rejected.
  - Frame replay, skipped counter, tamper, reflected direction, short frame all rejected.
  - Message parsing (including unknown fields, nulls, odd `expiresAt` formats) and outbound shapes.
  - End to end against a fake bridge over a real WebSocket: pair → `paired` → auth reconnect →
    sessions/subscribe/prompt/stt; wrong code, not pairing, unknown device, wrong bridge,
    unreachable, public host refused, ping keepalive, silent bridge dropped and retried,
    reconnect after drop, bad counter.

**Not verified** (no Android SDK or Google Maven allowed in the build container):

- The `:app` module has **never been compiled**. It was reviewed by reading it back, but expect
  a few compile fixes on first sync (most likely spots: Wear Compose Material 3 parameter names
  such as `ScreenScaffold`, `ColorScheme`, and `ScalingLazyColumn(rotaryScrollableBehavior = …)`;
  the tile's protolayout builders).
- Nothing has run on a watch or emulator: discovery, wifi pinning, foreground service, full-screen
  permission UI, notification actions, microphone streaming, tile, complication, haptics, layout on
  the round 432/480 px screens.
- Not tested against the real bridge. The bridge can check itself against `protocol/testvectors/vectors.json`.
