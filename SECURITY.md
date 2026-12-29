# Security policy

## Supported versions

Only the latest release gets security fixes.

| Version | Supported |
|---|---|
| Latest release | Yes |
| Older releases | No |

## Reporting a vulnerability

Please report security problems privately, not in a public issue.

1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability** to open a private security advisory.
3. Describe the problem, how to reproduce it and what an attacker could do with it.

You'll get a reply in the advisory. Please give a reasonable amount of time for a fix before sharing details publicly.

## Scope

In scope:

- The pairing and authentication handshake, the encrypted frames and anything else in [PROTOCOL.md](PROTOCOL.md).
- The Mac bridge (`bridge/`): the watch WebSocket on port 47821, the loopback hook and CLI port 47822, the hooks it installs into Claude Code settings, prompt delivery, and how it stores state and secrets.
- The Wear OS app (`wear/`): key storage, host checks, notifications and permission handling.

Out of scope:

- Problems in Claude Code, the Claude Agent SDK, Deepgram, tmux, macOS or Wear OS themselves (report those to their owners).
- Attacks that need an already unlocked paired watch or an already compromised Mac.
- Exposing port 47821 to the internet against the docs' advice.

## Device scopes

Every paired device belongs to one app (today: Wristline) and holds explicit scopes. The bridge
checks them on every message both ways, so only a device that holds `permissions.answer` sees
permission prompts or can answer them, and only `sessions.read` devices see session text. Records
from before scopes existed are migrated to Wristline with every Wristline scope. The hub's own
Wristline traffic (session text, permission prompts, account alerts) goes only to Wristline devices,
and another app can't declare Wristline's message types, so a second app's devices never see
terminal traffic and a prompt never waits for a device that can't answer it. See PROTOCOL.md
section 4a.

## Revocation

Unpairing on the watch makes the Mac forget it too: right away over the live connection
(`device.unpair`), or later with a one-way revoke token if the Mac can't be reached. The watch
deletes its secret at once; the token it keeps can only delete its own record on the Mac, never
log in. On the Mac, `wristline devices revoke <id>` works whether or not the device is around, and
`wristline devices` flags devices not seen for 90 days. See PROTOCOL.md section 2a.

## Pairing other apps

`wristline pair --app <id>` pairs a device for another app on the same hub, with only that app's
scopes. Devices with a camera pair by scanning a QR code that holds a 128-bit one-time secret, so
the offline code guessing described below doesn't apply to them. A QR window accepts only that
secret: the typed 8-digit code is refused unless the owner runs `wristline pair --app <id>
--code-too`, and a confirm that doesn't match counts toward the 3 wrong attempts. App names never appear in the
mDNS record or the plaintext handshake; the app and its protocol version are agreed inside the
encrypted channel (PROTOCOL.md 2b and 4c).

## Worker apps

Apps added with `wristline apps add` run as separate processes that the hub starts and watches.
They get a minimal environment (no Claude settings, API keys or Deepgram key), only their own
devices' messages after the scope check, and every reply is checked again. They run as your macOS
user, so a worker is as trusted as any program you run: add only code you trust. Worker apps work
on the Mac's own network only unless you allow the relay for them (`wristline apps relay <id> on`).

## Private sessions

Wristline shows every Claude Code session it can see under `~/.claude`, including ones in account
folders that share `projects/` and `settings.json`. Sessions that must stay off the watch can be
made private by folder, by `CLAUDE_CONFIG_DIR`, or with a `.wristline-private` marker file; worker
apps' data under `~/.claude-watch/apps/` is always private. For those, the hook sends nothing and
the bridge doesn't list them. This keeps their text off the watch; it doesn't hide them from other
programs running as you on the Mac. See PROTOCOL.md section 5a.

## Known issues

These are open and tracked; fixes are planned.

- **Pairing code can be guessed offline by an active attacker on the same network.** During the
  5-minute pairing window, someone on your Wi-Fi who poses as your Mac receives the watch's
  confirmation and can try all 10^8 codes offline. Pair on a network you trust. Devices with a
  camera avoid this with QR pairing (`wristline pair --qr`). Planned fix for typed codes: a PAKE
  (CPace or SPAKE2) or a short code compared on both screens.
- **A prompt can reach a shell after Claude exits.** If Claude Code quits in a tmux pane or
  Terminal.app tab that the bridge still treats as live, a prompt sent in the next few seconds is
  typed into the shell. Planned fix: check the pane's foreground process right before typing.
