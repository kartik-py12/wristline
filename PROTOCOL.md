# Wristline protocol v1

Shared contract between the Mac bridge (`bridge/`) and the Wear OS app (`wear/`).
Both sides MUST follow this file exactly. If something is ambiguous, pick the simplest
reading and note it in your part's README.

## 1. Transport and discovery

- Bridge listens on `0.0.0.0:47821`, WebSocket path `/v1`. Plain `ws://`; everything after
  the handshake is encrypted at the application layer (section 3), so TLS is not needed.
- mDNS / DNS-SD: service type `_claudewatch._tcp`, port 47821, TXT records:
  `v=1`, `id=<bridgeId, 8 hex chars>`, `name=<Mac display name>`.
- Fallback: the watch lets the user type `host:port` (for Tailscale, use the Mac's
  Tailscale IP or MagicDNS name; same protocol, nothing else changes).
- Away from the local network, the same WebSocket can run through an optional relay that both
  sides dial out to (wss). The relay splices the two sockets; the handshake and frames below
  are unchanged and it can't read them. Pairing is refused over a relay. See docs/RELAY.md.
- Bridge also listens on `127.0.0.1:47822` (HTTP, localhost only) for Claude Code hooks.
  Never bind the hook port to anything but loopback.

## 2. Handshake (plaintext JSON text frames)

All binary values are standard base64 (with padding). Curve is NIST P-256 (secp256r1);
public keys are the 65-byte uncompressed point `0x04||X||Y`.

1. Watch -> bridge:
   `{"t":"hello","v":1,"mode":"pair"|"auth","deviceId":"<only in auth>","deviceName":"Galaxy Watch7","pub":"<b64 65B>","nonce":"<b64 16B>"}`
2. Bridge -> watch:
   `{"t":"hello","v":1,"bridgeId":"<8 hex>","name":"<Mac name>","pub":"<b64 65B>","nonce":"<b64 16B>"}`
3. Both compute:
   - `Z` = ECDH(P-256) shared secret, 32 bytes (the X coordinate).
   - `T` = SHA-256( "cw1" || watchPub || bridgePub || watchNonce || bridgeNonce )  (raw bytes concatenated, "cw1" as ASCII)
   - `S` = pair mode: ASCII bytes of the 8-digit pairing code (digits only, no spaces).
           auth mode: the 32-byte deviceSecret issued at pairing.
   - HKDF-SHA256 per RFC 5869 with `salt = SHA-256(S)`, `ikm = Z || T`, L = 32, and these `info` labels (ASCII):
     - `k_w2b` = info "cw1 w2b"   (watch -> bridge AES key)
     - `k_b2w` = info "cw1 b2w"   (bridge -> watch AES key)
     - `c_w`   = info "cw1 confirm watch"
     - `c_b`   = info "cw1 confirm bridge"
4. Watch -> bridge: `{"t":"confirm","mac":"<b64 HMAC-SHA256(c_w, T)>"}`
5. Bridge verifies in constant time.
   - Wrong: send `{"t":"error","code":"bad_code"|"bad_device","message":"..."}` and close.
   - Right: send `{"t":"confirm","mac":"<b64 HMAC-SHA256(c_b, T)>"}`. Watch verifies; on mismatch it closes and shows an error.
6. From here on, every frame both ways is an encrypted binary frame (section 3).
   Pair mode: the bridge's FIRST encrypted message is
   `{"t":"paired","deviceId":"<uuid>","deviceSecret":"<b64 32B random>","bridgeId":"...","name":"..."}`.
   The watch stores deviceId + deviceSecret + bridgeId + last host (encrypted at rest, Android Keystore).

### 2a. Unpairing and revoke tokens

Unpairing works from either side, and the Mac always ends up forgetting the device.

- **Device connected:** it sends `{"t":"device.unpair","id"}` (encrypted, any app, no scope
  needed). The bridge answers `{"t":"device.unpaired","id","ok":true}`, deletes the record,
  updates the relay's host keys, and closes every connection of that device (code 1000).
- **Device not connected:** it deletes its `deviceSecret` at once and keeps only
  `{bridgeId, deviceId, revokeToken, last host:port, relay URL, relay room}`. The relay room is
  what the relay already sees, not a secret. On its next contact (LAN or relay) it sends, as the
  **first frame instead of `hello`**, the plaintext text frame
  `{"t":"revoke","v":1,"deviceId":"<id>","token":"<b64 32B>"}`.
  - The bridge recomputes the token from its record and compares in constant time.
  - Match, or no such device (revoking is idempotent): `{"t":"revoked","deviceId"}`, record deleted, close 1000.
  - Mismatch: `{"t":"error","code":"bad_token"}`, close, counted as a failed handshake for rate limiting.
  - Accepted through the relay too (unlike pairing).
- Token derivation (the token can delete the record but can't authenticate, and nothing derives
  the secret from it):
  - `revokeKey = HKDF-SHA256(ikm = deviceSecret, salt = "wristline revoke v1", info = "revoke", L = 32)`
  - `revokeToken = HMAC-SHA256(revokeKey, deviceId as ASCII)`
  - Test vector: deviceSecret = 32 bytes of `0x07`, deviceId `d1` →
    `6f6a160ff3f365569a8677fa26882b37de624cafcdcda6ae41beec7722e6aab3`
- **On the Mac:** `wristline devices revoke <id>` (or `wristline unpair <id>`). The device gets
  `bad_device` on its next auth.
- **Stale devices:** `wristline devices` shows each device's app, scopes and last seen, and flags
  devices unseen for 90 days (also logged at `wristline start`). Nothing is removed automatically.

### 2b. QR pairing (devices with a camera)

- `wristline pair --app <id>` opens the pairing window for that app and, by default for apps
  other than Wristline, shows a QR code. `--qr` shows one for a Wristline watch too; `--no-qr`
  turns it off. The app and the scopes it grants are chosen here, on the Mac.
- The QR holds `wristline://pair?v=1&id=<bridgeId>&addr=<host:port>[,<host:port>]&s=<secret>&exp=<unix s>`,
  where `secret` = base64url (no padding) of 16 random bytes: 22 characters, 128 bits, one-time.
  It never names the app.
- The client pairs with the **unchanged v1 handshake**, using `S` = the ASCII bytes of `secret`
  where a typed code would go. The bridge knows `S`, so it checks the confirm as soon as it
  arrives and finishes pairing with nobody typing. With 128 bits, the offline guessing that a typed
  code allows (SECURITY.md) is out of reach.
- A QR window takes **only the QR secret** by default: if the confirm doesn't match it, the
  connection is failed with `bad_code`, the mismatch counts as a wrong attempt, and the Mac refuses
  a typed code (`/control/pair/attempt` answers `reason: "qr_only"`). This keeps phones that can
  scan off the guessable 8-digit code. Only when the owner asks for both (`wristline pair --app <id>
  --code-too`) does a mismatch leave the connection waiting for the 8-digit code the device shows.
  Plain `wristline pair` (a watch, no QR) is unchanged. Pairing is refused over the relay as before.
- The secret dies with the window: on success, after 3 wrong attempts (typed codes or QR confirms
  that don't match), or after 5 minutes.

### Pairing UX (the code is shown on the WATCH and typed on the MAC)

- User runs `wristline pair` on the Mac. It opens a pairing window (5 minutes) and prints
  "Open Wristline on your watch, pick this Mac, then type the code it shows:".
- Watch generates the 8-digit code with a CSPRNG, shows it as `4821 7730`, connects in `pair` mode
  and sends `hello` then `confirm` immediately.
- The bridge holds the pair connection (no reply to confirm yet) until the user types the code in
  the terminal, then derives keys with the typed code and verifies the watch's confirm.
- Outside a pairing window, pair-mode hellos get `{"t":"error","code":"not_pairing"}`.
- 3 wrong codes in one window close the window. A code is single use.
- Passive sniffers learn nothing (ECDH). An active attacker gets one online guess per attempt,
  capped at 3 per window, against a 10^8 code space.

## 3. Encrypted frames

- WebSocket BINARY frame = `nonce(12) || AES-256-GCM ciphertext || tag(16)`, no AAD.
- nonce = 4-byte direction prefix (`00 00 00 01` watch->bridge, `00 00 00 02` bridge->watch)
  || 8-byte big-endian counter, starting at 0 for each direction, +1 per frame.
- Receiver rejects any frame whose counter is not exactly last+1 (close connection).
- Plaintext = UTF-8 JSON object with a `"t"` type field. Requests that expect a response carry
  `"id"` (string); the response echoes it.
- Keepalive: watch sends `ping` every 20 s; bridge answers `pong`. Either side closes after 60 s silence.

## 4. Messages (inside encryption)

### Watch -> bridge
| t | fields | reply |
|---|---|---|
| `ping` | `id` | `pong` |
| `sessions.list` | `id` | `sessions` |
| `session.subscribe` | `id, sessionId` | `session.snapshot`, then `session.event` stream |
| `session.unsubscribe` | `sessionId` | none |
| `prompt.send` | `id, sessionId, text` | `ack {id, ok, via:"tmux"|"sdk", error?}` |
| `session.interrupt` | `id, sessionId` | `ack` (sends Esc via tmux; `ok:false` if not tmux) |
| `permission.respond` | `id, requestId, decision:"allow"|"deny", message?` | `ack` |
| `stt.start` | `id, streamId, sampleRate:16000, encoding:"linear16", channels:1, language?` | `ack` |
| `stt.audio` | `streamId, data:<b64 PCM16LE>` (~100 ms chunks) | none |
| `stt.stop` | `streamId` | final `stt.result` then `stt.end` |
| `accounts.list` | `id` | `accounts` |
| `account.switch` | `id, accountId, move?: sessionId[]` | `ack {id, ok, error?, moved: [{sessionId, ok, error?}]}` |
| `device.unpair` | `id` | `device.unpaired {id, ok}`, then the bridge forgets the device and closes (section 2a) |

### Bridge -> watch
| t | fields |
|---|---|
| `pong` | `id` |
| `sessions` | `id, sessions: Session[]` |
| `session.snapshot` | `id, session: Session, events: Event[]` (last 50, oldest first) |
| `session.event` | `sessionId, event: Event` |
| `session.updated` | `session: Session` (broadcast to every client on any change; drives list + tile) |
| `session.removed` | `sessionId` |
| `permission.request` | `requestId, sessionId, sessionName, tool, summary, detail, expiresAt` (broadcast; watch vibrates) |
| `permission.resolved` | `requestId, decision:"allow"|"deny"|"timeout", by:"watch"|"terminal"|"timeout"` |
| `ack` | `id, ok, via?, error?` |
| `stt.result` | `streamId, text, isFinal` |
| `stt.end` | `streamId` |
| `accounts` | `id, accounts: Account[], activeId` |
| `accounts.updated` | `accounts: Account[], activeId` (broadcast on any change) |
| `account.alert` | `accountId, label, window:"five_hour"|"seven_day", level:80|95|100, pct, resetsAt, suggest:{id,label}|null` (broadcast) |
| `relay` | `url: string|null` (sent right after auth and whenever it changes; the watch saves it and uses it when the Mac can't be reached directly, see docs/RELAY.md. `null` = no relay) |
| `error` | `code, message, id?` |

### Session
```json
{
  "id": "claude session_id",
  "name": "demo-api",            // basename of cwd unless the user renamed it
  "cwd": "/Users/k/code/demo-api",
  "branch": "feat/auth",           // git branch if known, else null
  "status": "working" | "needs_permission" | "waiting_input" | "idle" | "ended",
  "startedAt": 1766216400000,       // epoch ms
  "lastActivityAt": 1766217000000,
  "activity": "Running npm test",  // one line, <= 60 chars, what it is doing right now
  "lastMessage": "Tests pass. I'll commit next.",  // last assistant text, <= 280 chars
  "todos": [{"content":"Add login route","status":"completed"|"in_progress"|"pending"}],
  "pendingPermissionId": null,
  "controllable": {"tmux": true, "sdk": true},
  "model": "opus",                 // if known
  "account": "main",               // Claude account id it runs on, null if unknown
  "limited": false                 // the last turn was stopped by a usage limit
}
```

### Account
```json
{
  "id": "work-2",                   // "main" is ~/.claude
  "label": "Work 2",
  "email": "k@example.com",         // from Claude Code's config file, null if unknown
  "active": true,                   // new sessions start on it
  "loggedIn": true,
  "fiveHour": {"pct": 71.4, "resetsAt": 1766230000000} | null,  // pct 0-100, resetsAt epoch ms
  "sevenDay": {"pct": 40, "resetsAt": 1766700000000} | null,
  "updatedAt": 1766217000000 | null, // last reading
  "limited": false,
  "limitedUntil": null,             // epoch ms when limited
  "sessions": 2                     // open sessions on it
}
```

### Event
```json
{"ts": 1766217000000,
 "kind": "user_prompt"|"assistant_text"|"tool_use"|"tool_result"|"permission"|"todos"|"status"|"notification"|"stop"|"error",
 "text": "<= 500 chars, human readable",
 "tool": "Bash",          // tool events only
 "ok": true}              // tool_result only
```

## 4a. Apps and scopes (hub)

The bridge is a hub that can serve more than one app. Wristline is the built-in app; other apps
(for example a phone app with the example id `ledgerline`) can be added to the same hub.

- Every paired device record belongs to **exactly one app** and holds an explicit list of that
  app's **scopes**: `{deviceId, deviceName, deviceSecret, app, scopes, pairedAt, lastSeenAt}`.
- Records written before apps existed have no `app`: the bridge treats them as `app: "wristline"`
  with every Wristline scope and writes that back. Old watches keep working unchanged.
- The bridge checks every message in both directions:
  - **Core messages** work for any authenticated device: inbound `ping`, `device.unpair`,
    `hub.hello`; outbound `pong`, `ack`, `error`, `paired`, `device.unpaired`, `hub.welcome`.
  - `relay` (outbound) is sent only to devices whose app may use the relay (Wristline: yes).
  - Anything else must be a type the device's app declares for that direction **and** match a
    pattern of one of the device's scopes. A pattern is an exact type or a prefix ending in `*`.
- Inbound refusals: `{"t":"error","code":"forbidden"|"unknown_type"|"unknown_app","message","id"}`.
  The connection stays open.
- Outbound refusals are silent: the message is simply not sent to that device. The hub's own
  Wristline traffic (`session.*`, `sessions`, `projects`, `permission.*`, `accounts*`, `account.*`)
  goes only to **Wristline devices**, and among them only to those whose scopes cover the type.
  Pending `permission.request`s are replayed after auth only to Wristline devices that hold
  `permissions.answer`.
- A Claude Code permission prompt waits for an answer only if a Wristline device that holds
  `permissions.answer` is connected; otherwise it goes straight to the terminal prompt.
- Wristline's namespaces are reserved: another app's definition may not name, in `inbound`,
  `outbound` or a scope, any type or pattern that could match `session`, `sessions`, `projects`,
  `permission`, `accounts`, `account` or `prompt`, or anything under them (`session.*`, `sess*`,
  `s*`, ...); such a definition is rejected. `stt.*` is a shared hub service, not reserved. So a
  type in those namespaces always means Wristline, whatever apps are installed.

### Wristline scopes

| Scope | Message types |
|---|---|
| `sessions.read` | `sessions.list`, `sessions`, `session.subscribe`, `session.unsubscribe`, `session.snapshot`, `session.event`, `session.updated`, `session.removed`, `session.insight`, `session.history`, `projects.list`, `projects` |
| `sessions.control` | `prompt.send`, `session.interrupt`, `session.create` |
| `permissions.answer` | `permission.respond`, `permission.request`, `permission.resolved` |
| `accounts.read` | `accounts.list`, `accounts`, `accounts.updated`, `account.alert` |
| `accounts.switch` | `account.switch` |
| `voice.stt` | `stt.*` |

`wristline pair` gives a watch every Wristline scope. A device of another app can never receive
`session.*`, `permission.*` or `accounts.*`, and its `permission.respond` is refused.

## 4c. App negotiation (hub.hello / hub.welcome)

The handshake (sections 2-3) stays `v:1` and never mentions apps, so the relay and the test
vectors are unchanged. Neither the mDNS TXT record nor the plaintext `hello` carries app names.
Apps agree on their own protocol version **inside** the encrypted channel:

1. Client -> bridge (core message, any app, no scope needed):
   `{"t":"hub.hello","id","apps":{"<appId>":[min,max]},"features":["..."],"client":{"name","version"}}`
2. Bridge -> client:
   `{"t":"hub.welcome","id","hub":{"version":1,"features":["scopes","revoke","qr-pair","negotiation"]},"app","proto","features","scopes","policy":{"routes":["lan"]|["lan","relay"]}}`
   - `proto` = the highest version in both ranges; `features` = the client's features the app
     supports; `scopes` = what this device may do; `policy.routes` = the routes its app may use now.
- Errors (`{"t":"error","code",...}`):
  - `bad_request`: malformed `apps`, or a second `hub.hello` on the same connection. Socket stays open.
  - `version_mismatch` with `app`, `hub: [min,max]`, `client: [min,max]`, and a message saying
    which side to update. The bridge closes the connection; the device stays paired.
  - `wrong_app`: `apps` doesn't include the app this device was paired for. The credential was
    moved to another app, so the bridge forgets the device and closes.
- Devices of apps other than Wristline must send `hub.hello` before any app message; until then
  app messages get `error{code:"hello_required"}`. Wristline watches that never send it are
  Wristline protocol 1, exactly as before.
- Unknown message types still get `error{code:"unknown_type"}` and the socket stays open, so a new
  client talking to an older bridge sees `unknown_type` for `hub.hello` and falls back.

## 4d. Worker apps and routes

Apps other than Wristline run as separate worker processes that the hub supervises; the hub ↔
worker interface is docs/HUB-WORKER-API.md. On the device side nothing changes beyond section 4c,
except these:

- Every connection has a route: `lan` (the hub's own listener) or `relay`. Apps other than
  Wristline are **LAN-only** unless the owner runs `wristline apps relay <id> on`. A relayed
  connection of a LAN-only app gets `{"t":"error","code":"policy_lan_only"}` right after auth and
  is closed; the `relay` announcement is never sent to that app's devices. Wristline keeps using
  both routes.
- `{"t":"error","code":"app_unavailable"}`: the app's worker is down (restarting or stopped after
  repeated crashes). The connection stays open.
- Apps that list the `stt` service use the hub's speech-to-text messages (`stt.*`, section 4)
  exactly as watches do; the Deepgram key never leaves the Mac.

## 5. Claude Code integration (bridge only)

- Hooks: `wristline install-hooks` adds hook entries to `~/.claude/settings.json`
  (backs up first, prints a diff, asks y/N). Each hook runs `claude-watch hook <Event>` which reads
  the hook JSON on stdin, adds `$TMUX_PANE` if set, POSTs it to `127.0.0.1:47822/hook`, and exits 0
  fast if the bridge is down so Claude Code is never slowed or broken.
- Rich progress comes from tailing the session's `transcript_path` JSONL.
- Permission approval from the watch goes through the permission hook: the hook call blocks
  (up to a timeout, default 120 s) waiting for the watch's decision, and falls back to the normal
  terminal prompt on timeout or when no watch is connected.
- Sending prompts:
  - `tmux`: if the session runs inside tmux (hook payload has TMUX_PANE), use
    `tmux send-keys -t <pane> -l <text>` then `Enter`. `wristline run [args]` is a wrapper that
    starts `claude` inside a new tmux session so every session is steerable.
  - `sdk`: otherwise, for an idle or ended session, resume it headless with the Claude Agent SDK
    (`resume: sessionId`), routing `canUseTool` to the watch as `permission.request`.
- Deepgram: the API key lives only on the Mac (`DEEPGRAM_API_KEY` env or macOS Keychain item
  `claude-watch-deepgram`). The bridge opens `wss://api.deepgram.com/v1/listen` per `stt.start`
  with `encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true&model=nova-3`
  and relays results as `stt.result`.

### 5a. Private sessions

Some Claude Code sessions must never reach a watch (for example an app's own assistant running
under its own `CLAUDE_CONFIG_DIR`). A session is **private** if any of these holds:

- its `CLAUDE_CONFIG_DIR` is listed (`wristline private add-config <dir>`) or is under a listed one;
- its working directory is listed (`wristline private add <dir>`) or is under a listed one;
- its working directory, or any folder above it, contains a `.wristline-private` file
  (`wristline private mark <dir>`);
- its config dir or working directory is under `~/.claude-watch/apps/`, the worker apps' data
  folder (each worker gets `WRISTLINE_APP_DATA=~/.claude-watch/apps/<id>`, mode 0700);
- its transcript is under a private config dir.

Paths are compared after resolving symlinks (case-insensitively on macOS). The list lives in
`~/.claude-watch/private.json` (0600): `{"configDirs": [...], "dirs": [...]}`.

What happens to a private session:

- `claude-watch hook <Event>` sends nothing and prints nothing, so Claude Code behaves as if
  Wristline weren't installed (permission prompts go to the terminal at once).
- The bridge checks again on every hook it receives and ignores private ones (defence in depth).
- Discovery skips transcripts under private config dirs and transcripts whose first `cwd` is
  private, and pid files whose `cwd` is private.
- Changing the list (`wristline private ...`) removes sessions it now covers from the bridge;
  watches get `session.removed`.
- Runs with `CLAUDE_WATCH_INTERNAL=1` (the bridge's own helpers, and every worker app) were
  already ignored by the hook client and still are.

