/**
 * Revocation from either side (PROTOCOL.md 2a and 4b): `device.unpair` from a connected device, the
 * one-way revoke token presented later as a first frame, `wristline devices revoke`, and the
 * 90-day stale flag.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { isStale, revokeToken, STALE_AFTER_MS } from "../src/hub/revoke.js";
import { loadState } from "../src/state.js";
import { FakeWatch, HandshakeError, revokeTokenFor, sendRevoke } from "./fake-watch.js";
import { CLI, newDevice, seedState, sleep, startBridge, tmpDir, waitFor } from "./helpers.js";

test("revoke token: vector shared with wear/protocol RevokeTest, and it is not the relay key or the secret", () => {
  const dev = { deviceId: "d1", deviceSecret: Buffer.alloc(32, 7).toString("base64") };
  const tok = revokeToken(dev);
  assert.equal(tok.toString("hex"), "6f6a160ff3f365569a8677fa26882b37de624cafcdcda6ae41beec7722e6aab3");
  assert.deepEqual(tok, revokeTokenFor(dev), "independent implementation agrees");
  assert.notEqual(tok.toString("base64"), dev.deviceSecret);
});

test("stale: unseen for more than 90 days, counting from pairing when never seen", () => {
  const now = Date.UTC(2026, 11, 28);
  assert.equal(isStale({ lastSeenAt: now - STALE_AFTER_MS - 1, pairedAt: 0 }, now), true);
  assert.equal(isStale({ lastSeenAt: now - STALE_AFTER_MS + 60_000, pairedAt: 0 }, now), false);
  assert.equal(isStale({ lastSeenAt: null, pairedAt: now - STALE_AFTER_MS - 1 }, now), true);
  assert.equal(isStale({ lastSeenAt: null, pairedAt: now }, now), false);
});

test("device.unpair: the hub answers, forgets the device and closes; the old secret stops working", async () => {
  const stateDir = tmpDir("state");
  const watch = newDevice({ app: "wristline", scopes: ["sessions.read"] });
  const other = newDevice({ app: "wristline", scopes: ["sessions.read"] });
  seedState(stateDir, [watch.record, other.record]);
  const tb = await startBridge({ stateDir });
  try {
    const w = await FakeWatch.auth(tb.url, watch.creds);
    const o = await FakeWatch.auth(tb.url, other.creds);
    const ack = await w.request({ t: "device.unpair" });
    assert.equal(ack.t, "device.unpaired");
    assert.equal(ack.ok, true);
    assert.equal(await w.waitClosed(), 1000);
    assert.deepEqual(loadState(stateDir).devices.map((d) => d.deviceId), [other.creds.deviceId]);
    await assert.rejects(FakeWatch.auth(tb.url, watch.creds), (e: unknown) => e instanceof HandshakeError && e.code === "bad_device");
    // The other device is untouched.
    assert.equal((await o.request({ t: "ping" })).t, "pong");
    o.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("device.unpair works for a device of any app, even one whose app isn't running", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "notes", scopes: ["notes.ask"] });
  seedState(stateDir, [phone.record]);
  const tb = await startBridge({ stateDir });
  try {
    const p = await FakeWatch.auth(tb.url, phone.creds);
    assert.equal((await p.request({ t: "device.unpair" })).t, "device.unpaired");
    await p.waitClosed();
    assert.equal(loadState(stateDir).devices.length, 0);
  } finally {
    await tb.bridge.stop();
  }
});

test("revoke first frame: a token deletes the record later; wrong tokens are refused; unknown ids are fine", async () => {
  const stateDir = tmpDir("state");
  const a = newDevice({ app: "wristline", scopes: ["sessions.read"] });
  const b = newDevice({ app: "wristline", scopes: ["sessions.read"] });
  seedState(stateDir, [a.record, b.record]);
  const tb = await startBridge({ stateDir });
  try {
    // b's token can't revoke a.
    const wrong = await sendRevoke(tb.url, a.creds.deviceId, revokeTokenFor(b.creds));
    assert.deepEqual([wrong.t, wrong.code], ["error", "bad_token"]);
    assert.equal(loadState(stateDir).devices.length, 2);
    // Malformed frames are refused like a bad hello.
    const bad = await sendRevoke(tb.url, a.creds.deviceId, Buffer.alloc(5));
    assert.equal(bad.code, "bad_hello");

    // A connected session of a is closed when its record goes.
    const w = await FakeWatch.auth(tb.url, a.creds);
    const ok = await sendRevoke(tb.url, a.creds.deviceId, revokeTokenFor(a.creds));
    assert.deepEqual(ok, { t: "revoked", deviceId: a.creds.deviceId });
    await w.waitClosed();
    assert.deepEqual(loadState(stateDir).devices.map((d) => d.deviceId), [b.creds.deviceId]);
    await assert.rejects(FakeWatch.auth(tb.url, a.creds), (e: unknown) => e instanceof HandshakeError && e.code === "bad_device");

    // Revoking again (the device retried after the answer was lost) is idempotent.
    assert.equal((await sendRevoke(tb.url, a.creds.deviceId, revokeTokenFor(a.creds))).t, "revoked");
  } finally {
    await tb.bridge.stop();
  }
});

test("devices: last seen, stale flag, and `wristline devices revoke` through the CLI", async () => {
  const stateDir = tmpDir("state");
  const old = newDevice({ app: "wristline", scopes: ["sessions.read"], deviceName: "Old Watch", lastSeenAt: Date.now() - STALE_AFTER_MS - 86_400_000 });
  const fresh = newDevice({ app: "wristline", scopes: ["sessions.read"], deviceName: "New Watch", lastSeenAt: Date.now() });
  seedState(stateDir, [old.record, fresh.record]);
  const tb = await startBridge({ stateDir });
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CLAUDE_WATCH_HOME: stateDir, CLAUDE_WATCH_HOOK_PORT: String(tb.bridge.hookPort) } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  try {
    const devs = (await tb.ctl("GET", "/control/devices")).devices;
    assert.equal(devs.find((d: any) => d.deviceName === "Old Watch").stale, true);
    assert.equal(devs.find((d: any) => d.deviceName === "New Watch").stale, false);

    const list = await run("devices");
    assert.equal(list.code, 0, list.out);
    assert.match(list.out, /Old Watch[\s\S]*not seen for over 90 days[\s\S]*devices revoke/);

    const rev = await run("devices", "revoke", old.creds.deviceId);
    assert.equal(rev.code, 0, rev.out);
    assert.match(rev.out, /Revoked/);
    await waitFor(() => loadState(stateDir).devices.length === 1, 3000, "record removed");
    assert.equal((await run("devices", "revoke", old.creds.deviceId)).code, 1);
    assert.equal((await run("devices", "frobnicate")).code, 1);
    await sleep(10);
  } finally {
    await tb.bridge.stop();
  }
});
