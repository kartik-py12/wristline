# claude-watch bridge (Mac side)

The bridge runs on your Mac and lets the **Wristline** Wear OS app (Galaxy Watch7) follow and steer
your Claude Code terminal sessions. It implements `../PROTOCOL.md` v1.

What it does:

- Tracks every Claude Code session on the Mac: status, what it is doing right now ("Running npm test"),
  Claude's last message, its todo list, git branch and model. It gets this from Claude Code **hooks**
  and by reading each session's **transcript** file as it grows.
- Serves that to paired watches over an end-to-end encrypted WebSocket on your Wi‑Fi (or Tailscale).
- Sends prompts from the watch into a session (typed into its tmux pane, or as a headless
  resume through the Claude Agent SDK when the session is idle).
- Shows **permission prompts** on the watch ("Run: rm -rf node_modules?") and passes your
  Allow / Deny back to Claude Code. No answer in time → the normal terminal prompt appears.
- Proxies speech-to-text to **Deepgram** so the API key stays on the Mac.

## Requirements

- macOS with **Node.js 20+** (`node -v`)
- **Claude Code** installed (`claude`)
- **tmux** (optional, recommended): `brew install tmux` — needed to type prompts into a live session
- A **Deepgram API key** (optional) for voice prompts

## Install

```bash
cd wristline/bridge
npm install        # installs deps and builds (dist/)
npm link           # puts `wristline` on your PATH
claude-watch --help
```

(`npm install -g .` from this folder also works.) `npm install` also pulls two optional packages:
`@anthropic-ai/claude-agent-sdk` (headless prompt delivery; it is large because it bundles a Claude Code
binary) and `bonjour-service` (mDNS on non-macOS systems; macOS uses its built-in `dns-sd`). If you
don't want the SDK: `npm install --omit=optional` and run `wristline start --no-sdk`.

## First run on the Mac

```bash
wristline install-hooks     # shows a diff of ~/.claude/settings.json, asks y/N, keeps a backup
wristline service install   # run it now and at every login (or `wristline start` in its own terminal)
wristline pair              # in another terminal; type the 8-digit code the watch shows
wristline run               # start Claude Code inside tmux so the watch can type into it
wristline status            # check everything
```

On the watch: open Wristline, pick your Mac from the list (found via mDNS), read the code
it shows (`4821 7730`) and type it into the `wristline pair` prompt. If the Mac doesn't appear,
type its address on the watch, e.g. `192.168.1.23:47821`.

macOS will ask once whether `node` may accept incoming network connections — allow it, or the
watch can't connect.

## Commands

| Command | What it does |
|---|---|
| `wristline service install [--keep-awake] [--no-sdk] [--no-mdns]` | Runs the bridge as a login item (launchd agent `dev.wristline.bridge`) that restarts if it stops. Also `service status`, `restart`, `uninstall`. Log: `~/Library/Logs/wristline.log`. |
| `wristline relay [set <wss://url> \| off]` | Connects to your self-hosted relay so watches reach this Mac from any network; shows its state without arguments. See [docs/RELAY.md](../docs/RELAY.md). |
| `wristline start [--no-mdns] [--no-sdk] [--permission-timeout <s>]` | Runs the bridge. Watches: `0.0.0.0:47821/v1`. Hooks + CLI: `127.0.0.1:47822` (loopback only). Advertises `_claudewatch._tcp` with TXT `v=1`, `id=<bridgeId>`, `name=<Mac name>`. |
| `wristline pair` | Opens a 5‑minute pairing window on the running bridge and prompts for the code shown on the watch. 3 wrong codes close the window; a code works once. |
| `wristline pair --app <id> [--qr \| --no-qr] [--code-too]` | Pairs a device for another app on this hub, with only that app's scopes. Shows a QR code with a one-time 128-bit secret (drawn in the terminal if the optional `uqr` package is installed; the `wristline://pair?...` text is always printed). Only that secret pairs; `--code-too` also accepts the typed code. `--qr` does the same for a watch. |
| `wristline devices` | Lists paired devices with their app, scopes and last seen, and flags ones not seen for 90 days (works with the bridge stopped too). |
| `wristline devices revoke <deviceId>` | Forgets a device and drops its connection; its secret stops working at once. `wristline unpair <deviceId>` does the same. |
| `wristline apps [list \| add <id> <file> [args] \| remove <id> \| relay <id> on\|off \| enable\|disable <id> \| restart <id>]` | Worker apps on this hub: each runs as its own process, supervised by the bridge (health checks, restart with backoff). LAN-only unless you allow the relay. Interface: [docs/HUB-WORKER-API.md](../docs/HUB-WORKER-API.md); example: `examples/echo-worker/`. |
| `wristline private [add <dir> \| add-config <dir> \| remove <dir> \| mark <dir> \| unmark <dir>]` | Claude Code sessions that never show on the watch and that the hooks ignore: by working folder, by `CLAUDE_CONFIG_DIR`, or by a `.wristline-private` file in the folder or above it. Worker apps' data under `~/.claude-watch/apps/` is always private. |
| `wristline install-hooks [--yes] [--settings <file>] [--absolute]` | Adds hook entries that run `claude-watch hook <Event>`. Merges with your existing hooks, prints a diff, asks y/N, writes a timestamped backup next to the file. `--absolute` writes the full node + script path instead of relying on `PATH`. |
| `wristline uninstall-hooks [--yes] [--settings <file>]` | Removes only the Wristline entries. |
| `claude-watch hook <Event>` | Run by Claude Code. Reads the hook JSON on stdin, adds `$TMUX_PANE`, POSTs it to the bridge, exits 0 at once if the bridge is down. For `PermissionRequest` it waits for the watch's answer. |
| `wristline run [claude args…]` | Starts `claude` in a new tmux session `cw-<project>-<id>` and attaches (inside tmux it switches to it). Detach with `Ctrl-b d`. |
| `wristline status` | Bridge status, connected watches, known sessions and whether each can be steered (`tmux`, `sdk`, or view-only). |

### Hooks that get installed

`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Notification`,
`Stop`, `SessionEnd`. `PermissionRequest` is synchronous with `"timeout": 600` (the bridge itself answers
after `--permission-timeout`, default 120 s). `SessionStart`/`SessionEnd` are synchronous with a 5 s timeout.
The others use `"async": true` so they never slow Claude Code down. Only long-established event names are
used, so older Claude Code versions don't reject the settings file. Note: `install-hooks` rewrites
`settings.json` with 2‑space JSON formatting.

Claude Code must find `wristline` on its `PATH` when it runs hooks (true for an `npm link` install
in a normal terminal). If not, use `wristline install-hooks --absolute`.

## How sessions are tracked

- **Status**: `working` (prompt submitted / tools running), `needs_permission` (a permission request is
  waiting, on the watch or in the terminal), `waiting_input` (Claude finished its turn), `idle`
  (no activity for 30 min, or found on disk), `ended` (`SessionEnd`).
- **Rich events** come from the session's `transcript_path` JSONL: your prompts, Claude's text,
  each tool call ("Editing LoginScreen.kt") and its result, todo changes (`TodoWrite` and the newer
  `TaskCreate`/`TaskUpdate` tools). The watch gets the last 50 on subscribe, then a live stream.
- Sessions that were already running before the bridge started are found by scanning
  `~/.claude/projects/*/*.jsonl` modified in the last 24 h; they start as `idle` with their history loaded.
  Without hooks installed the bridge still follows transcripts and guesses status from them.
- Ended sessions disappear after 2 h, idle ones after 24 h without activity.

## Several Claude accounts

Each Claude account lives in its own Claude Code config folder, the way Anthropic documents for
staying signed in to several accounts ([authentication docs](https://code.claude.com/docs/en/authentication)).
Claude Code keeps each folder's login in its own place (on macOS a Keychain entry keyed to the folder),
so the bridge never reads, stores or sends a token.

```sh
wristline accounts add "Work 2"        # makes ~/.claude-work-2, sharing settings, hooks and session history
wristline accounts login "Work 2"      # runs `claude auth login` in that folder; you pick the account
wristline install-statusline           # usage readings (keeps your own status line, runs it after ours)
echo 'eval "$(wristline shell-init)"' >> ~/.zshrc   # plain `claude` starts on the active account
wristline accounts                     # every account with its 5-hour and weekly use
wristline accounts use "Work 2"        # or switch from the watch
```

- **Switching never stops anything.** A running session keeps the account it started on. The active
  account is what new sessions use: the watch's New session, headless runs from the watch,
  `wristline run`, and plain `claude` in a new terminal once `shell-init` is in your shell.
- **Moving a session.** On the watch's switch screen you can tick sessions to move. Sessions a limit
  stopped are ticked for you. A moved session is resumed (`claude --resume`, same conversation) in a
  new tmux session on the new account; one that a limit stopped is told to carry on. Only sessions that
  aren't mid-turn move; a tmux session waiting for input is closed with `/exit` first. Sessions open in
  a plain terminal or as background agents have to be closed there first.
- **Shared history.** New account folders link `projects/` (and settings, CLAUDE.md, commands, agents,
  skills, plugins) to `~/.claude`, which is what lets a session resume on another account. A folder that
  already has its own `projects/` keeps it; its sessions can't move until that's shared.
- **Usage.** Claude Code gives the status line command each session's 5-hour and weekly use and reset
  times ([status line docs](https://code.claude.com/docs/en/statusline), claude.ai Pro, Max and Ultra).
  `claude-watch statusline` passes only those numbers and the folder name to the bridge, which keeps the
  latest reading per account in `~/.claude-watch/usage.json`. An account you haven't used lately shows its
  last reading and drops to 0% when the window resets. Alerts go to the watch at 80%, 95% and at the limit,
  with the account that has the most room left.
- **The main account** (`~/.claude`) is always started with no `CLAUDE_CONFIG_DIR`. Setting the variable
  to `~/.claude` would make Claude Code look in a different Keychain entry and ask you to log in again.
- Nothing switches by itself. Every switch or move comes from you, on the watch or the CLI.

## Sending prompts from the watch

1. **tmux** (preferred): if the session runs in tmux (`wristline run`, or any tmux pane — the hook
   reports `$TMUX_PANE` and the tmux socket), the bridge runs
   `tmux send-keys -t <pane> -l <text>` and then a separate `Enter`. Newlines become spaces. `session.interrupt`
   sends `Escape`. Prompts are refused while a permission dialog is open in that session, because Enter could
   answer the dialog.
2. **sdk**: if the session is not in tmux and is `idle` or `ended`, the bridge resumes it headless with the
   Claude Agent SDK (`query({ prompt, options: { resume: sessionId, cwd, canUseTool } })`). Its permission
   prompts go to the watch (`permission.request`); no answer within the timeout → denied. The run's own hooks
   are marked so they don't fight over status, and the `PermissionRequest` hook stays silent in SDK runs.
3. Otherwise (a live session in a plain terminal window) the watch can view it but not type into it, and the
   `ack` explains why.

`ack.via` tells the watch which path was used.

## Permissions from the watch

When Claude Code is about to ask you for permission, the `PermissionRequest` hook asks the bridge. If a
watch is connected, the watch vibrates and shows the request; your answer goes back as the hook's decision
(`{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}` or
`"deny"` with a message). If no watch is connected the hook returns immediately with no decision, and if
the watch doesn't answer in time (default 120 s) the hook returns no decision — either way Claude Code
shows its normal terminal prompt. If the hook is cancelled because you answered in the terminal, the watch
gets `permission.resolved` with `by: "terminal"` (allow/deny inferred from what the session does next).

Lower the wait if you often sit at the terminal: `wristline start --permission-timeout 30`.

## Security model, in plain words

- **Pairing**: the watch shows a random 8‑digit code; you type it on the Mac. Both sides do an ECDH key
  exchange (P‑256) and prove they know the code with HMACs, so someone sniffing the Wi‑Fi learns nothing, and
  an attacker gets one guess per attempt, at most 3 per 5‑minute window, against 100 million codes. After
  pairing, the watch gets a random 32‑byte device secret; later connections prove knowledge of it the same way.
- **Every message** after the handshake is encrypted and authenticated (AES‑256‑GCM, separate keys per
  direction, strict message counters so replayed or reordered frames close the connection). TLS isn't needed.
- **Only paired watches** can see sessions or send prompts. Remove one with `wristline devices revoke <id>`, or unpair on the watch (the Mac forgets it too).
- **Scopes:** each paired device belongs to one app and holds scopes; the bridge checks them on every
  message both ways. Only a device with `permissions.answer` sees or answers permission prompts.
- **The hook/CLI port** listens on `127.0.0.1` only, and every request must carry a random token the bridge
  writes to `~/.claude-watch/control.token` (mode 0600, new on each start), so other users on the Mac and
  web pages can't use it.
- **State** (bridge id, paired devices and their secrets) lives in `~/.claude-watch/state.json`, mode 0600,
  folder 0700. Secrets and pairing codes are never logged.
- Repeated failed handshakes from one IP (5 in 10 min) block it for 10 min.
- **What a paired watch can do**: anything you can do by typing into a Claude Code session, plus approving
  its permission prompts. Treat the watch like an unlocked keyboard for your Mac's Claude sessions.

## Deepgram (voice prompts)

The key stays on the Mac. Store it in the Keychain:

```bash
security add-generic-password -s claude-watch-deepgram -a "$USER" -w 'YOUR_DEEPGRAM_KEY'
```

(or export `DEEPGRAM_API_KEY` before `wristline start`). Restart the bridge after adding it. Per
`stt.start` the bridge opens `wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true`
(plus `language` if the watch sends one), forwards the watch's PCM chunks, and on `stt.stop` sends Deepgram's
`{"type":"CloseStream"}`, then a final `stt.result` and `stt.end`.

`stt.result.text` is always the **whole transcript so far** (finished segments + the current guess), so the
watch can just replace what it shows. The last one has `isFinal: true` and is the text to send. Without a key,
`stt.start` gets `ack ok:false` with instructions.

## Tailscale

Works unchanged: on the watch, type the Mac's Tailscale IP or MagicDNS name with port 47821
(`100.x.y.z:47821`). Same protocol and encryption; mDNS discovery just won't show the Mac off your LAN.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `CLAUDE_WATCH_PORT` | 47821 | Watch WebSocket port |
| `CLAUDE_WATCH_HOOK_PORT` | 47822 | Loopback port for hooks and the CLI (set it the same for the bridge and for Claude Code) |
| `CLAUDE_WATCH_HOME` | `~/.claude-watch` | Bridge state folder |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code config folder (same variable Claude Code uses) |
| `CLAUDE_WATCH_PERMISSION_TIMEOUT` | 120 | Seconds to wait for the watch on a permission request |
| `CLAUDE_WATCH_NAME` | Computer Name | Name shown on the watch |
| `DEEPGRAM_API_KEY` | Keychain | Deepgram key |
| `CLAUDE_WATCH_CLAUDE_BIN` | `claude` | Claude executable for `run` and for the SDK |
| `CLAUDE_WATCH_DEBUG=1` / `CLAUDE_WATCH_QUIET=1` | | More / less logging |

## Known limits

- The transcript JSONL format is not a documented API; the parser is defensive, but a Claude Code update
  could change what shows up in events (status from hooks keeps working).
- Prompts can only be typed into sessions running in tmux. Sessions in a plain terminal window are view-only.
  Once such a session's process has exited, the SDK path can resume it headless. While Claude Code still has
  it open (it writes `~/.claude/sessions/<pid>.json` for every running session), the bridge refuses the SDK
  path, because a second process on the same conversation would fork it.
- After a bridge restart, live sessions are matched back to their tmux pane through that pid file and
  `tmux list-panes` (default tmux server only), so they stay steerable without a new hook event.
- The SDK path uses the Agent SDK's bundled Claude Code binary and your normal Claude Code login on the Mac;
  set `CLAUDE_WATCH_CLAUDE_BIN` to use your installed `claude` instead.
- Permission prompts: tested with Claude Code 2.1.353 — the terminal shows its own dialog at the same time as
  the watch, so whichever you answer first wins. Answering in the terminal reaches the watch within ~2 s.
- Whether `by: "terminal"` resolutions were allow or deny is inferred from what the session does next.
- Todos: Claude Code 2.1.353 gives interactive and `-p` sessions no todo tool (no `TodoWrite`, no
  `TaskCreate`/`TaskUpdate`); only background-agent sessions have the Task tools. Without them `todos` stays
  empty and the watch hides the progress ring and the "4/7" count.
- One watch can be pairing at a time. A pairing connection is held open (no reply to its `confirm`) until you
  type the code, up to the 5‑minute window — the watch must not time out sooner.
- `wristline start` runs in the foreground; `wristline service install` runs it at login as a launchd agent instead.
- Tested in a Linux container with the fake watch; not yet tested on a real Mac + Galaxy Watch.

## Development

```bash
npm install
npm run build
npm test                         # unit + integration + CLI end-to-end tests
node dist/test/fake-watch.js pair 127.0.0.1:47821    # a fake watch: prints a code for `wristline pair`
node dist/test/fake-watch.js watch 127.0.0.1:47821   # then lists sessions and prints live messages
```

`test/fake-watch.ts` is an independent implementation of the watch side of the protocol (own HKDF, own
framing); the tests pair and authenticate it against the bridge, exercise sessions, prompts through a real tmux
pane, permissions through the real hook command, the SDK path (with a stub SDK) and STT (with a fake Deepgram
server).

Source layout: `src/cli.ts` (commands), `bridge.ts` (servers, hooks, routing), `connection.ts` (handshake and
encrypted frames), `crypto.ts`, `sessions.ts` + `transcript.ts` (session model and transcript mapping),
`permissions.ts`, `tmux.ts`, `sdk.ts` (the only module touching the Agent SDK), `deepgram.ts`, `mdns.ts`,
`hooksInstall.ts`, `hookClient.ts`, `state.ts`.

## Docs used

- Claude Code hooks reference: https://code.claude.com/docs/en/hooks (events, payloads, `PermissionRequest`
  decision output, `async`, timeouts)
- Agent SDK TypeScript reference: https://code.claude.com/docs/en/agent-sdk/typescript (`query`, `resume`,
  `canUseTool`, `PermissionResult`, `env`)
- Agent SDK permissions: https://code.claude.com/docs/en/agent-sdk/permissions
- Agent SDK todo tracking: https://code.claude.com/docs/en/agent-sdk/todo-tracking (`TodoWrite`, `TaskCreate`,
  `TaskUpdate`, `tool_use_result`)
- Deepgram live streaming: https://developers.deepgram.com/reference/speech-to-text/listen-streaming and
  https://developers.deepgram.com/docs/close-stream
