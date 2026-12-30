# Hub worker API

How to write an app that runs on the Wristline hub as its own process. The hub (the Mac bridge)
keeps the network, pairing, encryption, device records, scopes, relay and Deepgram key. A worker
gets only the decrypted messages of its own app's devices, already scope-checked, and sends
replies the hub checks again.

Status: version 1. Reference implementation: `bridge/src/hub/worker.ts` (supervisor) and
`bridge/src/hub/rpc.ts` (framing). Working example: `bridge/examples/echo-worker/worker.mjs`
(plain Node, no dependencies). Device-side protocol: PROTOCOL.md (handshake 2, QR pairing 2b,
revocation 2a, scopes 4a, negotiation 4c).

In the examples below `notes` is a made-up app id. A real app, say one with the id `ledgerline`,
works the same way.

---

## 1. Model

```
device ──(WebSocket, E2E encrypted, PROTOCOL.md)──► hub core ──(JSON-RPC over stdio)──► worker
         LAN, or the relay if the app allows it      scopes, routes,                    your app
                                                     sizes, app id
```

- A worker is a child process of the hub, one per app. It runs as the same macOS user as the
  hub. That is crash isolation and a narrow interface, **not** a security boundary.
- Each paired device belongs to exactly one app and holds a subset of that app's scopes. The hub
  delivers a device message to a worker only if the device belongs to the worker's app, the
  device holds a scope covering the type, the device negotiated (`hub.hello`), and the connection's
  route (LAN or relay) is allowed for the app.
- Replies go back through the hub, which applies the same checks outbound.

## 2. Install and run

The owner adds a worker on the Mac:

```
wristline apps add <id> <file> [args...]   # .js/.mjs/.cjs run with the hub's Node; anything else runs as is
wristline apps                             # state of each app and worker
wristline apps relay <id> on|off           # allow the relay for this app (off by default)
wristline apps enable|disable <id>
wristline apps restart <id>                # also clears the error state
wristline apps remove <id>
wristline pair --app <id>                  # pair a device for it (QR code, typed code as fallback)
```

This writes `~/.claude-watch/apps.json` (mode 0600):

```json
{"apps":[{"id":"notes","command":"/usr/local/bin/node","args":["/Users/me/code/notes/hub-worker/dist/main.js"],
          "cwd":"/Users/me/code/notes/hub-worker/dist","relay":false,"enabled":true}]}
```

The hub starts every enabled entry when it starts, and again after `apps add|remove|relay|enable`.
Hand edits take effect on the next start or `POST /control/apps/reload`.

### Process environment

The worker gets a minimal environment, not the hub's:

| Variable | Value |
|---|---|
| `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`, `TZ` | copied from the hub if set |
| `WRISTLINE_APP_ID` | the app id from `apps.json` |
| `WRISTLINE_WORKER` | `1` |
| `CLAUDE_WATCH_INTERNAL` | `1` (any `claude` the worker runs is hidden from Wristline's session list) |
| `WRISTLINE_APP_DATA` | `~/.claude-watch/apps/<id>`, created with mode 0700: the app's own data folder. Claude Code sessions whose config dir or working directory is in here are private (PROTOCOL.md 5a). |
| anything in the entry's `env` | as given |

No `CLAUDE_CONFIG_DIR`, API keys or Deepgram key are passed. If the worker runs Claude Code, give
it its own `CLAUDE_CONFIG_DIR` and working directory **inside `WRISTLINE_APP_DATA`** (for example
`$WRISTLINE_APP_DATA/claude` and `$WRISTLINE_APP_DATA/work`), never `~/.claude` or an account
folder. Wristline then never lists those sessions and its hooks ignore them (PROTOCOL.md 5a), on
top of `CLAUDE_WATCH_INTERNAL=1`. An app that keeps data elsewhere can add that folder with
`wristline private add <dir>` or `wristline private add-config <dir>`.

## 3. Framing

- JSON-RPC 2.0 over the worker's **stdin** (hub → worker) and **stdout** (worker → hub).
- One JSON object per line, UTF-8, `\n` terminated. No batches. Lines over 1 MiB are dropped.
- **stdout is only for JSON-RPC.** Write logs to **stderr**: each line goes to the hub log as
  `[<id>] <line>` (cut at 500 chars). Or call `hub.log`.
- Requests have an `id` (number or string) and get exactly one response. Notifications have no
  `id` and get none.
- Both sides send requests. The hub's request ids are numbers.

Error codes:

| Code | Meaning |
|---|---|
| -32700 / -32600 / -32601 / -32602 / -32603 | JSON-RPC parse error / invalid request / method not found / invalid params / internal error |
| -32001 | not registered: call `hub.register` first |
| -32002 | forbidden: the type is reserved, outside the app's outbound list, or not covered by the device's scopes |
| -32003 | not connected: no such connection of this app (it may have just closed) |
| -32004 | timeout |

## 4. Lifecycle

```
spawn ──► starting ──hub.register ok──► running ──exit/kill──► backoff ──delay──► starting
             │                            │                       │
             └─ no register in 10 s ──────┴─ 3 failed health ─────┘  5 crashes in 10 min ──► error
                                          stop ──► app.shutdown ──► (5 s) SIGTERM ──► (2 s) SIGKILL ──► stopped
```

1. **Start.** The hub spawns `command args` in `cwd` with the environment above.
2. **Register.** The worker's first call must be `hub.register`, within **10 s**, or it is
   killed. A refused register (wrong id, invalid definition) also kills it.
3. **Running.** Right after a successful register the hub sends `app.connected` for every device
   of the app that is already connected and negotiated.
4. **Health.** Every **15 s** the hub sends `app.health`; answer within **5 s**. After **3**
   failures in a row the worker is killed. Answering `{"ok": false}` counts as a failure.
5. **Crash and restart.** Any exit that the hub didn't ask for is a crash. Restart delay doubles:
   1 s, 2 s, 4 s ... up to 60 s. **5 crashes within 10 minutes** put the app in state `error` and
   the hub stops restarting it until `wristline apps restart <id>` or the next hub start.
6. **Stop.** On hub shutdown, `apps remove|disable`, or a config change: `app.shutdown`; exit
   within 5 s, or SIGTERM, then SIGKILL 2 s later.

While the worker is down, its devices stay connected. Their app messages get
`{"t":"error","code":"app_unavailable"}`. Core messages (ping, unpair, hub.hello) keep working.

States reported by `wristline apps` and `GET /control/apps`: `stopped`, `starting`, `running`,
`backoff`, `error`, with `pid`, `restarts`, `lastError`, `startedAt`, `registeredAt`.

## 5. Worker → hub

### `hub.register` (request, first call)

```json
{"jsonrpc":"2.0","id":1,"method":"hub.register","params":{
  "app":"notes",
  "version":"0.4.0",
  "proto":[1,2],
  "inbound":["notes.*"],
  "outbound":["notes.*"],
  "scopes":{"notes.read":["notes.list","notes.items","notes.changed"],
            "notes.write":["notes.add","notes.added"],
            "voice.stt":["stt.*"]},
  "defaultScopes":["notes.read","notes.write"],
  "routes":{"default":["lan"],"optIn":["relay"]},
  "services":["stt"],
  "features":["tags","drafts"]}}
```

| Field | Rules |
|---|---|
| `app` | Must equal the id in `apps.json`. `^[a-z][a-z0-9-]{1,31}$`, not `wristline`. |
| `proto` | `[min, max]` app protocol versions this worker speaks, integers ≥ 1. |
| `inbound` / `outbound` | Message type patterns devices may send / the worker may send. A pattern is an exact type or a prefix ending in `*` (`notes.*`, `notes.ask*`). Max 200 each. A bare `*` is invalid. |
| `scopes` | 1-50 scope names (`^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)*$`), each a list of patterns. A scope covers types in both directions. |
| `defaultScopes` | Scopes a device gets at `wristline pair --app <id>`. Default: every scope. |
| `routes` | Worker apps are **always LAN-only by default**. Listing `relay` in `default` or `optIn` only makes the relay available as an owner opt-in (`wristline apps relay <id> on`). |
| `services` | Shared hub services: `"stt"` and `"tts"` (section 8). |
| `features` | Feature flags this app version supports, negotiated per device in `hub.welcome`. |
| `version` | Free text, for logs. |

Reserved, refused in `inbound`/`outbound`: `ping`, `pong`, `ack`, `error`, `paired`, `relay`,
`revoke`, `revoked`, `hello`, `confirm`, and everything under `hub.` and `device.`. (`ack` and
`error` may still be **sent** by the worker as replies; see `hub.send`.) Wristline's own types are
reserved too, in `inbound`, `outbound` and scopes: `session`, `sessions`, `projects`, `permission`,
`account`, `accounts` and `prompt`, each with everything under it, and any pattern that could match
them (such as `s*`). `stt.*` stays shared. A register that claims one is refused, and the hub only
ever sends its own Claude Code traffic to Wristline devices.

Result:

```json
{"hub":{"version":1,"features":["scopes","revoke","qr-pair","negotiation"]},
 "app":"notes","relay":false,
 "devices":[{"deviceId":"…","deviceName":"Pixel 9","scopes":["notes.read"],"pairedAt":1766900000000,"lastSeenAt":1766990000000,"conns":["a1b2c3d4e5f6"]}]}
```

`relay` says whether the owner allowed the relay for this app right now.

### `hub.send` (request or notification)

Sends one message to devices of this app.

```json
{"jsonrpc":"2.0","id":7,"method":"hub.send","params":{"conn":"a1b2c3d4e5f6","message":{"t":"notes.items","id":"r9","items":[]}}}
```

Target, exactly one of:
- `conn`: one connection (from `app.connected` / `app.message`). Errors if it's gone (-32003) or if
  the type isn't allowed for that device (-32002).
- `deviceId`: every open, negotiated connection of that device (-32002 if it isn't this app's).
- `broadcast: true`: every open, negotiated connection of this app. Devices whose scopes don't
  cover the type are skipped silently.

`message` must be an object with a string `t`, at most about 511 KB as JSON. It must be in the
app's `outbound` list and covered by the device's scopes, or be `ack` or `error`. The types
`paired`, `relay`, `hub.welcome`, `device.unpaired`, `pong` and `revoked` are always refused.

Result: `{"delivered": <number of connections it went to>}`.

### `hub.close` (request)

`{"conn"|"deviceId"|"broadcast", "code"?}` closes those connections (close code 4000-4999 if
given, else 1000). Result: `{"closed": n}`. The device stays paired; this is not an unpair.

### `hub.devices` (request)

Result: `{"devices": [ …same shape as in the register result… ]}`. Device secrets never leave the hub.

### `hub.log` (request or notification)

`{"level":"info"|"warn"|"error","message":"…"}` writes `[<id>] message` to the hub log.

## 6. Hub → worker

| Method | Kind | Params | Answer |
|---|---|---|---|
| `app.connected` | notification | `{conn, deviceId, deviceName, scopes, proto, features, client:{name,version}, route:"lan"\|"relay"}` | none |
| `app.message` | notification | `{conn, deviceId, message}` | none (reply with `hub.send`) |
| `app.disconnected` | notification | `{conn, deviceId}` | none |
| `app.devicePaired` | notification | `{deviceId, deviceName, scopes, pairedAt, lastSeenAt, conns}` | none |
| `app.deviceRemoved` | notification | `{deviceId}` (unpaired on the device, revoked on the Mac, or a wrong-app credential) | none |
| `app.health` | request | `{}` | `{"ok": true, …anything}` within 5 s |
| `app.shutdown` | request | `{}` | `{"ok": true}`, then exit within 5 s |

- `app.connected` is sent when a device **finishes `hub.hello`** (so `proto` and `features` are
  known), and again for every such connection right after each `hub.register`.
- `app.message` is sent only for messages that passed every check. `message` is the device's
  decrypted object as sent, including its `id` if it had one; echo that `id` in your reply so
  the device can match it.
- A connection id (`conn`) is opaque and lives as long as one WebSocket. One device can have more
  than one connection at a time (for example while reconnecting).

## 7. Envelopes on the device side

What a device of your app sees, inside the encrypted channel (PROTOCOL.md 4c):

```
device → hub   {"t":"hub.hello","id":"h1","apps":{"notes":[1,2]},"features":["tags"],"client":{"name":"Notes phone","version":"0.4.0"}}
hub → device   {"t":"hub.welcome","id":"h1","hub":{"version":1,"features":[…]},"app":"notes","proto":2,"features":["tags"],"scopes":["notes.read"],"policy":{"routes":["lan"]}}
device → hub   {"t":"notes.list","id":"r9"}                      → app.message to the worker
worker → hub   hub.send {conn, message:{"t":"notes.items","id":"r9","items":[…]}}
hub → device   {"t":"notes.items","id":"r9","items":[…]}
```

Errors a device can get from the hub for app traffic, all as `{"t":"error","code","message","id"}`
with the socket left open unless noted:

| Code | When |
|---|---|
| `hello_required` | App message before `hub.hello` |
| `unknown_type` | Type not in the app's `inbound` list (or not an app type at all) |
| `forbidden` | Device lacks a scope that covers the type |
| `unknown_app` | No worker for this app has registered since the hub started |
| `app_unavailable` | The worker is down (restarting or in error) |
| `policy_lan_only` | Connection came through the relay and the app is LAN-only; the hub closes it right after auth |
| `version_mismatch` | From `hub.hello`; the hub closes |
| `wrong_app` | From `hub.hello`; the hub forgets the device and closes |

## 8. Shared services: speech to text, text to speech

If `services` includes `"stt"`, devices that hold a scope covering `stt.*` can use the hub's
Deepgram streaming exactly like Wristline watches (`stt.start`, `stt.audio`, `stt.stop` →
`ack`, `stt.result`, `stt.end`; PROTOCOL.md section 4). The hub handles these itself; they never
reach the worker, and the Deepgram key never leaves the Mac. Put `stt.*` in both `inbound` and
`outbound` and in a scope (for example `voice.stt`).

If `services` includes `"tts"`, the hub also speaks text for the app's devices, with the same key:

| Message | Direction | Fields |
|---|---|---|
| `tts.start` | device → hub | `id, streamId, text` (up to 2,000 characters), `voice?` (a Deepgram Flux voice) → `ack` |
| `tts.audio` | hub → device | `streamId, seq, sampleRate:24000, data:<b64 PCM16LE mono>`, sent as it is made |
| `tts.end` | hub → device | `streamId, error?` |
| `tts.stop` | device → hub | `streamId`; no more messages follow |

A new `tts.start` replaces the text being spoken. The default voice is `flux-arjun-hi`;
`CLAUDE_WATCH_TTS_VOICE` changes it. A hub without this service refuses a register that lists
`"tts"`, so update the hub before the worker.

## 9. Routes and the relay

- Every connection is either `lan` (it reached the hub's own listener) or `relay`.
- Worker apps allow `lan` only, until the owner runs `wristline apps relay <id> on` (the app must
  list `relay` in its routes). The hub then also tells the app's LAN-connected devices the relay
  URL (`{"t":"relay","url"}`), as it does for watches.
- With the relay off: a relayed connection of the app is closed right after auth with
  `policy_lan_only`, and nothing but core messages is delivered to it. Turning the relay off
  closes the app's relayed connections. Revoke tokens (PROTOCOL.md 2a) still work through the
  relay.
- Either way the relay sees only ciphertext, timing, sizes and room ids.

## 10. Versioning

- `hub.version` (in the register result and `hub.welcome`) changes only additively. Ignore unknown
  fields and unknown hub methods' notifications.
- Your app protocol is yours: devices send `[min, max]`, the hub picks the highest version in both
  ranges against your `proto`. Support N and N-1 so phone and worker can be updated separately.
- Unknown hub → worker methods: answer requests with -32601 and ignore notifications.

## 11. Checklist for a new worker

1. Read stdin line by line; write only JSON-RPC to stdout; log to stderr.
2. Call `hub.register` first; exit non-zero if it's refused.
3. Answer `app.health` quickly, from the same loop that does the work (so a stuck worker fails it).
4. Handle `app.shutdown`: flush, answer, exit.
5. Keep per-connection state keyed by `conn`; drop it on `app.disconnected`.
6. Never trust message contents: the device is authenticated and scope-checked, but its fields are
   input. Validate them.
7. Test against the real hub: put your worker in a temp `apps.json` and start a test bridge, as in
   `bridge/test/worker.test.ts`.
