# Claude Watch: install guide

Get **Claude Watch** running: the Wear OS app on a Samsung Galaxy Watch7 LTE, plus the `claude-watch` bridge on your Mac.

```
 Galaxy Watch7  ── Wi-Fi, port 47821, encrypted ──►  Mac: claude-watch bridge  ◄── hooks (127.0.0.1:47822) ──  Claude Code sessions
                                                         │
                                                         └── wss ──► Deepgram (voice to text; API key stays on the Mac)
```

> **Status of this guide (2026-12-20):** `bridge/` and `wear/` were still being written when this guide went in, so it uses the command names from `PROTOCOL.md`. If `bridge/README.md` or `wear/README.md` disagree with this file, the READMEs win.

---

## 0. What you need

| Item | Notes |
|---|---|
| Mac (Apple silicon or Intel) | macOS 13 or later (Claude Code's minimum). |
| Homebrew | <https://brew.sh> |
| Node.js 20 or later | `brew install node`, then check `node -v`. |
| Claude Code | `curl -fsSL https://claude.ai/install.sh \| bash` (native, auto-updates) or `brew install --cask claude-code`. Check with `claude --version`. |
| tmux (optional, recommended) | `brew install tmux`. You need it to type prompts into a running session from the watch. |
| Android Studio **or** just adb | Android Studio builds the APK and includes adb. If someone hands you a prebuilt APK, `brew install --cask android-platform-tools` is enough. |
| Deepgram account + API key (optional, for voice) | Sign up at <https://deepgram.com>. New pay-as-you-go accounts get free starting credit with no card needed (stated as $200 on the pricing page when this was written). Check <https://deepgram.com/pricing> before you count on it. |
| Galaxy Watch7 LTE | Any recent One UI Watch build. The Watch7 got One UI 8 Watch (Wear OS 6) in late 2025. |
| One Wi-Fi network | Watch and Mac on the **same** network. Guest networks and office networks often block device-to-device traffic. |

---

## 1. Get the watch app (APK)

### Easiest: download a prebuilt APK

Download `claude-watch-<version>.apk` from the [GitHub Releases page](https://github.com/kartik-py12/claude-watch/releases/latest). For a build of the latest `main` that isn't released yet, open the newest successful [build workflow run](https://github.com/kartik-py12/claude-watch/actions/workflows/build.yml) and download its `claude-watch-debug-apk` artifact (a zip with the APK inside; you need to be signed in to GitHub). With a prebuilt APK you only need adb (`brew install --cask android-platform-tools`); skip to section 2 and use the downloaded file's path in the `adb install` command.

To build it yourself instead, use option A or B.

### Option A: Android Studio (easiest the first time)

1. Install Android Studio: `brew install --cask android-studio`, or download it from <https://developer.android.com/studio>.
2. Open Android Studio, choose **Open**, and pick the `watch-app/wear` folder.
3. Wait for **Gradle sync** to finish. **The first sync downloads the Android SDK, build tools and Gradle, and can take 10 to 20 minutes.** Accept any SDK licence prompts it shows.
4. Choose **Build > Build App Bundle(s) / APK(s) > Build APK(s)**. Studio may label this **Generate APKs** in newer versions.
5. The APK lands here:
   ```
   wear/app/build/outputs/apk/debug/app-debug.apk
   ```

### Option B: command line

Android Studio must have run once first, so that the SDK exists at `~/Library/Android/sdk`.

```bash
cd watch-app/wear
chmod +x gradlew   # the shared folder drops the executable bit
# Use the JDK that ships inside Android Studio:
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew :app:assembleDebug
ls app/build/outputs/apk/debug/app-debug.apk
```

Put adb on your PATH if you installed only Android Studio:

```bash
echo 'export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"' >> ~/.zshrc && source ~/.zshrc
adb version     # needs 30.0.0 or newer for wireless pairing
```

---

## 2. Put the APK on the watch (one-time sideload)

Wear OS 3 and later dropped Bluetooth debugging, and the Watch7 has no USB data port, so you install over **Wi-Fi**.

### 2.1 Turn on developer mode (Galaxy Watch7)

1. On the watch: **Settings > Connections > Wi-Fi**. Join the **same network as the Mac**.
2. **Settings > About watch > Software information**. Tap **Software version** about **5 times** until it says developer mode is on.
3. Go back to **Settings**. **Developer options** is now near the bottom. Open it.
4. Turn on:
   - **ADB debugging**
   - **Turn off automatic Wi-Fi** (stops the watch dropping Wi-Fi while it is connected to your phone over Bluetooth)
   - **Wireless debugging**. When asked, tap **Allow**, or **Always allow on this network** for your home network.

### 2.2 Pair the Mac with the watch (once per Mac)

1. On the watch: **Developer options > Wireless debugging > Pair new device**.
2. The watch shows a **Wi-Fi pairing code** (6 digits) and an **IP address:port**. This is the **pairing** port.
3. On the Mac:
   ```bash
   adb pair 192.168.1.42:37123        # use the IP:port from the "Pair new device" screen
   # Enter pairing code: 123456       # the 6 digits on the watch
   # → Successfully paired to 192.168.1.42:37123
   ```

### 2.3 Connect and install

1. Back out to the main **Wireless debugging** screen on the watch. It shows **another** IP address:port. This is the **connection** port, which is not the same as the pairing port.
2. On the Mac:
   ```bash
   adb connect 192.168.1.42:41567     # connection port, not the pairing port
   adb devices                         # should list 192.168.1.42:41567  device
   adb -s 192.168.1.42:41567 install -r wear/app/build/outputs/apk/debug/app-debug.apk
   # → Success
   ```
   You can leave out `-s ...` when only one device is listed. `-r` replaces an existing install and keeps its data, so use the same command for updates.
3. **Claude Watch** now appears in the watch's app list.

**GUI alternative:** in Android Studio, open the run-configuration (device) menu, or **Device Manager**, and choose **Pair Devices Using Wi-Fi**. Pick **Pair using pairing code**, because the watch cannot scan the QR code. Type the 6 digits from the watch's **Pair new device** screen. After that, the green **Run** button builds and installs in one step.

### 2.4 Things to know

- **Pairing happens once. Connecting happens often.** Whenever wireless debugging restarts, the watch changes networks or the watch leaves Wi-Fi, the connection port changes and adb disconnects. Run `adb connect <ip>:<new port>` again. You don't need to pair again.
- **If it won't connect:** `adb kill-server && adb start-server`, toggle **Wireless debugging** off and on, and check that both devices are on the same Wi-Fi network. If your router isolates clients, try a phone hotspot that both devices join.
- **When you're done installing, turn off ADB debugging and Wireless debugging.** They use battery and leave a debug port open. Turn them back on only to install updates.
- To remove the Mac's adb access later, go to **Wireless debugging > Paired devices**, tap your Mac and choose **Forget**.

---

## 3. Set up the bridge on the Mac

### 3.1 Install the CLI

These match `bridge/README.md`. `npm install` also builds the CLI and pulls the optional Claude Agent SDK (use `npm install --omit=optional` and `claude-watch start --no-sdk` to skip it):

```bash
cd watch-app/bridge
npm install
npm link              # puts `claude-watch` on your PATH
claude-watch status   # sanity check
```

### 3.2 Install the Claude Code hooks

```bash
claude-watch install-hooks
```

- This backs up `~/.claude/settings.json`, shows a diff and asks **y/N**.
- Each hook runs `claude-watch hook <Event>`. It exits immediately when the bridge isn't running, so Claude Code never slows down or breaks.
- Running sessions usually pick up the change automatically. Restart a session if the hooks don't show up (see section 7).
- To undo: `claude-watch uninstall-hooks`.

### 3.3 Store the Deepgram key in the Keychain (optional, for voice)

Create a key in the Deepgram console (**API Keys > Create a New API Key**). A key with member or "usage" scope is enough. Then:

```bash
security add-generic-password -a "$USER" -s claude-watch-deepgram -w
# password data for new item:   ← paste the key (nothing is echoed), Enter
# retype password data for new item:   ← paste again, Enter
```

Because `-w` is the last argument, `security` **prompts** for the key, so the key never lands in your shell history.

- To replace the key later, run the same command with `-U` added. Or delete it with `security delete-generic-password -s claude-watch-deepgram` and add it again.
- To check that it exists without printing it: `security find-generic-password -s claude-watch-deepgram`.
- If macOS later asks whether `node` or `security` may use this item, choose **Always Allow**.
- Alternative: `DEEPGRAM_API_KEY` in the bridge's environment. The Keychain is safer.

### 3.4 Start the bridge

```bash
claude-watch start
```

It listens on `0.0.0.0:47821` for the watch, on `127.0.0.1:47822` for hooks, and advertises itself on the network as `_claudewatch._tcp`.

**macOS prompts you may see:**

- **Firewall** ("Do you want the application "node" to accept incoming network connections?"). Click **Allow**. You only see this if the macOS firewall is on. Check or change it in **System Settings > Network > Firewall > Options**.
- **Local Network** access. Programs started from Terminal are allowed automatically. A login item (3.5) is **not** exempt. See the note there.

### 3.5 Optional: start the bridge automatically at login (launchd)

Find your paths first:

```bash
which node            # e.g. /opt/homebrew/bin/node
which claude-watch    # e.g. /opt/homebrew/bin/claude-watch
```

Create `~/Library/LaunchAgents/local.claude-watch.plist`, replacing `YOU` and the paths:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>             <string>local.claude-watch</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/claude-watch</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <!-- launchd starts with a bare PATH; the bridge needs tmux and claude -->
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/Users/YOU/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>         <true/>
  <key>KeepAlive</key>         <true/>
  <key>ThrottleInterval</key>  <integer>10</integer>
  <key>StandardOutPath</key>   <string>/Users/YOU/Library/Logs/claude-watch.log</string>
  <key>StandardErrorPath</key> <string>/Users/YOU/Library/Logs/claude-watch.log</string>
</dict>
</plist>
```

Load, restart and unload it:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.claude-watch.plist   # load + start
launchctl kickstart -k gui/$(id -u)/local.claude-watch                             # restart
launchctl bootout  gui/$(id -u)/local.claude-watch                                 # stop + unload
tail -f ~/Library/Logs/claude-watch.log
```

If `claude-watch` is a Node script with `#!/usr/bin/env node`, the PATH above lets it find node. Otherwise put the full node path first in `ProgramArguments`, followed by the script.

> **Local Network note (macOS 15+):** Apple exempts Terminal-launched tools and launchd *daemons* from Local Network privacy, but **not** launchd *agents* like this one. If the watch stops finding the Mac once the bridge runs as a login item, open **System Settings > Privacy & Security > Local Network** and turn on `node`, if it's listed. Typing the Mac's IP into the watch (section 6) always works as a fallback, because accepting incoming connections doesn't need this permission.

> **Sleep:** a sleeping MacBook can't answer the watch. While you rely on the watch, keep the Mac awake on power (**System Settings > Battery > Options**) or run `caffeinate -dis` in a spare terminal.

---

## 4. Pair the watch with the Mac (once per watch)

1. Make sure `claude-watch start` (or the login item) is running.
2. On the watch, open **Claude Watch**. It lists Macs it finds on the network. Tap yours. If none appears, use **manual address** and enter `<Mac IP>:47821` (see section 6).
3. The watch shows an **8-digit code**, for example `4821 7730`.
4. On the Mac:
   ```bash
   claude-watch pair
   # Open Claude Watch on your watch, pick this Mac, then type the code it shows:
   48217730
   ```
   The pairing window stays open for 5 minutes. Three wrong codes close it. Each code works once.
5. The watch says it is paired and shows your sessions. From then on it reconnects by itself.

Manage paired watches:

```bash
claude-watch devices          # list paired watches and their IDs
claude-watch unpair <id>      # revoke one (lost or replaced watch)
```

---

## 5. Daily use

| You want to... | Do this |
|---|---|
| Watch progress **and** type prompts or interrupt from the watch | Start sessions with **`claude-watch run`** instead of `claude`. It accepts the same arguments, e.g. `claude-watch run --resume`, and runs Claude inside tmux so the watch can type into it. Detach with `Ctrl-b d`, reattach with `tmux attach`. |
| Just watch and approve | Plain `claude` works. With the hooks installed, the session shows up on the watch with live status and todos, and permission prompts buzz the watch. |
| Send a prompt to a plain `claude` session | Works only when the session is **idle or ended**. The bridge then resumes it headless (Agent SDK) and routes any permission prompts to the watch. Don't keep typing in the original terminal at the same time, or the two will interleave in one session. |
| Approve or deny a tool | Tap **Allow** or **Deny** on the watch. If you don't answer within the timeout (120 s by default) or no watch is connected, the normal terminal prompt takes over. |
| Talk instead of typing | Tap the mic. Audio goes encrypted to the Mac, which streams it to Deepgram and sends the text back to the watch to review before sending. |
| Stop Claude mid-task | **Interrupt** on the watch sends Esc. tmux sessions only. |

`claude-watch status` shows whether the bridge is up, whether the hooks are installed, which watches are connected and whether a Deepgram key was found.

---

## 6. Away from home over LTE (optional, read before trying)

**Do not forward port 47821 on your router.** That would put the bridge on the public internet.

The normal plan for this is a private overlay network such as **Tailscale**. The watch app already accepts any `host:port`, so a Tailscale IP (`100.x.y.z:47821`) or MagicDNS name (`your-mac.tailnet-name.ts.net:47821`) would work with no change to the bridge. Install Tailscale on the Mac from <https://tailscale.com/download> and sign in.

**The catch: there is no Tailscale app for Wear OS as of December 2026.** Tailscale's supported-platform list covers Android phones, tablets and TV, not watches. Wear OS support is an open feature request (tailscale/tailscale issue #3972). People who sideloaded the phone app onto Galaxy and Pixel watches report that it crashes on launch, which points to Wear OS lacking the VPN service the app needs.

Realistic options today:

1. **Use it at home or office Wi-Fi only.** This is what the app is built for today.
2. **Join the watch to a Wi-Fi network that can reach the Mac**, for example the office Wi-Fi if the Mac is there.
3. **Future work (needs code changes, not just setup):**
   - Embed a userspace Tailscale client in the watch app, so it joins your tailnet with no VPN service.
   - Or add a relay both sides dial out to, such as a small server on your tailnet or a tunnel service, with `wss://` support in the app.

   The protocol's own encryption and pairing would still protect the traffic, but neither is built yet.
4. **Bluetooth through your phone:** if your phone runs Tailscale, the watch's internet traffic may or may not go through the phone's VPN. This is untested; don't rely on it.

If you add a manual address in the app, it is the same flow as on Wi-Fi: **manual address**, then `100.x.y.z:47821`. An already-paired watch reconnects with its stored secret and needs no new pairing.

---

## 7. Troubleshooting

**The watch can't find the Mac**
- Same network? Guest networks, mesh "IoT" networks and office Wi-Fi often isolate clients or block mDNS. Use **manual address** with the Mac's IP: `ipconfig getifaddr en0`, or **System Settings > Wi-Fi > Details**. Then `<ip>:47821`.
- Is the bridge running? `claude-watch status`, or `lsof -iTCP:47821 -sTCP:LISTEN`.
- Firewall: in **System Settings > Network > Firewall > Options**, make sure `node` is set to allow incoming connections. Turn off "Block all incoming connections".
- Running as a login item? See the Local Network note in 3.5.
- Watch drops Wi-Fi when the phone is nearby? Check that **Turn off automatic Wi-Fi** is on (2.1), or keep the watch's Wi-Fi switched on.

**Pairing fails**
- `not_pairing`: run `claude-watch pair` first, then pick the Mac on the watch within 5 minutes.
- `bad_code`: retype the 8 digits without the space. After 3 misses, run `claude-watch pair` again for a new window.
- `bad_device` on reconnect: the watch was unpaired on the Mac. Pair it again.

**Sessions don't show up, or don't update (hooks not firing)**
- In Claude Code, type **`/hooks`**. The `claude-watch hook ...` entries should be listed under their events. If they aren't, restart the session: settings edits are normally picked up live, but not always.
- `/hooks` says *"Only hooks from managed settings run here"*: an org policy blocks personal hooks. The watch can't get events on that machine.
- Check that `claude-watch` is on the PATH Claude Code sees (`which claude-watch`). If not, run `claude-watch install-hooks --absolute` so the hooks use the full path.
- For details, run `claude --debug-file /tmp/claude.log` and `tail -f /tmp/claude.log`, or type `/debug` in a running session.
- Is the bridge running? Hooks silently do nothing when it's down. That's by design.

**Can't type into a session from the watch**
- It wasn't started with `claude-watch run`, and it is busy. Wait for it to go idle, or start future sessions with `claude-watch run`.
- `tmux` not found when running as a login item: fix `PATH` in the plist.

**Voice errors**
- "No Deepgram key": check `security find-generic-password -s claude-watch-deepgram`, then restart the bridge.
- 401 / auth errors: the key is wrong or deleted. Replace it with `-U` (3.3).
- 402 / credit errors: check your balance in the Deepgram console.
- Test the key without printing it:
  `curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Token $(security find-generic-password -s claude-watch-deepgram -w)" https://api.deepgram.com/v1/projects`
  The result should be `200`.
- Mic does nothing: allow the microphone permission for Claude Watch on the watch (**Settings > Apps > Claude Watch > Permissions**).

**adb problems**: see 2.4.

**Battery tips (watch)**
- Turn off **ADB debugging** and **Wireless debugging** after installing.
- Leave the app when you're not looking at it. An open connection pings every 20 s.
- Keep voice clips short. Streaming audio over Wi-Fi is the biggest drain.
- LTE uses more power than Wi-Fi. Another reason to stay on Wi-Fi (section 6).

---

## 8. Security, in plain words

- **What's encrypted:** after a short hello, every message between watch and Mac is encrypted and authenticated with AES-256-GCM. The keys come from a fresh key exchange (ECDH P-256) on every connection, combined with the pairing code (first time) or a per-watch secret (afterwards). Frames are numbered, so a recorded message can't be replayed. Someone sniffing your Wi-Fi sees that a watch is talking to your Mac, plus the device and Mac names in the hello. They never see sessions, prompts, code or audio.
- **What the pairing code protects against:** someone else on your Wi-Fi connecting their own copy of the app. The code is shown only on *your* watch and typed only on *your* Mac. An attacker gets 3 guesses per 5-minute window against 100 million codes, and only while you have `claude-watch pair` running. Outside a pairing window, unpaired devices are refused.
- **Treat a paired watch like a key to your terminal.** It can approve tool runs and send prompts to Claude on your Mac. Keep a screen lock on the watch.
- **Lost or sold watch:** on the Mac, `claude-watch devices`, then `claude-watch unpair <id>`. Its secret stops working immediately. Uninstalling the app or factory-resetting the watch also wipes the secret, which is stored in the Android Keystore.
- **Hook port:** `47822` is bound to `127.0.0.1` only. Nothing on the network can reach it, only programs on your Mac.
- **Deepgram key:** stays in the Mac's Keychain. The watch never sees it. Audio goes watch → Mac (encrypted as above) → Deepgram (TLS).
- **adb:** a debug backdoor while it's on. Turn it off after installing (2.4).
- **No public exposure:** never port-forward 47821. For remote use, see section 6.

---

## Sources

Checked 2026-12-19/20:

- Android Developers, *Debug Wear OS over Wi-Fi*: <https://developer.android.com/training/wearables/get-started/debug-wifi>
- Android Developers, *Debug a Wear OS app* (Bluetooth debugging removed in Wear OS 3): <https://developer.android.com/training/wearables/get-started/debugging>
- Android Developers, *Run apps on a hardware device* (Pair Devices Using Wi-Fi, pairing code, Forget): <https://developer.android.com/studio/run/device>
- Android Developers Blog, *ADB Wi-Fi 2.0* (Sept 2026; needs Android 17 + platform-tools 37, so not used here): <https://android-developers.googleblog.com/2026/09/wireless-debugging-adb-wifi-2.html>
- Samsung Developer, *Connect Galaxy Watch to Android Studio over Wi-Fi* (tap Software version 5 times; Turn off automatic Wi-Fi): <https://developer.samsung.com/sdp/blog/en/2024/04/30/connect-galaxy-watch-to-android-studio-over-wi-fi>
- Homebrew, `android-platform-tools` cask: <https://formulae.brew.sh/cask/android-platform-tools>
- Claude Code docs, *Advanced setup* (install commands, macOS 13+): <https://code.claude.com/docs/en/setup>
- Claude Code docs, *Automate actions with hooks* (`/hooks`, live reload, debug log): <https://code.claude.com/docs/en/hooks-guide>
- Apple, *TN3179: Understanding local network privacy* (launchd agents not exempt; incoming TCP not gated): <https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy>
- Apple, *Change Firewall settings on Mac*: <https://support.apple.com/guide/mac-help/change-firewall-preferences-on-mac-mh11783/mac>
- Deepgram pricing (free credit, no card): <https://deepgram.com/pricing>
- Tailscale download / supported platforms: <https://tailscale.com/download>
- Tailscale GitHub, *FR: Wear OS support* (issue #3972, open): <https://github.com/tailscale/tailscale/issues/3972>
- Tailscale GitHub, *Tailscale fails opening on Wear OS / Galaxy Watch 6 Classic* (issue #12177): <https://github.com/tailscale/tailscale/issues/12177>
- Android Authority, *Galaxy Watch 7 gets One UI 8 Watch / Wear OS 6*: <https://www.androidauthority.com/galaxy-watch-7-one-ui-8-wear-os-6-us-update-3606890>
