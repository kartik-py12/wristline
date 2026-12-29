/**
 * One watch WebSocket connection: handshake (PROTOCOL.md section 2) then encrypted frames (section 3).
 */
import crypto from "node:crypto";
import type WebSocket from "ws";
import {
  b64,
  deriveKeys,
  DIR_B2W,
  DIR_W2B,
  EphemeralKey,
  FrameOpener,
  FrameSealer,
  fromB64,
  hmac,
  NONCE_LEN,
  PUB_LEN,
  safeEqual,
  transcriptHash,
} from "./crypto.js";
import { KEEPALIVE_SILENCE_MS, PROTOCOL_VERSION } from "./config.js";
import { log } from "./log.js";
import type { PairedDevice } from "./state.js";
import type { Negotiated } from "./hub/negotiate.js";

export interface ConnectionHost {
  bridgeId: string;
  name: string;
  findDevice(deviceId: string): PairedDevice | undefined;
  pairingOpen(): boolean;
  /** Claim the single pairing slot. False if busy. */
  claimPairSlot(conn: WatchConnection): boolean;
  releasePairSlot(conn: WatchConnection): void;
  /** Called after a successful pairing to persist the device. */
  registerDevice(dev: PairedDevice): void;
  /**
   * A device that was unpaired on its side presents its one-way revoke token (PROTOCOL.md 2a).
   * "revoked" also covers a device the hub no longer knows (revoking is idempotent).
   */
  revokeDevice(deviceId: string, token: Buffer): "revoked" | "bad_token";
  /** App and scopes a device paired in the current window gets (chosen on the Mac). */
  pairGrant(): { app: string; scopes: string[] };
  /** A pairing client's confirm arrived (QR pairing checks it right away; PROTOCOL.md 2b). */
  pairConfirmArrived(conn: WatchConnection): void;
  /** Scope check for one outbound message (hub/apps.ts). Every send goes through it. */
  mayDeliver(conn: WatchConnection, msg: Record<string, unknown>): boolean;
  touchDevice(deviceId: string): void;
  handshakeFailed(ip: string): void;
  authenticated(conn: WatchConnection): void;
  message(conn: WatchConnection, msg: Record<string, any>): void;
  closed(conn: WatchConnection): void;
}

type Phase = "hello" | "confirm" | "pairwait" | "open" | "closed";

export type PairResult = "ok" | "bad_code" | "no_confirm" | "gone";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_HELLO_BYTES = 4096;

export class WatchConnection {
  phase: Phase = "hello";
  mode: "pair" | "auth" | null = null;
  deviceId: string | null = null;
  deviceName = "watch";
  readonly subs = new Set<string>();
  readonly connectedAt = Date.now();
  /** Opaque connection id (what workers address replies to; docs/HUB-WORKER-API.md). */
  readonly connId = crypto.randomBytes(6).toString("hex");
  private lastRecv = Date.now();
  private sealer: FrameSealer | null = null;
  private opener: FrameOpener | null = null;
  private Z: Buffer | null = null;
  private T: Buffer | null = null;
  /** The paired device record once authenticated (or once pairing issued it). */
  device: PairedDevice | null = null;
  /** App protocol agreed in hub.hello / hub.welcome (null until then; PROTOCOL.md 4c). */
  negotiated: Negotiated | null = null;
  private watchMac: Buffer | null = null;
  private confirmWaiters: Array<() => void> = [];
  private hsTimer: NodeJS.Timeout | null;
  private aliveTimer: NodeJS.Timeout | null = null;

  constructor(
    private ws: WebSocket,
    readonly ip: string,
    private host: ConnectionHost,
    /** False for connections that came through the relay: pairing is local-network only. */
    readonly allowPair = true,
  ) {
    this.hsTimer = setTimeout(() => {
      if (this.phase === "hello" || this.phase === "confirm") {
        this.host.handshakeFailed(this.ip);
        this.fail("timeout", "Handshake timed out");
      }
    }, HANDSHAKE_TIMEOUT_MS);
    this.hsTimer.unref?.();
    ws.on("message", (data, isBinary) => this.onData(data as Buffer, isBinary));
    ws.on("close", () => this.onClose());
    ws.on("error", (e) => log.debug("ws error", e.message));
  }

  get isOpen(): boolean {
    return this.phase === "open";
  }

  /** How this socket reached the hub: its own listener ("lan") or the relay. */
  get route(): "lan" | "relay" {
    return this.allowPair ? "lan" : "relay";
  }

  /** Send an encrypted message (no-op unless open, or if the device's scopes don't cover its type). */
  send(msg: Record<string, unknown>): void {
    if (this.phase !== "open" || !this.sealer) return;
    if (!this.host.mayDeliver(this, msg)) return;
    const frame = this.sealer.seal(Buffer.from(JSON.stringify(msg), "utf8"));
    try {
      this.ws.send(frame, { binary: true });
    } catch {
      /* closed */
    }
  }

  close(code = 1000, reason = ""): void {
    try {
      this.ws.close(code, reason.slice(0, 120));
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        this.ws.terminate();
      } catch {
        /* ignore */
      }
    }, 2000).unref?.();
    this.onClose();
  }

  private sendPlain(msg: Record<string, unknown>): void {
    try {
      this.ws.send(JSON.stringify(msg));
    } catch {
      /* ignore */
    }
  }

  private fail(code: string, message: string): void {
    this.sendPlain({ t: "error", code, message });
    this.close(1008, code);
  }

  private onData(data: Buffer, isBinary: boolean): void {
    if (this.phase === "closed") return;
    this.lastRecv = Date.now();
    if (this.phase === "open") {
      if (!isBinary) return this.close(1003, "expected binary");
      let pt: Buffer;
      try {
        pt = this.opener!.open(data);
      } catch (e) {
        log.warn(`closing ${this.label()}: ${(e as Error).message}`);
        return this.close(1008, "bad frame");
      }
      let msg: any;
      try {
        msg = JSON.parse(pt.toString("utf8"));
      } catch {
        return this.close(1007, "bad json");
      }
      if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return this.close(1007, "bad message");
      try {
        this.host.message(this, msg);
      } catch (e) {
        log.error("message handler failed:", (e as Error).message);
      }
      return;
    }
    // Handshake: plaintext JSON text frames only.
    if (isBinary || data.length > MAX_HELLO_BYTES) {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_hello", "Expected a JSON text frame");
    }
    let msg: any;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_hello", "Malformed JSON");
    }
    if (this.phase === "hello" && msg?.t === "hello") return this.onHello(msg);
    if (this.phase === "hello" && msg?.t === "revoke") return this.onRevoke(msg);
    if ((this.phase === "confirm" || this.phase === "pairwait") && msg?.t === "confirm") return this.onConfirm(msg);
    this.host.handshakeFailed(this.ip);
    this.fail("bad_hello", "Unexpected handshake message");
  }

  private onHello(msg: any): void {
    const watchPub = fromB64(msg.pub, PUB_LEN);
    const watchNonce = fromB64(msg.nonce, NONCE_LEN);
    if (msg.v !== PROTOCOL_VERSION) return this.fail("bad_version", `Bridge speaks protocol v${PROTOCOL_VERSION}`);
    if ((msg.mode !== "pair" && msg.mode !== "auth") || !watchPub || !watchNonce || watchPub[0] !== 0x04) {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_hello", "Malformed hello");
    }
    this.mode = msg.mode;
    if (typeof msg.deviceName === "string") this.deviceName = msg.deviceName.replace(/[\u0000-\u001f]/g, "").slice(0, 60) || "watch";

    if (msg.mode === "auth") {
      const dev = typeof msg.deviceId === "string" ? this.host.findDevice(msg.deviceId) : undefined;
      if (!dev) {
        this.host.handshakeFailed(this.ip);
        return this.fail("bad_device", "This watch is not paired with this Mac. Pair again with `wristline pair`.");
      }
      this.device = dev;
    } else {
      if (!this.allowPair) {
        this.host.handshakeFailed(this.ip);
        return this.fail("not_pairing", "Pair on the same Wi-Fi as your Mac. Pairing never goes through the relay.");
      }
      if (!this.host.pairingOpen()) return this.fail("not_pairing", "Run `wristline pair` on the Mac first.");
      if (!this.host.claimPairSlot(this)) return this.fail("not_pairing", "Another watch is pairing right now. Try again shortly.");
    }

    const eph = new EphemeralKey();
    const bridgeNonce = crypto.randomBytes(NONCE_LEN);
    try {
      this.Z = eph.shared(watchPub);
    } catch {
      this.host.handshakeFailed(this.ip);
      if (this.mode === "pair") this.host.releasePairSlot(this);
      return this.fail("bad_hello", "Invalid public key");
    }
    this.T = transcriptHash(watchPub, eph.pub, watchNonce, bridgeNonce);
    this.sendPlain({ t: "hello", v: PROTOCOL_VERSION, bridgeId: this.host.bridgeId, name: this.host.name, pub: b64(eph.pub), nonce: b64(bridgeNonce) });

    if (this.mode === "pair") {
      // Held until the user types the code on the Mac; the pairing window bounds the wait.
      this.phase = "pairwait";
      if (this.hsTimer) clearTimeout(this.hsTimer);
      this.hsTimer = null;
    } else {
      this.phase = "confirm";
    }
  }

  /** First frame `revoke`: delete the record if the token matches, answer `revoked`, close. Allowed over the relay too. */
  private onRevoke(msg: any): void {
    const token = fromB64(msg.token, 32);
    if (msg.v !== PROTOCOL_VERSION || typeof msg.deviceId !== "string" || !msg.deviceId || msg.deviceId.length > 100 || !token) {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_hello", "Malformed revoke");
    }
    if (this.host.revokeDevice(msg.deviceId, token) === "bad_token") {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_token", "That revoke token does not match this device");
    }
    this.sendPlain({ t: "revoked", deviceId: msg.deviceId });
    this.close(1000, "revoked");
  }

  private onConfirm(msg: any): void {
    const mac = fromB64(msg.mac, 32);
    if (!mac) {
      this.host.handshakeFailed(this.ip);
      return this.fail(this.mode === "pair" ? "bad_code" : "bad_device", "Malformed confirm");
    }
    if (this.mode === "pair") {
      if (this.watchMac) return this.fail("bad_hello", "Duplicate confirm");
      this.watchMac = mac;
      for (const w of this.confirmWaiters.splice(0)) w();
      this.host.pairConfirmArrived(this);
      return;
    }
    // auth
    const secret = fromB64(this.device!.deviceSecret, 32);
    if (!secret) return this.fail("bad_device", "Corrupt device record");
    const keys = deriveKeys(this.Z!, this.T!, secret);
    if (!safeEqual(hmac(keys.c_w, keys.T), mac)) {
      this.host.handshakeFailed(this.ip);
      return this.fail("bad_device", "Device authentication failed. Pair again with `wristline pair`.");
    }
    this.sendPlain({ t: "confirm", mac: b64(hmac(keys.c_b, keys.T)) });
    this.openChannel(keys.k_w2b, keys.k_b2w);
    this.deviceId = this.device!.deviceId;
    this.deviceName = this.device!.deviceName || this.deviceName;
    this.host.touchDevice(this.deviceId);
    this.host.authenticated(this);
  }

  /** Called by the pairing flow with the code the user typed in the terminal. Never logs the code. */
  async tryPairingCode(code: string): Promise<PairResult> {
    return this.tryPairingSecret(Buffer.from(code, "ascii"));
  }

  /**
   * Checks the client's confirm against pairing secret [S] (typed code or QR secret, as ASCII) and
   * completes pairing if it matches. On a mismatch the connection is failed with bad_code, unless
   * [keepOnMismatch] (a QR check that didn't match may still be followed by a typed code).
   */
  async tryPairingSecret(S: Buffer, keepOnMismatch = false): Promise<PairResult> {
    if (this.phase !== "pairwait") return "gone";
    if (!this.watchMac) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        this.confirmWaiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
      if (this.phase !== "pairwait") return "gone";
      if (!this.watchMac) return "no_confirm";
    }
    const keys = deriveKeys(this.Z!, this.T!, S);
    if (!safeEqual(hmac(keys.c_w, keys.T), this.watchMac)) {
      if (!keepOnMismatch) this.fail("bad_code", "The code typed on the Mac did not match.");
      return "bad_code";
    }
    this.sendPlain({ t: "confirm", mac: b64(hmac(keys.c_b, keys.T)) });
    this.openChannel(keys.k_w2b, keys.k_b2w);
    const grant = this.host.pairGrant();
    const dev: PairedDevice = {
      deviceId: crypto.randomUUID(),
      deviceName: this.deviceName,
      deviceSecret: b64(crypto.randomBytes(32)),
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
      app: grant.app,
      scopes: [...grant.scopes],
    };
    this.host.registerDevice(dev);
    this.device = dev;
    this.deviceId = dev.deviceId;
    this.send({ t: "paired", deviceId: dev.deviceId, deviceSecret: dev.deviceSecret, bridgeId: this.host.bridgeId, name: this.host.name });
    this.host.releasePairSlot(this);
    this.host.authenticated(this);
    return "ok";
  }

  /** Pairing window closed while this connection was waiting. */
  pairWindowClosed(): void {
    if (this.phase === "pairwait") this.fail("not_pairing", "The pairing window on the Mac closed.");
  }

  private openChannel(kW2b: Buffer, kB2w: Buffer): void {
    this.opener = new FrameOpener(kW2b, DIR_W2B);
    this.sealer = new FrameSealer(kB2w, DIR_B2W);
    this.Z = null;
    this.phase = "open";
    if (this.hsTimer) clearTimeout(this.hsTimer);
    this.hsTimer = null;
    this.lastRecv = Date.now();
    this.aliveTimer = setInterval(() => {
      if (Date.now() - this.lastRecv > KEEPALIVE_SILENCE_MS) {
        log.info(`${this.label()} silent for 60 s; closing`);
        this.close(1001, "keepalive timeout");
      }
    }, 5_000);
    this.aliveTimer.unref?.();
  }

  label(): string {
    return `${this.deviceName} (${this.ip})`;
  }

  private onClose(): void {
    if (this.phase === "closed") return;
    const wasPairing = this.phase === "pairwait" || this.phase === "hello";
    this.phase = "closed";
    if (this.hsTimer) clearTimeout(this.hsTimer);
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    for (const w of this.confirmWaiters.splice(0)) w();
    if (wasPairing) this.host.releasePairSlot(this);
    this.host.closed(this);
  }
}
