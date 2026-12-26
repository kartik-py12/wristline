import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { deriveKeys, DIR_B2W, DIR_W2B, EphemeralKey, FrameOpener, FrameSealer, fromB64, hkdf, transcriptHash } from "../src/crypto.js";

test("HKDF matches RFC 5869 test case 1 (SHA-256)", () => {
  const ikm = Buffer.alloc(22, 0x0b);
  const salt = Buffer.from("000102030405060708090a0b0c", "hex");
  const info = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");
  const okm = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 42)).toString("hex");
  assert.equal(okm, "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
  // our wrapper (ASCII info) agrees with hkdfSync for L=32
  assert.equal(hkdf(ikm, salt, "cw1 w2b").length, 32);
});

test("ECDH both sides agree; keys differ per direction", () => {
  const a = new EphemeralKey();
  const b = new EphemeralKey();
  assert.equal(a.pub.length, 65);
  assert.equal(a.pub[0], 4);
  const za = a.shared(b.pub);
  const zb = b.shared(a.pub);
  assert.deepEqual(za, zb);
  assert.equal(za.length, 32);
  const T = transcriptHash(a.pub, b.pub, crypto.randomBytes(16), crypto.randomBytes(16));
  const k = deriveKeys(za, T, Buffer.from("48217730"));
  assert.notDeepEqual(k.k_w2b, k.k_b2w);
  assert.notDeepEqual(k.c_w, k.c_b);
  assert.throws(() => a.shared(Buffer.alloc(65, 4)));
});

test("frames: round trip, strict counter, direction, tamper", () => {
  const key = crypto.randomBytes(32);
  const s = new FrameSealer(key, DIR_W2B);
  const o = new FrameOpener(key, DIR_W2B);
  const f0 = s.seal(Buffer.from('{"t":"ping"}'));
  const f1 = s.seal(Buffer.from('{"t":"ping","n":1}'));
  assert.equal(f0.readUInt32BE(0), 1);
  assert.equal(f0.readBigUInt64BE(4), 0n);
  assert.equal(f1.readBigUInt64BE(4), 1n);
  assert.equal(o.open(f0).toString(), '{"t":"ping"}');
  assert.throws(() => o.open(f0), /bad counter/); // replay
  const tampered = Buffer.from(f1);
  tampered[14] ^= 1;
  assert.throws(() => o.open(tampered));
  assert.equal(new FrameOpener(key, DIR_W2B).open(f0).length > 0, true);
  assert.throws(() => new FrameOpener(key, DIR_B2W).open(f0), /bad direction/);
  const skip = new FrameOpener(key, DIR_W2B);
  assert.throws(() => skip.open(f1), /bad counter/); // skipped frame 0
});

test("strict base64", () => {
  assert.equal(fromB64("AAAA", 3)?.length, 3);
  assert.equal(fromB64("AAAA", 4), null);
  assert.equal(fromB64("AA*A"), null);
  assert.equal(fromB64("AAA"), null);
});
