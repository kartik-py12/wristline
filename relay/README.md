# wristline-relay

Optional, self-hosted relay that lets the Wristline watch reach its Mac from any network. The
Mac and the watch both dial out to it, it joins their sockets, and it only ever sees frames that
are already end-to-end encrypted. Design, security notes and setup: [docs/RELAY.md](../docs/RELAY.md).

```bash
npm install && npm run build
PORT=8080 node dist/src/main.js      # or: docker build -t wristline-relay . && docker run -p 8080:8080 wristline-relay
npm test
```

| Env | Default | |
|---|---|---|
| `PORT` | 8080 | |
| `HOST` | 0.0.0.0 | |
| `TRUST_PROXY` | off | `1` to take the client IP from `X-Forwarded-For` (only behind your own proxy) |

Health check: `GET /healthz`.
