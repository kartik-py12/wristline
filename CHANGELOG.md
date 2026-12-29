# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Hub

- Paired devices now belong to one app and carry explicit scopes, and the bridge checks them on every message in both directions. Before, every connection got every broadcast (including permission prompts) and any connection could answer a prompt; now only devices that hold the right scope do. Watches paired earlier become Wristline devices with every Wristline scope and keep working without re-pairing. `wristline devices` shows each device's app and scopes. Session text, permission prompts and account alerts go only to Wristline devices, and other apps can't claim Wristline's message types.
- Unpairing on the watch now makes the Mac forget it too. If the Mac is connected it's told at once; otherwise the watch deletes its secret right away and keeps only a one-way revoke token, which it sends the next time it reaches the Mac (at home or through the relay). `wristline devices revoke <id>` forgets a device from the Mac, and `wristline devices` shows when each device was last seen and flags ones not seen for 90 days.
- Apps on the hub agree on their protocol version and features inside the encrypted channel (`hub.hello` / `hub.welcome`), so apps can ship on their own schedules; the handshake, the relay and old watches are unchanged. `wristline pair --app <id>` pairs a device for another app with only that app's scopes, and shows a QR code with a one-time 128-bit secret for devices with a camera (`--qr` for a watch too). A QR window accepts only its QR secret, so a phone never falls back to the guessable typed code, unless the owner adds `--code-too`. App names never appear in mDNS or the plaintext handshake.
- Other apps can run on the hub as supervised worker processes: `wristline apps add <id> <file>` adds one, and the hub starts it, health-checks it, restarts it with backoff and stops restarting after 5 crashes in 10 minutes (`wristline apps restart <id>` to retry). Workers speak JSON-RPC over stdin/stdout (docs/HUB-WORKER-API.md, with an example echo worker), get only their own devices' messages, and can use the Mac's speech-to-text. They work on the Mac's network only unless you run `wristline apps relay <id> on`.
- Private sessions: Claude Code sessions in a folder you list (`wristline private add <dir>`), with a `CLAUDE_CONFIG_DIR` you list (`wristline private add-config <dir>`), under a `.wristline-private` file (`wristline private mark <dir>`), or under worker apps' data folder never show on the watch, and the hooks send nothing for them. Adding a folder removes its sessions from the watch right away.

### Relay

- The watch tries the Mac directly first and falls back to the relay when it can't reach it (LTE, the phone's Bluetooth link, another network), then remembers which route worked. Settings and the connection notice say when it's connected through the relay.
- `wristline relay set wss://…` connects the bridge to your relay, and paired watches learn its address the next time they connect at home. `wristline relay` shows its state, `wristline relay off` turns it off. Pairing is refused through the relay, so it stays on your own network.
- New optional `relay/` service for using the watch away from the Mac's Wi-Fi. Both sides dial out to it over wss, and it only joins sockets that are already end-to-end encrypted. Self-hosted with Docker or Node; design and threat model in docs/RELAY.md.

### Mac bridge

- `wristline service install` runs the bridge as a login item that starts by itself and restarts if it stops, so the watch can always connect without anyone typing `wristline start`. Also `service status`, `restart` and `uninstall`, and `--keep-awake` to stop idle sleep while it runs. It replaces the hand-written launchd steps in the install guide.

## [0.1.0] - 2026-12-26

First public version. The project started out as Claude Watch and is now called Wristline; the old `claude-watch` command still works.

### Watch app (Wear OS)

- Pair with a Mac found on the network (mDNS) or typed by address; the watch shows an 8-digit one-time code you type on the Mac.
- Session list with the sessions that need you first, and a live status for each.
- Session detail: progress ring from the session's to-do list, current activity, branch, Claude's last message, and a "So far" summary.
- Approve or deny permission prompts, with a buzz, a full-screen alert and a countdown before the terminal takes over.
- Send prompts by voice (Deepgram through the Mac, or the watch's own speech recognizer as a fallback), by suggested and saved quick replies, or by typing.
- Stop a working session (Esc), and start a new session in a project folder on the Mac.
- Full activity feed with earlier history.
- Tile and complication with live session counts.
- Settings: stay connected in the background, haptics, edit saved replies, unpair.

### Mac bridge (`wristline` CLI)

- Tracks every Claude Code session through hooks and transcripts, including sessions that were already running.
- Encrypted WebSocket server for paired watches (ECDH P-256, HKDF, AES-256-GCM, replay protection) and a loopback-only, token-protected hook port.
- Permission prompts routed to the watch, with fallback to the terminal prompt.
- Prompt delivery into tmux panes, Terminal.app tabs and Claude Code background sessions, or as a headless resume through the Claude Agent SDK.
- New sessions started from the watch in known project folders.
- "So far" summaries and suggested replies from a small headless Claude Code run.
- Deepgram speech-to-text proxy; the API key stays in the Mac's Keychain.
- Commands: `start`, `pair`, `devices`, `unpair`, `install-hooks`, `uninstall-hooks`, `run`, `status`.

### Accounts

- Several Claude accounts: each account lives in its own Claude Code config folder, so logins stay in Claude Code's own storage. `wristline accounts add`, `login`, `use`, `rename`, `remove`, and `shell-init` so plain `claude` starts on the active account.
- Switch accounts from the watch or the CLI. Running sessions keep their account; new sessions start on the active one. Idle or limit-stopped sessions can be moved to the new account and resumed with the same conversation.
- Usage for every account: 5-hour and weekly use from Claude Code's status line (`wristline install-statusline`, which keeps your own status line), shown as two rings on the watch's Accounts screen.
- Usage alerts on the watch at 80%, 95% and at the limit, with the account that has the most room left.

### Project

- CI builds the APK and runs the protocol and bridge tests; tagged releases attach the APK.

[Unreleased]: https://github.com/kartik-py12/wristline/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/kartik-py12/wristline/releases/tag/v0.1.0
