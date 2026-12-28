/**
 * Wristline relay: lets a paired watch reach its Mac when they are not on the same network.
 *
 * Both sides dial OUT to the relay, so it works behind home routers, office Wi-Fi and LTE. The
 * relay only joins two WebSockets together. Everything that crosses it is already end-to-end
 * encrypted by the Wristline handshake (PROTOCOL.md sections 2 and 3), so the relay can't read
 * sessions, prompts or audio, and can't pose as either side. See docs/RELAY.md.
 *
 *   Mac  ── /v1/host (control, lists host keys) ──►  relay  ◄── /v1/join/<room> ──  watch
 *   relay ── {"t":"incoming","conn":id,"room":r} ──► Mac
 *   Mac  ── /v1/accept/<id>  (Authorization: Bearer <host key>) ──► relay, which splices it to the watch
 *
 * room = SHA-256(host key) in hex. A Mac proves it owns a room by showing the host key; a watch only
 * needs the room id. Both are derived from the device secret the watch got at pairing.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";

export interface RelayOptions {
  /** How long a joining watch waits for its Mac to accept. */
  joinTimeoutMs?: number;
  /** Bytes a watch may send before its Mac has accepted (the hello is ~200 bytes). */
  maxBufferBytes?: number;
  /** A spliced pair with no traffic either way for this long is closed (the watch pings every 20 s). */
  idleMs?: number;
  /** How long a new host socket has to send its keys. */
  hostHelloMs?: number;
  maxKeysPerHost?: number;
  maxPendingPerRoom?: number;
  /** Joins allowed per client IP per minute. */
  joinsPerMinute?: number;
  maxPayload?: number;
  /** WebSocket-level ping interval; a socket that misses one pong is dropped. */
  pingMs?: number;
  /** Use X-Forwarded-For for the client IP (only behind a proxy you control). */
  trustProxy?: boolean;
  log?: (msg: string) => void;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export const CLOSE = {
  MAC_OFFLINE: 4404,
  MAC_TIMEOUT: 4408,
  TOO_MANY: 4429,
  OVERFLOW: 1009,
  IDLE: 4000,
} as const;

export function roomFor(hostKeyHex: string): string {
  return crypto.createHash("sha256").update(Buffer.from(hostKeyHex, "hex")).digest("hex");
}

interface Pending {
  id: string;
  room: string;
  watch: WebSocket;
  buffer: Array<{ data: Buffer; binary: boolean }>;
  bytes: number;
  timer: NodeJS.Timeout;
}

interface Alive {
  alive: boolean;
}

export class Relay {
  readonly server: http.Server;
  private wss: WebSocketServer;
  /** room -> the host control socket that serves it */
  private rooms = new Map<string, WebSocket>();
  private hostRooms = new Map<WebSocket, Set<string>>();
  private pending = new Map<string, Pending>();
  private joins = new Map<string, { count: number; resetAt: number }>();
  private pinger: NodeJS.Timeout;
  private o: Required<RelayOptions>;
  readonly stats = { joined: 0, spliced: 0, offline: 0 };

  constructor(opts: RelayOptions = {}) {
    this.o = {
      joinTimeoutMs: 10_000,
      maxBufferBytes: 64 * 1024,
      idleMs: 120_000,
      hostHelloMs: 10_000,
      maxKeysPerHost: 64,
      maxPendingPerRoom: 4,
      joinsPerMinute: 60,
      maxPayload: 1024 * 1024,
      pingMs: 30_000,
      trustProxy: false,
      log: () => undefined,
      ...opts,
    };
    this.wss = new WebSocketServer({ noServer: true, maxPayload: this.o.maxPayload, perMessageDeflate: false });
    this.server = http.createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "/healthz")) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`wristline relay ok\nmacs: ${this.hostRooms.size}\n`);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
    });
    this.server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    this.pinger = setInterval(() => this.pingAll(), this.o.pingMs);
    this.pinger.unref?.();
  }

  listen(port = 8080, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  async close(): Promise<void> {
    clearInterval(this.pinger);
    for (const c of this.wss.clients) c.terminate();
    for (const p of this.pending.values()) clearTimeout(p.timer);
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => {
      this.server.closeAllConnections?.();
      this.server.close(() => r());
    });
  }

  // ------------------------------------------------------------------------------------------

  private clientIp(req: http.IncomingMessage): string {
    if (this.o.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? "?";
  }

  private reject(socket: Duplex, status: number, text: string): void {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://relay");
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1") return this.reject(socket, 404, "Not Found");

    if (parts[1] === "host" && parts.length === 2) {
      return this.wss.handleUpgrade(req, socket, head, (ws) => this.onHost(ws));
    }
    if (parts[1] === "join" && parts.length === 3 && HEX64.test(parts[2])) {
      const ip = this.clientIp(req);
      if (!this.allowJoin(ip)) return this.reject(socket, 429, "Too Many Requests");
      return this.wss.handleUpgrade(req, socket, head, (ws) => this.onJoin(ws, parts[2]));
    }
    if (parts[1] === "accept" && parts.length === 3 && HEX32.test(parts[2])) {
      const p = this.pending.get(parts[2]);
      const auth = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ""));
      if (!p || !auth) return this.reject(socket, 404, "Not Found");
      const want = Buffer.from(p.room, "hex");
      const got = Buffer.from(roomFor(auth[1]), "hex");
      if (!crypto.timingSafeEqual(want, got)) return this.reject(socket, 403, "Forbidden");
      // Claim it before the async upgrade so a second accept can't race in.
      this.pending.delete(p.id);
      clearTimeout(p.timer);
      return this.wss.handleUpgrade(req, socket, head, (mac) => this.splice(p, mac));
    }
    this.reject(socket, 404, "Not Found");
  }

  private allowJoin(ip: string): boolean {
    const now = Date.now();
    let e = this.joins.get(ip);
    if (!e || now >= e.resetAt) {
      e = { count: 0, resetAt: now + 60_000 };
      this.joins.set(ip, e);
      if (this.joins.size > 10_000) for (const [k, v] of this.joins) if (now >= v.resetAt) this.joins.delete(k);
    }
    e.count++;
    return e.count <= this.o.joinsPerMinute;
  }

  private track(ws: WebSocket): void {
    (ws as unknown as Alive).alive = true;
    ws.on("pong", () => ((ws as unknown as Alive).alive = true));
  }

  private pingAll(): void {
    for (const ws of this.wss.clients) {
      const a = ws as unknown as Alive;
      if (!a.alive) {
        ws.terminate();
        continue;
      }
      a.alive = false;
      try {
        ws.ping();
      } catch {
        /* closed */
      }
    }
  }

  // ---------------------------------------------------------------------------------- Mac side

  private onHost(ws: WebSocket): void {
    this.track(ws);
    const hello = setTimeout(() => ws.close(1008, "send your keys"), this.o.hostHelloMs);
    hello.unref?.();
    ws.on("message", (data, isBinary) => {
      if (isBinary) return ws.close(1003, "text only");
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return ws.close(1007, "bad json");
      }
      if (msg?.t !== "host" || !Array.isArray(msg.keys)) return ws.close(1008, "expected host");
      const keys: string[] = msg.keys.filter((k: unknown) => typeof k === "string" && HEX64.test(k));
      if (keys.length !== msg.keys.length || keys.length > this.o.maxKeysPerHost) return ws.close(1008, "bad keys");
      clearTimeout(hello);
      this.setRooms(ws, new Set(keys.map(roomFor)));
      ws.send(JSON.stringify({ t: "ok", rooms: keys.length }));
    });
    ws.on("close", () => {
      clearTimeout(hello);
      this.setRooms(ws, new Set());
      this.hostRooms.delete(ws);
    });
  }

  private setRooms(ws: WebSocket, next: Set<string>): void {
    const prev = this.hostRooms.get(ws) ?? new Set<string>();
    for (const r of prev) if (!next.has(r) && this.rooms.get(r) === ws) this.rooms.delete(r);
    // The newest host for a room wins (the Mac reconnected; its old socket may linger a while).
    for (const r of next) this.rooms.set(r, ws);
    this.hostRooms.set(ws, next);
    if (next.size) this.o.log(`mac online with ${next.size} room(s); ${this.hostRooms.size} mac(s) connected`);
  }

  // -------------------------------------------------------------------------------- watch side

  private onJoin(watch: WebSocket, room: string): void {
    this.track(watch);
    this.stats.joined++;
    const host = this.rooms.get(room);
    if (!host || host.readyState !== WebSocket.OPEN) {
      this.stats.offline++;
      return watch.close(CLOSE.MAC_OFFLINE, "Your Mac is not connected to this relay");
    }
    let waiting = 0;
    for (const p of this.pending.values()) if (p.room === room) waiting++;
    if (waiting >= this.o.maxPendingPerRoom) return watch.close(CLOSE.TOO_MANY, "Too many connections waiting");

    const id = crypto.randomBytes(16).toString("hex");
    const p: Pending = {
      id,
      room,
      watch,
      buffer: [],
      bytes: 0,
      timer: setTimeout(() => {
        if (this.pending.get(id) === p) {
          this.pending.delete(id);
          watch.close(CLOSE.MAC_TIMEOUT, "Your Mac didn't answer");
        }
      }, this.o.joinTimeoutMs),
    };
    p.timer.unref?.();
    this.pending.set(id, p);

    const buffering = (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      p.bytes += buf.length;
      if (p.bytes > this.o.maxBufferBytes) {
        this.dropPending(p);
        return watch.close(CLOSE.OVERFLOW, "Too much data before the Mac answered");
      }
      p.buffer.push({ data: buf, binary: isBinary });
    };
    watch.on("message", buffering);
    (p as Pending & { buffering: typeof buffering }).buffering = buffering;
    watch.on("close", () => this.dropPending(p));

    host.send(JSON.stringify({ t: "incoming", conn: id, room }));
  }

  private dropPending(p: Pending): void {
    clearTimeout(p.timer);
    if (this.pending.get(p.id) === p) this.pending.delete(p.id);
  }

  private splice(p: Pending, mac: WebSocket): void {
    this.track(mac);
    const watch = p.watch;
    const buffering = (p as Pending & { buffering?: (d: RawData, b: boolean) => void }).buffering;
    if (buffering) watch.off("message", buffering);
    if (watch.readyState !== WebSocket.OPEN) return mac.close(1001, "watch left");
    this.stats.spliced++;

    for (const m of p.buffer) mac.send(m.data, { binary: m.binary });
    p.buffer = [];

    let idle: NodeJS.Timeout;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        watch.close(CLOSE.IDLE, "idle");
        mac.close(CLOSE.IDLE, "idle");
      }, this.o.idleMs);
      idle.unref?.();
    };
    touch();
    const pipe = (from: WebSocket, to: WebSocket) => {
      from.on("message", (data, isBinary) => {
        touch();
        if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
      });
      from.on("close", (code, reason) => {
        clearTimeout(idle);
        if (to.readyState === WebSocket.OPEN || to.readyState === WebSocket.CONNECTING) {
          to.close(forwardable(code), reason.toString().slice(0, 120));
        }
      });
      from.on("error", () => undefined);
    };
    pipe(watch, mac);
    pipe(mac, watch);
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

/** Close codes a peer may legally send: 1000, 1001, 1002-1014 minus reserved ones, and 3000-4999. */
function forwardable(code: number): number {
  if (code === 1000 || code === 1001) return code;
  if (code >= 1002 && code <= 1014 && ![1004, 1005, 1006].includes(code)) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1000;
}
