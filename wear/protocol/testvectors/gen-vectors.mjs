// Generates handshake + frame test vectors for PROTOCOL.md v1 with Node's own crypto
// (OpenSSL), an implementation independent of the watch's javax.crypto code.
// Run: node gen-vectors.mjs > vectors.json   (vectors are pasted into HandshakeVectorTest.kt)
import crypto from 'node:crypto';

const hex = (b) => Buffer.from(b).toString('hex');
const b64 = (b) => Buffer.from(b).toString('base64');
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const hkdf = (salt, ikm, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'ascii'), 32));

// RFC 5869 test case 1 sanity check of Node itself.
{
  const okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.alloc(22, 0x0b), Buffer.from('000102030405060708090a0b0c', 'hex'),
    Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 42));
  if (hex(okm) !== '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865') throw new Error('node hkdf mismatch');
}

function vector(name, watchPriv, bridgePriv, watchNonce, bridgeNonce, secret) {
  const w = crypto.createECDH('prime256v1'); w.setPrivateKey(Buffer.from(watchPriv, 'hex'));
  const b = crypto.createECDH('prime256v1'); b.setPrivateKey(Buffer.from(bridgePriv, 'hex'));
  const watchPub = w.getPublicKey(); // 65-byte uncompressed
  const bridgePub = b.getPublicKey();
  const z = w.computeSecret(bridgePub);
  if (hex(z) !== hex(b.computeSecret(watchPub))) throw new Error('ecdh mismatch');
  const wn = Buffer.from(watchNonce, 'hex'), bn = Buffer.from(bridgeNonce, 'hex');
  const t = sha256(Buffer.from('cw1', 'ascii'), watchPub, bridgePub, wn, bn);
  const salt = sha256(secret);
  const ikm = Buffer.concat([z, t]);
  const k_w2b = hkdf(salt, ikm, 'cw1 w2b');
  const k_b2w = hkdf(salt, ikm, 'cw1 b2w');
  const c_w = hkdf(salt, ikm, 'cw1 confirm watch');
  const c_b = hkdf(salt, ikm, 'cw1 confirm bridge');
  const frame = (key, prefix, counter, text) => {
    const nonce = Buffer.alloc(12); nonce.writeUInt32BE(prefix, 0); nonce.writeBigUInt64BE(BigInt(counter), 4);
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final()]);
    return { counter, plaintext: text, frameHex: hex(Buffer.concat([nonce, ct, c.getAuthTag()])) };
  };
  return {
    name, watchPriv, bridgePriv, watchPub: hex(watchPub), bridgePub: hex(bridgePub), watchNonce, bridgeNonce,
    secretHex: hex(secret), z: hex(z), t: hex(t),
    k_w2b: hex(k_w2b), k_b2w: hex(k_b2w), c_w: hex(c_w), c_b: hex(c_b),
    confirmWatch: b64(hmac(c_w, t)), confirmBridge: b64(hmac(c_b, t)),
    w2b: [frame(k_w2b, 1, 0, '{"t":"ping","id":"w1"}'), frame(k_w2b, 1, 1, '{"t":"sessions.list","id":"w2"}')],
    b2w: [frame(k_b2w, 2, 0, '{"t":"paired","deviceId":"7c1e5d2a-0000-4000-8000-000000000001","deviceSecret":"' +
      b64(Buffer.alloc(32, 0x42)) + '","bridgeId":"a1b2c3d4","name":"Test Mac"}')],
  };
}

const out = [
  vector('pair', '1f'.repeat(32), '2e'.repeat(32), '00112233445566778899aabbccddeeff', 'ffeeddccbbaa99887766554433221100',
    Buffer.from('48217730', 'ascii')),
  vector('auth', 'c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721',
    '0000000000000000000000000000000000000000000000000000000000000001',
    '0102030405060708090a0b0c0d0e0f10', '100f0e0d0c0b0a090807060504030201', Buffer.alloc(32, 0x42)),
];
console.log(JSON.stringify(out, null, 2));
