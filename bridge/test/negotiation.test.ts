/**
 * App negotiation (PROTOCOL.md 4c) and QR pairing (2b): hub.hello / hub.welcome inside the
 * encrypted channel, per-app versions and features, `pair --app`, and no app names in plaintext.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import WebSocket from "ws";
import type { AppDefinition } from "../src/hub/apps.js";
import { WRISTLINE_APP, WRISTLINE_DEFAULT_SCOPES } from "../src/hub/apps.js";
import { negotiate } from "../src/hub/negotiate.js";
import { isQrSecret, lanAddresses, newQrSecret, pairingUri } from "../src/hub/qr.js";
import { txtRecord } from "../src/mdns.js";
import { loadState } from "../src/state.js";
import { FakeWatch, generateCode } from "./fake-watch.js";
import { newDevice, seedState, sleep, startBridge, tmpDir, waitFor } from "./helpers.js";

const NOTES: AppDefinition = {
  id: "notes",
  proto: [1, 2],
  inbound: ["notes.*"],
  outbound: ["notes.*"],
  scopes: { "notes.read": ["notes.ping", "notes.pong"], "notes.write": ["notes.write*"] },
  defaultScopes: ["notes.read"],
  routes: { default: ["lan"], optIn: ["relay"] },
  features: ["drafts", "tags"],
};

const notesHandler = { definition: NOTES, onMessage: (conn: any, m: any) => conn.send({ t: "notes.pong", id: m.id, proto: conn.negotiated?.proto }) };

test("negotiate: highest common version, features, mismatches and the wrong app", () => {
  const ok = negotiate(NOTES, ["notes.read"], ["lan"], { apps: { notes: [1, 5] }, features: ["tags", "x"], client: { name: "Phone\u0007", version: "0.3" } });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.negotiated.proto, 2);
    assert.deepEqual(ok.negotiated.features, ["tags"]);
    assert.deepEqual(ok.negotiated.client, { name: "Phone", version: "0.3" });
    assert.deepEqual(ok.welcome.policy, { routes: ["lan"] });
    assert.deepEqual(ok.welcome.scopes, ["notes.read"]);
  }
  const n1 = negotiate(NOTES, [], ["lan"], { apps: { notes: [1, 1] } });
  assert.ok(n1.ok && n1.negotiated.proto === 1);
  const old = negotiate({ ...NOTES, proto: [3, 4] }, [], ["lan"], { apps: { notes: [1, 2] } });
  assert.ok(!old.ok && old.code === "version_mismatch" && old.close && !old.forget);
  assert.match(!old.ok ? old.message : "", /too old for this Mac/);
  const newer = negotiate(NOTES, [], ["lan"], { apps: { notes: [3, 3] } });
  assert.match(!newer.ok ? newer.message : "", /Update Wristline on the Mac/);
  const wrong = negotiate(NOTES, [], ["lan"], { apps: { wristline: [1, 1] } });
  assert.ok(!wrong.ok && wrong.code === "wrong_app" && wrong.forget);
  for (const bad of [{}, { apps: [] }, { apps: {} }, { apps: { notes: [2, 1] } }, { apps: { notes: "1" } }]) {
    const r = negotiate(NOTES, [], ["lan"], bad);
    assert.ok(!r.ok && r.code === "bad_request" && !r.close, JSON.stringify(bad));
  }
});

test("QR helpers: 128-bit secret, URI without the app name, LAN addresses first, TXT without apps", () => {
  const s = newQrSecret();
  assert.ok(isQrSecret(s));
  assert.equal(Buffer.from(s, "base64url").length, 16);
  assert.notEqual(s, newQrSecret());
  const uri = pairingUri({ bridgeId: "abcd1234", addrs: ["192.168.1.5:47821"], secret: s, expiresAt: 1_800_000_000_000 });
  const u = new URL(uri);
  assert.equal(u.protocol, "wristline:");
  assert.deepEqual([...u.searchParams.keys()], ["v", "id", "addr", "s", "exp"]);
  assert.equal(u.searchParams.get("s"), s);
  const addrs = lanAddresses(47821, {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true } as any],
    utun: [{ address: "100.101.1.2", family: "IPv4", internal: false } as any],
    en0: [{ address: "192.168.1.5", family: "IPv4", internal: false } as any, { address: "fe80::1", family: "IPv6", internal: false } as any],
  });
  assert.deepEqual(addrs, ["192.168.1.5:47821", "100.101.1.2:47821"]);
  assert.deepEqual(Object.keys(txtRecord("abcd1234", "Mac")), ["v", "id", "name"]);
});

test("hub.hello: another app must negotiate first, then gets its version, features, scopes and route policy", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "notes", scopes: ["notes.read"] });
  const watch = newDevice({ app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] });
  seedState(stateDir, [phone.record, watch.record]);
  const tb = await startBridge({ stateDir, apps: [notesHandler] });
  try {
    const p = await FakeWatch.auth(tb.url, phone.creds);
    assert.equal((await p.request({ t: "notes.ping" })).code, "hello_required");
    assert.equal((await p.request({ t: "ping" })).t, "pong", "core messages need no hello");
    const w = await p.request({ t: "hub.hello", apps: { notes: [1, 3] }, features: ["drafts"], client: { name: "Notes phone", version: "1.2.0" } });
    assert.equal(w.t, "hub.welcome");
    assert.equal(w.app, "notes");
    assert.equal(w.proto, 2);
    assert.deepEqual(w.features, ["drafts"]);
    assert.deepEqual(w.scopes, ["notes.read"]);
    assert.deepEqual(w.policy, { routes: ["lan"] });
    assert.equal(w.hub.version, 1);
    assert.ok(w.hub.features.includes("qr-pair"));
    const pong = await p.request({ t: "notes.ping" });
    assert.deepEqual([pong.t, pong.proto], ["notes.pong", 2]);
    assert.equal((await p.request({ t: "hub.hello", apps: { notes: [1, 1] } })).code, "bad_request", "only once per connection");
    const st = await tb.ctl("GET", "/control/status");
    const row = st.watches.find((x: any) => x.app === "notes");
    assert.deepEqual([row.proto, row.client.name], [2, "Notes phone"]);

    // A Wristline watch needs no hello (implicit protocol 1) but may send one.
    const ww = await FakeWatch.auth(tb.url, watch.creds);
    assert.equal((await ww.request({ t: "sessions.list" })).t, "sessions");
    const wel = await ww.request({ t: "hub.hello", apps: { wristline: [1, 4] } });
    assert.deepEqual([wel.app, wel.proto], ["wristline", 1]);
    assert.deepEqual(wel.policy.routes, ["lan", "relay"]);
    p.close();
    ww.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("hub.hello: a credential presented for another app is forgotten; a version mismatch closes but keeps it", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "notes", scopes: ["notes.read"] });
  const phone2 = newDevice({ app: "notes", scopes: ["notes.read"] });
  seedState(stateDir, [phone.record, phone2.record]);
  const tb = await startBridge({ stateDir, apps: [notesHandler] });
  try {
    const p = await FakeWatch.auth(tb.url, phone.creds);
    const e = await p.request({ t: "hub.hello", apps: { wristline: [1, 1] } });
    assert.equal(e.code, "wrong_app");
    await p.waitClosed();
    assert.deepEqual(loadState(stateDir).devices.map((d) => d.deviceId), [phone2.creds.deviceId]);

    const p2 = await FakeWatch.auth(tb.url, phone2.creds);
    const m = await p2.request({ t: "hub.hello", apps: { notes: [5, 6] } });
    assert.equal(m.code, "version_mismatch");
    assert.deepEqual([m.hub, m.client], [[1, 2], [5, 6]]);
    await p2.waitClosed();
    assert.equal(loadState(stateDir).devices.length, 1);
  } finally {
    await tb.bridge.stop();
  }
});

test("pair --app: QR pairing with the one-time secret, no typing on the Mac; plaintext hello names no app", async () => {
  const tb = await startBridge({ apps: [notesHandler] });
  try {
    assert.equal((await tb.ctl("POST", "/control/pair/open", { app: "nope" })).reason, "unknown_app");
    const o = await tb.ctl("POST", "/control/pair/open", { app: "notes" });
    assert.equal(o.ok, true);
    assert.deepEqual(o.scopes, ["notes.read"]);
    assert.ok(o.qr && !o.qr.includes("notes"), o.qr);
    assert.equal((await tb.ctl("POST", "/control/pair/open", { app: "wristline" })).reason, "busy");
    const secret = new URL(o.qr).searchParams.get("s")!;
    assert.ok(isQrSecret(secret));

    const dev = await FakeWatch.pair(tb.url, secret, "Pixel (fake)");
    const st = await tb.ctl("GET", "/control/pair/state");
    assert.equal(st.open, false);
    assert.equal(st.paired.deviceId, dev.creds!.deviceId);
    const rec = loadState(tb.stateDir).devices.find((d) => d.deviceId === dev.creds!.deviceId)!;
    assert.deepEqual([rec.app, rec.scopes], ["notes", ["notes.read"]]);
    const wel = await dev.request({ t: "hub.hello", apps: { notes: [1, 2] } });
    assert.equal(wel.proto, 2);
    dev.close();

    // The secret is one-time: the window is closed, so it can't pair a second device.
    await assert.rejects(FakeWatch.pair(tb.url, secret), /not_pairing/);

    // The bridge's plaintext hello carries only the handshake fields.
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(tb.url);
      ws.on("open", () =>
        ws.send(JSON.stringify({ t: "hello", v: 1, mode: "auth", deviceId: dev.creds!.deviceId, deviceName: "x", pub: ecdh.getPublicKey().toString("base64"), nonce: crypto.randomBytes(16).toString("base64") })),
      );
      ws.on("message", (d) => (resolve(JSON.parse(d.toString())), ws.terminate()));
      ws.on("error", reject);
    });
    assert.deepEqual(Object.keys(hello).sort(), ["bridgeId", "name", "nonce", "pub", "t", "v"]);
  } finally {
    await tb.bridge.stop();
  }
});

test("pair: a QR window takes only the QR secret unless the owner allowed a typed code too (C2); plain `wristline pair` is unchanged", async () => {
  const tb = await startBridge({ apps: [notesHandler] });
  try {
    // QR-only (the default for `--app`): a device using a typed code is refused when its confirm
    // arrives, each mismatch counts as a wrong attempt, and the Mac can't submit a typed code.
    const o = await tb.ctl("POST", "/control/pair/open", { app: "notes" });
    assert.deepEqual([o.qr !== null, o.typedCode], [true, false]);
    assert.equal((await tb.ctl("GET", "/control/pair/state")).typedCode, false);
    const code = generateCode();
    const r0 = await tb.ctl("POST", "/control/pair/attempt", { code });
    assert.equal(r0.reason, "qr_only");
    for (let i = 1; i <= 3; i++) {
      await assert.rejects(FakeWatch.pair(tb.url, generateCode()), /bad_code/);
      const st = await tb.ctl("GET", "/control/pair/state");
      if (i < 3) assert.deepEqual([st.open, st.attemptsLeft, st.waiting], [true, 3 - i, null], `after ${i}`);
      else assert.equal(st.open, false, "three wrong QR confirms close the window");
    }
    assert.equal(loadState(tb.stateDir).devices.length, 0);

    // The owner asked for both (`--code-too`): the QR check doesn't match, the typed code still works.
    const both = await tb.ctl("POST", "/control/pair/open", { app: "notes", typedCode: true });
    assert.deepEqual([both.qr !== null, both.typedCode], [true, true]);
    const dp = FakeWatch.pair(tb.url, code);
    await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "device waiting");
    await sleep(100); // the QR check runs and doesn't match
    assert.equal((await tb.ctl("GET", "/control/pair/state")).open, true);
    const r = await tb.ctl("POST", "/control/pair/attempt", { code }, 15000);
    assert.deepEqual([r.ok, r.app], [true, "notes"]);
    (await dp).close();

    const w = await tb.ctl("POST", "/control/pair/open");
    assert.deepEqual([w.app, w.qr, w.typedCode], ["wristline", null, true]);
    assert.deepEqual(w.scopes, [...WRISTLINE_DEFAULT_SCOPES]);
    await tb.ctl("POST", "/control/pair/close");
    const wq = await tb.ctl("POST", "/control/pair/open", { qr: true });
    assert.deepEqual([!!wq.qr, wq.typedCode], [true, false]);
    await tb.ctl("POST", "/control/pair/close");
    assert.equal(WRISTLINE_APP.proto[0], 1);
  } finally {
    await tb.bridge.stop();
  }
});
