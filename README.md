# Claude Watch

A Wear OS app for the Galaxy Watch7 plus a small Mac bridge, so you can follow and steer your Claude Code sessions from your wrist: pick a session, see its progress and activity, approve or deny permission prompts, and send prompts by voice (Deepgram, proxied through the Mac) or quick replies.

- `bridge/`: the Mac bridge (`claude-watch` CLI, Node 20+). See `bridge/README.md`.
- `wear/`: the Wear OS app (Kotlin, Compose for Wear OS). See `wear/README.md`.
- `PROTOCOL.md`: the encrypted watch-to-Mac protocol both sides follow.
- `docs/INSTALL.md`: how to install the APK on the watch, run the bridge and pair.

Every push builds the APK with GitHub Actions; download it from the run's artifacts.
