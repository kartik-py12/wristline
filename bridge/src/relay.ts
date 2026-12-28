/**
 * The bridge's side of the optional relay (docs/RELAY.md): keep a control socket to the relay that
 * lists one host key per paired watch, and when a watch joins, open a data socket for it and hand
 * that socket to the normal WatchConnection, exactly as if the watch had connected directly.
 */
import crypto from "node:crypto";
import WebSocket from "ws";
import { hkdf } from "./crypto.js";
import { log } from "./log.js";
import type { PairedDevice } from "./state.js";

const RELAY_SALT = Buffer.from("wristline relay v1", "ascii");

/** hostKey = HKDF-SHA256(deviceSecret, "wristline relay v1", "host " + deviceId). Hex. */
export function relayHostKey(dev: Pick<PairedDevice, "deviceId" | "deviceSecret">): string {
  return hkdf(Buffer.from(dev.deviceSecret, "base64"), RELAY_SALT, `host ${dev.deviceId}`).toString("hex");
}

/** room = hex(SHA-256(hostKey)): the only thing the watch shows the relay. */
export function relayRoom(hostKeyHex: string): string {
  return crypto.createHash("sha256").update(Buffer.from(hostKeyHex, "hex")).digest("hex");
}

/**
 * Returns null if [url] is acceptable as a relay, otherwise a reason. wss:// anywhere; plain ws://
 * only to loopback, private, link-local or Tailscale addresses (the same rule the watch uses for
 * direct connections), because the relay is often on the public internet.
 */
export function checkRelayUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "Not a URL. Use something like wss://relay.example.com";
  }
  if (u.protocol === "wss:") return u.search || u.hash ? "Leave out ? and # parts" : null;
  if (u.protocol !== "ws:") return "Use a wss:// address";
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  const local =
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".ts.net") ||
    h === "::1" ||
    /^f[cd]/.test(h) ||
    /^fe80:/.test(h) ||
    (!!v4 &&
      (v4[1] === "127" ||
        v4[1] === "10" ||
        (v4[1] === "192" && v4[2] === "168") ||
        (v4[1] === "172" && +v4[2] >= 16 && +v4[2] <= 31) ||
        (v4[1] === "169" && v4[2] === "254") ||
        (v4[1] === "100" && +v4[2] >= 64 && +v4[2] <= 127)));
  if (!local) return "Plain ws:// is only allowed to local or Tailscale addresses. Use wss://";
  return u.search || u.hash ? "Leave out ? and # parts" : null;
}

export type RelayState = "off" | "connecting" | "online" | "error";

export interface RelayLinkOptions {
  url: string;
  devices: () => PairedDevice[];
  /** A watch arrived through the relay: treat [ws] like a direct connection from [label]. */
  onSocket: (ws: WebSocket, label: string) => void;
  backoffMaxMs?: number;
}

export class RelayLink {
  state: RelayState = "connecting";
  lastError: string | null = null;
  onlineSince: number | null = null;
  private control: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private retry: NodeJS.Timeout | null = null;
  private keyByRoom = new Map<string, string>();

  constructor(private o: RelayLinkOptions) {}

  get url(): string {
    return this.o.url;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    try {
      this.control?.close(1000, "bridge stopping");
    } catch {
      /* ignore */
    }
    this.control = null;
    this.state = "off";
  }

  /** Paired watches changed: send the relay the new list of host keys. */
  updateKeys(): void {
    if (this.control?.readyState === WebSocket.OPEN) this.sendKeys(this.control);
  }

  private base(): string {
    return this.o.url.replace(/\/+$/, "");
  }

  private sendKeys(ws: WebSocket): void {
    this.keyByRoom.clear();
    const keys = this.o.devices().map(relayHostKey);
    for (const k of keys) this.keyByRoom.set(relayRoom(k), k);
    ws.send(JSON.stringify({ t: "host", keys }));
  }

  private connect(): void {
    if (this.stopped) return;
    this.state = "connecting";
    const ws = new WebSocket(`${this.base()}/v1/host`, { handshakeTimeout: 10_000, perMessageDeflate: false });
    this.control = ws;
    ws.on("open", () => this.sendKeys(ws));
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let m: any;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m?.t === "ok") {
        this.attempt = 0;
        this.state = "online";
        this.lastError = null;
        this.onlineSince = Date.now();
        log.info(`Relay: online at ${this.o.url} for ${m.rooms} paired watch(es)`);
      } else if (m?.t === "incoming" && typeof m.conn === "string" && typeof m.room === "string") {
        this.accept(m.conn, m.room);
      }
    });
    ws.on("error", (e) => {
      this.lastError = e.message;
    });
    ws.on("close", (code, reason) => {
      if (this.control !== ws) return;
      this.control = null;
      this.onlineSince = null;
      if (this.stopped) return;
      this.state = "error";
      if (!this.lastError) this.lastError = `closed (${code}) ${reason.toString()}`.trim();
      const wait = Math.min(this.o.backoffMaxMs ?? 60_000, 1000 * 2 ** Math.min(this.attempt++, 6));
      log.warn(`Relay: ${this.lastError}; retrying in ${Math.round(wait / 1000)}s`);
      this.retry = setTimeout(() => this.connect(), wait);
      this.retry.unref?.();
    });
  }

  private accept(conn: string, room: string): void {
    const key = this.keyByRoom.get(room);
    if (!key || !/^[0-9a-f]{32}$/.test(conn)) return;
    const ws = new WebSocket(`${this.base()}/v1/accept/${conn}`, {
      headers: { authorization: `Bearer ${key}` },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 512 * 1024,
    });
    // Hand the socket over inside "open": the watch's hello may arrive right behind the upgrade,
    // and WatchConnection must be listening before the next event.
    ws.once("open", () => this.o.onSocket(ws, `relay:${room.slice(0, 8)}`));
    ws.on("error", (e) => log.debug("relay accept failed:", e.message));
  }
}
