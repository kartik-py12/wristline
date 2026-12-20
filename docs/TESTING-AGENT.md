# Claude Watch: test brief for a Claude Code agent on the Mac

You are testing **Claude Watch** on the owner's MacBook Air. The goal is to find out, with real
Claude Code sessions, whether the Mac bridge can actually supply everything the watch screens
show, and whether the watch app works end to end. Report what works, what doesn't, and why.

Nothing here has run on a real Mac or a real watch yet. Everything was built and tested in a
Linux cloud container with fakes, so expect real bugs. That is the point of this test.

## Ground rules

- Work in a fresh clone of `kartik-py12/claude-watch` (personal GitHub, private), branch
  `claude/watch-app-v1` (PR 1). Never push to `main`. Never push anything to the owner's Kratya
  (company) GitHub account.
- If you fix something, commit it on a NEW branch made from `claude/watch-app-v1`, open it as a
  PR stacked on PR 1 (base = `claude/watch-app-v1`) and label it `v1-fixes`. Keep each fix small
  and say what you saw before and after.
- `claude-watch install-hooks` edits `~/.claude/settings.json`. It backs the file up and shows a
  diff first. Read the diff, then answer y. At the end, ask the owner whether to keep the hooks
  or run `claude-watch uninstall-hooks`.
- Create test sessions in a scratch folder (for example `~/tmp/cw-test-a` and `~/tmp/cw-test-b`,
  each `git init`-ed), not in real work repos.
- Ask the owner before installing anything on the watch, and before any step that costs money
  (Deepgram usage is pay-as-you-go).
- Don't print or log the Deepgram key or the pairing code.

## What exists

```
claude-watch/
  PROTOCOL.md          contract between watch and bridge: read it first
  bridge/              Node 20+ TypeScript, the `claude-watch` CLI (README.md inside)
    test/fake-watch.ts a full watch-side client you can drive from scripts (no watch needed)
  wear/                Wear OS app, Kotlin + Compose for Wear OS (README.md inside)
  docs/INSTALL.md      owner-facing install guide (sideload APK, bridge setup, pairing)
```

- Bridge listens on `0.0.0.0:47821` (WebSocket `/v1`, app-level encryption: P-256 ECDH,
  HKDF-SHA256, AES-256-GCM) and on `127.0.0.1:47822` for Claude Code hooks only.
- mDNS: `_claudewatch._tcp`. Pairing: the watch shows an 8-digit code, you type it in
  `claude-watch pair`.
- Sessions come from Claude Code hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `Notification`, `Stop`, `SessionEnd`) plus tailing each
  session's transcript JSONL in `~/.claude/projects/`.
- Prompts reach a live session only if it runs inside tmux (`claude-watch run`), via
  `tmux send-keys`. Idle or ended sessions can be resumed headless with the Claude Agent SDK.
- Voice: the watch streams 16 kHz PCM to the bridge, which forwards it to Deepgram (key in the
  macOS Keychain item `claude-watch-deepgram` or `DEEPGRAM_API_KEY`).
- CI on PR 1 is green: 50 watch protocol tests, 22 bridge tests, and the debug APK builds.
  The APK is the `claude-watch-debug-apk` artifact on the latest Actions run of PR 1.

## The screens and the data each one needs

The approved design has 8 round screens. For each, check that the bridge really produces the
listed fields from REAL sessions (use the fake watch, see below), and note anything missing,
wrong or stale.

| # | Screen | What it shows | Bridge data it depends on |
|---|---|---|---|
| 1 | Pairing | 8-digit code on watch, "Waiting for your Mac", expiry | pair-mode handshake, `claude-watch pair`, 5-min window, 3 wrong tries |
| 2 | Session list | every session, needs-you first; name, status dot, one-line activity, "4/7" | `sessions` / `session.updated`: `name`, `status`, `activity`, `todos`, `lastActivityAt` |
| 3 | Session detail | to-do progress ring, "Editing LoginScreen.kt", "Task 4 of 7: ...", last assistant message, branch, minutes running | `todos`, `activity`, `lastMessage`, `branch`, `startedAt`, `status` |
| 4 | Activity feed | prompts, file reads, edits with +/- counts, commands with pass/fail, assistant text, to-do list | `session.snapshot` events + live `session.event` (`kind`, `text`, `tool`, `ok`) |
| 5 | Voice prompt | live transcript (interim grey, final white), send | `stt.start/audio/stop` -> `stt.result` (running transcript) -> `stt.end`, then `prompt.send` |
| 6 | Quick replies | "Continue", "Run the tests", typed text | `prompt.send` -> `ack.via` = `tmux` or `sdk` |
| 7 | Approve or deny | "pulse-api wants to run `npm install ws@8`", Bash, cwd, countdown, Allow/Deny | `permission.request` (`tool`, `summary`, `detail`, `expiresAt`), `permission.respond`, `permission.resolved` |
| 8 | Tile | counts: working / needs you / done, top needs-you session | derived from the session list statuses |

## Test plan

Run these in order and record PASS / FAIL / PARTIAL with evidence (command output, a short
excerpt of what the fake watch received) for each.

1. **Setup.** Node 20+, `brew install tmux` if missing, Claude Code installed and logged in.
   In `bridge/`: `npm install`, `npm link`, `claude-watch --help`.
2. **Bridge start.** `claude-watch start` in its own terminal. Check `claude-watch status`,
   that 47822 is bound to 127.0.0.1 only (`lsof -nP -iTCP -sTCP:LISTEN | grep 4782`), and that
   `dns-sd -B _claudewatch._tcp` shows the Mac. Allow the macOS firewall / Local Network prompts
   for node if they appear, and note them.
3. **Pairing (fake watch).** `node dist/test/fake-watch.js pair 127.0.0.1:47821` in one
   terminal, `claude-watch pair` in another, type the code. Then try a wrong code 3 times and
   confirm the window closes. Then `claude-watch devices`.
4. **Hooks.** `claude-watch install-hooks` (read the diff). In Claude Code, `/hooks` should list
   them. If hooks can't find `claude-watch` on PATH, use `--absolute`.
5. **Session list and detail (screens 2, 3, 8).** Start two sessions:
   `cd ~/tmp/cw-test-a && claude-watch run` and plain `claude` in `~/tmp/cw-test-b`. In each,
   ask for a small multi-step task that makes Claude create a to-do list, read files, edit a
   file and run a command (for example: "make a tiny Node project with 3 functions and tests,
   plan it as a todo list first, then run the tests"). Meanwhile run
   `node dist/test/fake-watch.js watch 127.0.0.1:47821` and check: both sessions appear;
   `status` moves working -> waiting_input/idle correctly; `activity` is a sensible one-liner;
   `todos` fill in and update (check which tool current Claude Code uses for to-dos and whether
   the transcript parser picks it up); `lastMessage`, `branch`, `model` are right. Also confirm
   sessions started BEFORE the bridge show up as idle.
6. **Activity feed (screen 4).** From the fake watch output, check every event kind the screen
   needs appears with readable text: user prompt, Read, Edit (with +/- counts if available),
   Bash with pass/fail, assistant text, to-do updates. The transcript format is not a
   documented API; compare `bridge/src/transcript.ts` against a real
   `~/.claude/projects/*/<session>.jsonl` and fix mismatches.
7. **Prompts (screen 6).** Write a short script using the `FakeWatch` class in
   `bridge/test/fake-watch.ts` to send `prompt.send` to the tmux session (expect
   `ack.via: "tmux"` and the text typed into the terminal) and to an idle plain session
   (expect `via: "sdk"` resume). Also try `session.interrupt` on the tmux session. Note any
   case where text lands while Claude is mid-turn or a dialog is open.
8. **Permissions (screen 7).** In a session in default permission mode, trigger a command that
   needs approval. Confirm the fake watch gets `permission.request` with useful `tool`,
   `summary`, `detail`; answer allow, then repeat and answer deny, then repeat and don't
   answer (should fall back to the terminal prompt after the timeout). KEY QUESTION: while the
   `PermissionRequest` hook is waiting, does the terminal still show its own prompt, or is it
   hidden for up to 120 s? Report exactly what happens.
9. **Voice (screen 5), only with the owner's OK.** If a Deepgram key is in the Keychain, use a
   short 16 kHz mono WAV (for example `say -o /tmp/t.wav --data-format=LEI16@16000 "run the
   tests"`), stream it through the fake watch as `stt.audio` chunks, and check interim and
   final `stt.result` then `stt.end`. Without a key, confirm the clear "no Deepgram key" error.
10. **Real watch, only with the owner's OK.** Download the APK artifact from PR 1's latest
    Actions run, follow docs/INSTALL.md section 2 (wireless ADB) to install it, pair it with
    the running bridge, and walk all 8 screens against real sessions. Note layout problems on
    the round screen, missing haptics or notifications, and battery or reconnect issues.

## Report back

One short report with:
- a table of the 10 steps above: PASS / FAIL / PARTIAL and one line of evidence each;
- for each of the 8 screens: can the bridge supply everything it shows today? yes / partly / no,
  and what's missing;
- bugs found, with the fix you made (link the stacked PR) or a proposed fix;
- the answer to the permission-prompt question in step 8;
- anything that needs the owner's decision.
