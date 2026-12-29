<div align="center">

<img src="docs/images/logo.svg" width="112" alt="">

# Wristline

**A secure tunnel between your watch and your Mac. Follow every Claude Code session from your wrist.**

[![build](https://github.com/kartik-py12/wristline/actions/workflows/build.yml/badge.svg)](https://github.com/kartik-py12/wristline/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-D97757.svg)](LICENSE)
![Wear OS](https://img.shields.io/badge/watch-Wear%20OS%203%2B-2A2826.svg)
![macOS](https://img.shields.io/badge/bridge-macOS-2A2826.svg)

<img src="docs/images/screen-sessions.svg" width="260" alt="Session list on the watch">
<img src="docs/images/screen-detail.svg" width="260" alt="Session detail with progress ring">
<img src="docs/images/screen-permission.svg" width="260" alt="Permission prompt with Allow and Deny">

<sub>Design renders of the watch screens, drawn from the app's UI design. The running app can differ in small details.</sub>

</div>

> **About the name:** Wristline started out as Claude Watch. The Mac command is now `wristline`; the old `claude-watch` command still works, and the hooks and status line that Claude Code runs keep calling `claude-watch`, so an existing setup keeps working without reinstalling anything. The pairing data in `~/.claude-watch` and the Keychain item `claude-watch-deepgram` keep their names for the same reason.

## Why I built this

I run a lot of Claude Code sessions in my terminal and wear a Galaxy Watch7 LTE. I wanted to see what each session is doing, approve its permission prompts and give it the next instruction without walking back to my Mac. So I built a small bridge on the Mac and a watch app that talks to it over an encrypted link. I use it myself.

## Features

- **Every session in one list.** All Claude Code sessions on your Mac, with the ones waiting on you first. Yellow needs you, orange is working, blue is idle or done.
- **Live progress.** What a session is doing right now ("Editing LoginScreen.kt"), its to-do progress as a ring around the screen when the session keeps a to-do list, its branch, and Claude's last words.
- **"So far" summary and suggested replies.** A short summary of the session and a few likely next prompts, generated on the Mac when you open a session.
- **Approve or deny from your wrist.** Permission prompts buzz the watch and pop over any screen. If you don't answer in time, the normal terminal prompt takes over, so nothing gets stuck.
- **Send prompts.** Speak (Deepgram speech to text, proxied through the Mac), tap a quick reply, or type. Prompts reach sessions running in tmux, in Terminal.app, as Claude Code background sessions, or headless through the Claude Agent SDK.
- **Stop a session** mid-task (sends Esc).
- **Start a new session** in a project folder on your Mac, from the watch.
- **Tile and complication.** A live count of sessions working, needing you and idle, one swipe from the watch face.
- **Full activity feed.** Every prompt, file read, edit and command, scrollable with the bezel.
- **Works away from home.** On the same Wi-Fi the watch talks to the Mac directly. Anywhere else (LTE, your phone's Bluetooth, the office) it falls back to an optional relay you host yourself, which only ever sees encrypted frames. See [docs/RELAY.md](docs/RELAY.md).
- **Starts by itself.** `wristline service install` runs the bridge at login, and the watch reconnects on its own when the Mac changes networks or wakes up.
- **Several Claude accounts.** Switch the account new sessions use with one tap; running sessions keep going. See each account's 5-hour and weekly use as rings, get a buzz at 80%, 95% and at the limit, and move a limit-stopped session to another account to carry on. Logins stay in Claude Code's own storage. See [bridge/README.md](bridge/README.md#several-claude-accounts).
- **A hub for your own apps.** The Mac bridge can host other apps next to Wristline, each as its own supervised process with its own paired devices and scopes, so a device of one app can never see or approve Claude Code sessions. Local network only unless you allow the relay. See [docs/HUB-WORKER-API.md](docs/HUB-WORKER-API.md).

<details>
<summary>More screens</summary>
<br>

| Voice prompt | Quick replies | Pairing | Tile |
|:---:|:---:|:---:|:---:|
| <img src="docs/images/screen-voice.svg" width="190" alt="Voice prompt"> | <img src="docs/images/screen-replies.svg" width="190" alt="Quick replies"> | <img src="docs/images/screen-pairing.svg" width="190" alt="Pairing code"> | <img src="docs/images/screen-tile.svg" width="190" alt="Tile"> |

</details>

## How it works

```mermaid
flowchart LR
  W["Watch app<br/>(Wear OS)"] <-->|"WebSocket on Wi-Fi / LAN or Tailscale<br/>ECDH P-256 + AES-256-GCM"| B["Mac bridge<br/>(claude-watch CLI)"]
  B <-->|"hooks on 127.0.0.1:47822"| C["Claude Code sessions"]
  B -->|"reads transcripts"| C
  B -->|"types prompts: tmux, Terminal.app,<br/>background sessions, Agent SDK"| C
  B <-->|"TLS, API key stays on the Mac"| D["Deepgram<br/>(speech to text)"]
```

- **Hooks** tell the bridge when a session starts, runs a tool, asks for permission, or finishes. They return at once if the bridge isn't running, so Claude Code never slows down.
- **Transcripts** give the rich detail: prompts, Claude's messages, each tool call and the to-do list.
- **The bridge** serves this to paired watches over an encrypted WebSocket and routes prompts, interrupts and permission answers back into the right session.
- **Voice** audio goes encrypted to the Mac, which streams it to Deepgram and sends the text back to the watch to review before sending.

The wire format is specified in [PROTOCOL.md](PROTOCOL.md).

## Security

In plain words:

- **Pairing code.** The watch shows a random 8-digit code; you type it on the Mac. Pairing works only while `wristline pair` is running, gives 3 tries per 5-minute window, and each code works once.
- **Encryption.** Every connection does a fresh ECDH (P-256) key exchange, mixed with the pairing code or the watch's own 32-byte secret. After a short hello, every message both ways is encrypted and authenticated with AES-256-GCM, with strict counters so replayed or reordered frames close the connection.
- **Hook port bound to localhost.** Port 47822 listens on `127.0.0.1` only and needs a per-start token, so nothing on your network can reach it.
- **Deepgram key stays on the Mac** (in the Keychain). The watch never sees it.
- **Secrets at rest.** The watch keeps its secret encrypted with an Android Keystore key; the bridge keeps its state in `~/.claude-watch` with owner-only permissions. Unpairing on the watch makes the Mac forget it too; revoke a lost watch from the Mac with `wristline devices revoke <id>`.

What is **not** protected:

- **A paired, unlocked watch is a key to your terminal.** It can approve tool runs and send prompts. Keep a screen lock on the watch.
- **Metadata.** Someone on your Wi-Fi can see that a watch talks to your Mac, plus the device and Mac names in the hello and the mDNS advertisement. They can't see sessions, prompts, code or audio.
- **Third parties.** Voice audio goes to Deepgram. The "So far" summary and suggested replies come from a small headless Claude Code run on your Mac, using your own Claude Code login, the same as any other Claude Code use.
- **Remote use.** Use the relay ([docs/RELAY.md](docs/RELAY.md)) or a private network such as Tailscale. Never port-forward 47821 to the internet. A relay sees IP addresses and traffic timing, not content.
- **Release APKs are debug-signed** for easy sideloading.

Found a security issue? See [SECURITY.md](SECURITY.md).

## Quick start

**1. Mac bridge** (macOS 13+, Node.js 20+, Claude Code installed):

```bash
git clone https://github.com/kartik-py12/wristline.git
cd wristline/bridge
npm install && npm link          # builds and puts `wristline` on your PATH
wristline install-hooks       # shows a diff of ~/.claude/settings.json, asks y/N, keeps a backup
wristline service install     # runs the bridge now and at every login (or `wristline start` to run it by hand)
```

**2. Watch app.** Download `wristline-<version>.apk` from the [latest release](https://github.com/kartik-py12/wristline/releases/latest), then install it over wireless ADB (turn on **Developer options > ADB debugging** and **Wireless debugging** on the watch first):

```bash
adb pair <watch-ip>:<pair-port>        # 6-digit code from "Pair new device" on the watch
adb connect <watch-ip>:<port>          # port from the main Wireless debugging screen
adb install -r wristline-<version>.apk
```

**3. Pair.** Open the app on the watch, pick your Mac (or type its address), then on the Mac run `wristline pair` and type the code the watch shows.

Start sessions with `wristline run` (Claude Code inside tmux) so the watch can type into them. Plain `claude` sessions show up too.

The full walkthrough (watch developer settings, Deepgram key, start at login, troubleshooting) is in [docs/INSTALL.md](docs/INSTALL.md).

## Requirements

| | |
|---|---|
| Watch | Wear OS 3 or later (API 30+). Built and used on a Samsung Galaxy Watch7 LTE. |
| Mac | macOS 13+, Node.js 20+, [Claude Code](https://code.claude.com/docs/en/setup) |
| Network | Watch and Mac on the same Wi-Fi for pairing. Afterwards also any network through your own relay ([docs/RELAY.md](docs/RELAY.md)) |
| Optional | tmux (to type into live sessions), a Deepgram API key (voice), Android Studio (to build the APK yourself) |

## Project structure

```
wristline/
├── bridge/            Mac bridge: the `wristline` CLI (TypeScript, Node 20+)
├── wear/
│   ├── protocol/      pure Kotlin/JVM: crypto, handshake, protocol client, state (unit-tested)
│   └── app/           Wear OS app: Compose for Wear OS screens, tile, complication
├── docs/
│   ├── INSTALL.md     step-by-step install guide
│   └── images/        logo and screen renders
├── PROTOCOL.md        the encrypted watch-to-Mac protocol both sides follow
└── .github/workflows/ CI build and tagged releases
```

More detail: [bridge/README.md](bridge/README.md) and [wear/README.md](wear/README.md).

## Ideas

Ideas and planned work are tracked in [GitHub issues](https://github.com/kartik-py12/wristline/issues).

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, tests and PR conventions. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) © 2026 Kartik Sharma

<sub>Not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.</sub>
