/**
 * Protocol crypto (PROTOCOL.md sections 2 and 3). node:crypto only.
 */
import crypto from "node:crypto";

export const PUB_LEN = 65;
export const NONCE_LEN = 16;

export const DIR_W2B = Buffer.from([0, 0, 0, 1]);
export const DIR_B2W = Buffer.from([0, 0, 0, 2]);

export interface Keys {
  k_w2b: Buffer;
  k_b2w: Buffer;
  c_w: Buffer;
  c_b: Buffer;
  T: Buffer;
}

export function sha256(...parts: Buffer[]): Buffer {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

export function b64(buf: Buffer): string {
  return buf.toString("base64");
}

/** Strict standard-base64 decode; returns null on malformed input or wrong length. */
export function fromB64(s: unknown, expectLen?: number): Buffer | null {
  if (typeof s !== "string" || s.length > 4096) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  const buf = Buffer.from(s, "base64");
  if (expectLen !== undefined && buf.length !== expectLen) return null;
  return buf;
}

export class EphemeralKey {
  private ecdh = crypto.createECDH("prime256v1");
  readonly pub: Buffer;
  constructor() {
    this.ecdh.generateKeys();
    this.pub = this.ecdh.getPublicKey(); // uncompressed 0x04||X||Y
  }
  /** Z = X coordinate of the shared point. Throws on an invalid peer key. */
  shared(peerPub: Buffer): Buffer {
    if (peerPub.length !== PUB_LEN || peerPub[0] !== 0x04) throw new Error("bad public key");
    return this.ecdh.computeSecret(peerPub);
  }
}

export function transcriptHash(watchPub: Buffer, bridgePub: Buffer, watchNonce: Buffer, bridgeNonce: Buffer): Buffer {
  return sha256(Buffer.from("cw1", "ascii"), watchPub, bridgePub, watchNonce, bridgeNonce);
}

export function hkdf(ikm: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info, "ascii"), 32));
}

export function deriveKeys(Z: Buffer, T: Buffer, S: Buffer): Keys {
  const salt = sha256(S);
  const ikm = Buffer.concat([Z, T]);
  return {
    k_w2b: hkdf(ikm, salt, "cw1 w2b"),
    k_b2w: hkdf(ikm, salt, "cw1 b2w"),
    c_w: hkdf(ikm, salt, "cw1 confirm watch"),
    c_b: hkdf(ikm, salt, "cw1 confirm bridge"),
    T,
  };
}

export function hmac(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * One direction of the encrypted channel. Frame = nonce(12) || ciphertext || tag(16).
 * nonce = 4-byte direction prefix || 8-byte big-endian counter starting at 0.
 */
export class FrameSealer {
  private counter = 0n;
  constructor(private key: Buffer, private dir: Buffer) {}
  seal(plaintext: Buffer): Buffer {
    const nonce = Buffer.alloc(12);
    this.dir.copy(nonce, 0);
    nonce.writeBigUInt64BE(this.counter, 4);
    this.counter += 1n;
    const c = crypto.createCipheriv("aes-256-gcm", this.key, nonce);
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return Buffer.concat([nonce, ct, c.getAuthTag()]);
  }
}

export class FrameOpener {
  private expected = 0n;
  constructor(private key: Buffer, private dir: Buffer) {}
  /** Throws on wrong direction, counter not exactly last+1, or auth failure. */
  open(frame: Buffer): Buffer {
    if (frame.length < 12 + 16) throw new Error("short frame");
    const nonce = frame.subarray(0, 12);
    if (!nonce.subarray(0, 4).equals(this.dir)) throw new Error("bad direction");
    const ctr = nonce.readBigUInt64BE(4);
    if (ctr !== this.expected) throw new Error("bad counter");
    const d = crypto.createDecipheriv("aes-256-gcm", this.key, nonce);
    d.setAuthTag(frame.subarray(frame.length - 16));
    const pt = Buffer.concat([d.update(frame.subarray(12, frame.length - 16)), d.final()]);
    this.expected += 1n;
    return pt;
  }
}
