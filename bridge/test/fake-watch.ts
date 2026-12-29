/**
 * Fake watch: an independent implementation of the WATCH side of PROTOCOL.md (handshake + frames).
 * Deliberately does not import ../src/crypto so it checks interoperability, not self-consistency.
 * HKDF is implemented by hand from RFC 5869 with HMAC-SHA256.
 *
 * Library use: see test/*.test.ts.
 * CLI use (against a running bridge):
 *   node dist/test/fake-watch.js pair 127.0.0.1:47821     # prints a code; type it into `claude-watch pair`
 *   node dist/test/fake-watch.js watch 127.0.0.1:47821    # auth with saved creds, list + follow sessions
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

export interface WatchCreds {
  deviceId: string;
  deviceSecret: string;
  bridgeId: string;
  name: string;
}

type Msg = Record<string, any>;

function H(...parts: Buffer[]): Buffer {
  const h = crypto.createHash("sha256");
  parts.forEach((p) => h.update(p));
  return h.digest();
}

function mac(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

/** RFC 5869 HKDF-SHA256, L = 32 (one block). */
function hkdf32(salt: Buffer, ikm: Buffer, info: string): Buffer {
  const prk = mac(salt, ikm);
  return mac(prk, Buffer.concat([Buffer.from(info, "ascii"), Buffer.from([1])]));
}

export function generateCode(): string {
  return String(crypto.randomInt(0, 100_000_000)).padStart(8, "0");
}

export class HandshakeError extends Error {
  constructor(public code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

export class FakeWatch {
  ws!: WebSocket;
  inbox: Msg[] = [];
  closed = false;
  closeCode = 0;
  creds: WatchCreds | null = null;
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  private kw2b!: Buffer;
  private kb2w!: Buffer;
  private sendCtr = 0n;
  private recvCtr = 0n;
  private nextId = 1;

  private constructor(private url: string) {}

  /** Pair mode. `beforeConfirm` lets a test act between the bridge hello and the watch confirm. */
  static async pair(url: string, code: string, deviceName = "Galaxy Watch7 (fake)"): Promise<FakeWatch> {
    const w = new FakeWatch(url);
    await w.handshake({ mode: "pair", deviceName }, Buffer.from(code, "ascii"));
    const paired = await w.next((m) => m.t === "paired", 5000);
    w.creds = { deviceId: paired.deviceId, deviceSecret: paired.deviceSecret, bridgeId: paired.bridgeId, name: paired.name };
    return w;
  }

  static async auth(url: string, creds: WatchCreds, deviceName = "Galaxy Watch7 (fake)"): Promise<FakeWatch> {
    const w = new FakeWatch(url);
    await w.handshake({ mode: "auth", deviceId: creds.deviceId, deviceName }, Buffer.from(creds.deviceSecret, "base64"));
    w.creds = creds;
    return w;
  }

  private handshake(hello: Msg, S: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const ecdh = crypto.createECDH("prime256v1");
      ecdh.generateKeys();
      const myPub = ecdh.getPublicKey(); // uncompressed by default
      const myNonce = crypto.randomBytes(16);
      let T: Buffer | null = null;
      let c_b: Buffer | null = null;
      let done = false;
      const fail = (e: Error) => {
        if (!done) {
          done = true;
          reject(e);
        }
      };
      ws.on("open", () => {
        ws.send(JSON.stringify({ t: "hello", v: 1, ...hello, pub: myPub.toString("base64"), nonce: myNonce.toString("base64") }));
      });
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          if (!done) return fail(new Error("binary before handshake done"));
          return this.onFrame(data);
        }
        const m = JSON.parse(data.toString("utf8"));
        if (m.t === "error") return fail(new HandshakeError(m.code, m.message ?? ""));
        if (m.t === "hello" && !T) {
          const bPub = Buffer.from(m.pub, "base64");
          const bNonce = Buffer.from(m.nonce, "base64");
          if (bPub.length !== 65 || bNonce.length !== 16 || !/^[0-9a-f]{8}$/.test(m.bridgeId)) return fail(new Error("bad bridge hello"));
          const Z = ecdh.computeSecret(bPub);
          T = H(Buffer.from("cw1"), myPub, bPub, myNonce, bNonce);
          const salt = H(S);
          const ikm = Buffer.concat([Z, T]);
          this.kw2b = hkdf32(salt, ikm, "cw1 w2b");
          this.kb2w = hkdf32(salt, ikm, "cw1 b2w");
          const c_w = hkdf32(salt, ikm, "cw1 confirm watch");
          c_b = hkdf32(salt, ikm, "cw1 confirm bridge");
          ws.send(JSON.stringify({ t: "confirm", mac: mac(c_w, T).toString("base64") }));
          return;
        }
        if (m.t === "confirm" && T && c_b) {
          const got = Buffer.from(m.mac, "base64");
          const want = mac(c_b, T);
          if (got.length !== 32 || !crypto.timingSafeEqual(got, want)) {
            ws.close();
            return fail(new Error("bridge confirm mismatch"));
          }
          done = true;
          resolve();
          return;
        }
        fail(new Error(`unexpected handshake message ${m.t}`));
      });
      ws.on("close", (code) => {
        this.closed = true;
        this.closeCode = code;
        fail(new Error(`closed during handshake (${code})`));
        for (const w of this.waiters.splice(0)) w.resolve({ t: "__closed__", code });
      });
      ws.on("error", (e) => fail(e));
    });
  }

  private onFrame(frame: Buffer): void {
    const nonce = frame.subarray(0, 12);
    if (nonce.readUInt32BE(0) !== 2) throw new Error("wrong direction from bridge");
    const ctr = nonce.readBigUInt64BE(4);
    if (ctr !== this.recvCtr) {
      this.ws.close();
      throw new Error(`bridge counter ${ctr} != ${this.recvCtr}`);
    }
    this.recvCtr++;
    const d = crypto.createDecipheriv("aes-256-gcm", this.kb2w, nonce);
    d.setAuthTag(frame.subarray(frame.length - 16));
    const pt = Buffer.concat([d.update(frame.subarray(12, frame.length - 16)), d.final()]);
    const m = JSON.parse(pt.toString("utf8"));
    const i = this.waiters.findIndex((w) => w.pred(m));
    if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
    else this.inbox.push(m);
  }

  /** Encrypt one frame (exposed so tests can tamper with counters). */
  seal(m: Msg, counter?: bigint): Buffer {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(1, 0);
    nonce.writeBigUInt64BE(counter ?? this.sendCtr, 4);
    if (counter === undefined) this.sendCtr++;
    const c = crypto.createCipheriv("aes-256-gcm", this.kw2b, nonce);
    const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(m))), c.final()]);
    return Buffer.concat([nonce, ct, c.getAuthTag()]);
  }

  send(m: Msg): void {
    this.ws.send(this.seal(m));
  }

  /** Send a request with a fresh id and wait for the reply carrying it. */
  async request(m: Msg, timeoutMs = 5000): Promise<Msg> {
    const id = `r${this.nextId++}`;
    const p = this.next((x) => x.id === id, timeoutMs);
    this.send({ ...m, id });
    return p;
  }

  /** Next message matching pred (checks already-received messages first). */
  next(pred: (m: Msg) => boolean, timeoutMs = 5000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const k = this.waiters.findIndex((w) => w.resolve === done);
        if (k >= 0) this.waiters.splice(k, 1);
        reject(new Error(`timeout waiting for message (inbox: ${this.inbox.map((m) => m.t).join(",")})`));
      }, timeoutMs);
      const done = (m: Msg) => {
        clearTimeout(t);
        if (m.t === "__closed__") reject(new Error(`connection closed (${m.code})`));
        else resolve(m);
      };
      this.waiters.push({ pred, resolve: done });
    });
  }

  waitClosed(timeoutMs = 5000): Promise<number> {
    if (this.closed) return Promise.resolve(this.closeCode);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("not closed")), timeoutMs);
      this.ws.once("close", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}

// ------------------------------------------------------------------ revoke (PROTOCOL.md 2a)

/** revokeToken = HMAC(HKDF(deviceSecret, salt "wristline revoke v1", info "revoke"), deviceId). Hand-rolled HKDF. */
export function revokeTokenFor(creds: Pick<WatchCreds, "deviceId" | "deviceSecret">): Buffer {
  const key = hkdf32(Buffer.from("wristline revoke v1", "ascii"), Buffer.from(creds.deviceSecret, "base64"), "revoke");
  return mac(key, Buffer.from(creds.deviceId, "ascii"));
}

/** Opens a socket, sends the plaintext `revoke` first frame and resolves with the hub's first reply. */
export function sendRevoke(url: string, deviceId: string, token: Buffer, timeoutMs = 5000): Promise<Msg> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => (ws.terminate(), reject(new Error("no answer to revoke"))), timeoutMs);
    ws.on("open", () => ws.send(JSON.stringify({ t: "revoke", v: 1, deviceId, token: token.toString("base64") })));
    ws.on("message", (d) => {
      clearTimeout(t);
      resolve(JSON.parse(d.toString()));
      ws.close();
    });
    ws.on("error", (e) => (clearTimeout(t), reject(e)));
  });
}

// ------------------------------------------------------------------ CLI

async function cli(): Promise<void> {
  const [cmd, hostport] = process.argv.slice(2);
  if (!cmd || !hostport) {
    console.log("usage: fake-watch pair|watch <host:port>");
    process.exit(1);
  }
  const url = `ws://${hostport}/v1`;
  const credsFile = path.join(os.tmpdir(), "claude-watch-fake-watch.json");
  if (cmd === "pair") {
    const code = generateCode();
    console.log(`Fake watch code: ${code.slice(0, 4)} ${code.slice(4)}  — type it into \`claude-watch pair\``);
    const w = await FakeWatch.pair(url, code);
    fs.writeFileSync(credsFile, JSON.stringify(w.creds), { mode: 0o600 });
    console.log(`Paired with ${w.creds!.name} (${w.creds!.bridgeId}); creds saved to ${credsFile}`);
    w.close();
    return;
  }
  const creds = JSON.parse(fs.readFileSync(credsFile, "utf8")) as WatchCreds;
  const w = await FakeWatch.auth(url, creds);
  setInterval(() => w.send({ t: "ping", id: "keepalive" }), 20_000).unref();
  const r = await w.request({ t: "sessions.list" });
  for (const s of r.sessions) console.log(`${s.status.padEnd(16)} ${s.name}  ${s.activity}  ${s.id}`);
  if (r.sessions[0]) {
    const snap = await w.request({ t: "session.subscribe", sessionId: r.sessions[0].id });
    for (const e of snap.events) console.log(`  [${e.kind}] ${e.text}`);
  }
  for (;;) {
    const m = await w.next(() => true, 3600_000);
    console.log(JSON.stringify(m).slice(0, 300));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  cli().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
