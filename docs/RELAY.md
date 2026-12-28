# Away from home: the Wristline relay

Wristline works best when the watch and the Mac share a Wi-Fi network. The relay is for every
other case: the watch on LTE or on your phone's Bluetooth link, the Mac at the office, a café
network that blocks device-to-device traffic. It is optional, you run it yourself, and it never
sees anything readable.

## Why a relay

These were the options, judged on: works from any network, keeps the "no server can read your
sessions" promise, how much a user must set up, and how much code it adds to a watch.

| Option | Any network | Server can read traffic | User setup | Verdict |
| --- | --- | --- | --- | --- |
| Same Wi-Fi only (v0.1.0) | No | No server | None | Keep as the fast path |
| Tailscale on both ends | Yes | No | Tailscale account | No Wear OS app exists (tailscale/tailscale#3972); the phone app crashes on watches |
| Embed a userspace Tailscale client in the watch app | Yes | No | Tailscale account | Large Go library in a watch app, battery cost, still needs an account |
| Port-forward or a public tunnel to the bridge | Yes | No | Router or tunnel account | Puts the bridge's pairing port on the internet; quick tunnels change URL every restart |
| WebRTC with STUN and TURN | Yes | No (TURN relays ciphertext) | A signaling server anyway | Heavy native library; phone carriers' NAT often forces TURN, so it ends up as a relay with extra steps |
| **Small relay both sides dial out to** | **Yes** | **No: frames are end-to-end encrypted** | **One URL** | **Chosen** |

The relay wins because the hard part, encryption and authentication, is already done by the
Wristline handshake (PROTOCOL.md sections 2 and 3). A spliced relay connection looks exactly like
a direct WebSocket to both ends, so the protocol, the crypto and the test vectors do not change.

## How it works

```
Mac  ── wss://relay/v1/host            {"t":"host","keys":[hostKey, ...]} ──►  relay
watch ── wss://relay/v1/join/<room> ──► relay ── {"t":"incoming","conn":id,"room":room} ──► Mac
Mac  ── wss://relay/v1/accept/<id>     Authorization: Bearer <hostKey> ──► relay splices the two sockets
watch ◄────────────── normal Wristline handshake and encrypted frames ──────────────► Mac
```

For each paired watch:

```
hostKey = HKDF-SHA256(ikm = deviceSecret, salt = "wristline relay v1", info = "host " + deviceId, L = 32)
room    = hex(SHA-256(hostKey))
```

- The **room** is the only thing a watch shows the relay. It's 256 bits and unguessable.
- The **host key** proves to the relay that a Mac may accept connections for that room. The
  relay checks `SHA-256(hostKey) == room`.
- The **device secret** never leaves the watch and the Mac. HKDF is one-way, so the relay can't
  work it out from the host key.

## What the relay can and can't do

- **Can't read anything.** Every frame after the handshake is AES-256-GCM with keys from a fresh
  ECDH exchange mixed with the device secret.
- **Can't impersonate.** A relay that poses as the Mac (it knows the host key) fails the handshake,
  because the confirm MACs need the device secret. The watch stops with "didn't verify".
- **Can see metadata:** both IP addresses, when you connect, and roughly how much traffic flows.
- **Can refuse service.** It's a relay: if it's down, use Wi-Fi.
- **Pairing never goes through it.** A watch pairs on the local network only. The bridge refuses
  `mode: "pair"` on relayed connections, so the 8-digit code is never exposed to the internet.

## Limits the relay enforces

- 60 joins per minute per client IP; at most 4 watches waiting per room.
- A watch may send 64 KB before its Mac accepts (the hello is about 200 bytes), and waits up to
  10 s for the Mac. Close codes: 4404 Mac not connected, 4408 Mac didn't answer, 4429 too many
  waiting, 1009 too much data.
- A spliced pair with no traffic for 2 minutes is closed (the watch pings every 20 s).
- WebSocket-level pings every 30 s drop dead sockets.

## Running one

The relay is a small Node service in [`relay/`](../relay). Any host that runs a Docker container
or Node 20 and gives you HTTPS works: a small VPS, Fly.io, Railway, Render, a home server behind
Caddy, and so on. It must be reachable over `wss://` (TLS); the bridge refuses plain `ws://`
except to local or Tailscale addresses.

```bash
cd relay
docker build -t wristline-relay .
docker run -p 8080:8080 -e TRUST_PROXY=1 wristline-relay   # put TLS in front, e.g. Caddy or your host's proxy
```

Then on the Mac:

```bash
wristline relay set wss://relay.example.com
wristline relay            # shows whether the bridge is connected to it
```

Already-paired watches learn the relay address the next time they connect on Wi-Fi. From then on
they try the Mac directly first and fall back to the relay when it can't be reached.
