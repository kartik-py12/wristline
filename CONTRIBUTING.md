# Contributing

Thanks for wanting to help. This project has two halves that talk over one protocol:

- `bridge/`: the Mac bridge, a TypeScript CLI (`claude-watch`) on Node.js 20+.
- `wear/`: the Wear OS app (Kotlin, Compose for Wear OS), with a pure Kotlin/JVM `protocol` module.
- `PROTOCOL.md`: the contract both sides follow.

## Dev setup

### Bridge (Mac or Linux)

```bash
cd bridge
npm install          # installs deps and builds dist/
npm run build        # rebuild after changes
npm test             # unit, integration and CLI end-to-end tests
```

The tests use `tmux` for the prompt-delivery path (`brew install tmux` or `apt install tmux`). They never touch your real Claude Code sessions.

To poke at a running bridge without a watch, use the fake watch:

```bash
node dist/test/fake-watch.js pair 127.0.0.1:47821    # prints a code for `claude-watch pair`
node dist/test/fake-watch.js watch 127.0.0.1:47821   # lists sessions and prints live messages
```

### Watch app

1. Install Android Studio (it brings a JDK and the Android SDK), open the `wear/` folder and let Gradle sync.
2. Build from the IDE, or from a terminal:

```bash
cd wear
./gradlew :protocol:test         # JVM tests for crypto, handshake, client and state (no Android SDK needed)
./gradlew :app:assembleDebug     # APK in app/build/outputs/apk/debug/
```

To run it on a watch, see [docs/INSTALL.md](docs/INSTALL.md) (wireless ADB).

CI runs the protocol tests, builds the APK and runs the bridge tests on every pull request ([build.yml](.github/workflows/build.yml)).

## Pull requests

- **Keep PRs small** and about one thing. A short description of what changed and why, plus how you tested it, is enough.
- **Protocol changes need tests on both sides.** If you change a message, a field or the handshake, update the bridge tests and the `wear/protocol` tests. For crypto or framing changes, regenerate `wear/protocol/testvectors/vectors.json` with `gen-vectors.mjs`.
- **Keep [PROTOCOL.md](PROTOCOL.md) in sync** with the code in the same PR.
- **Never log secrets**, pairing codes, prompt text or audio.
- Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.
- Match the style of the code around you. No new dependencies without a reason in the PR description.

## Reporting bugs and ideas

Open an issue with the bug report or feature request template. For security problems, don't open a public issue; see [SECURITY.md](SECURITY.md).
