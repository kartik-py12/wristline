/**
 * The bridge's relay side, end to end through a real relay process (relay/), with the fake watch
 * speaking the normal protocol through it.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkRelayUrl, relayHostKey, relayRoom } from "../src/relay.js";
import { FakeWatch, HandshakeError, generateCode, revokeTokenFor, sendRevoke, type WatchCreds } from "./fake-watch.js";
import { EXAMPLE_APP, ROOT, newDevice, seedState, sleep, startBridge, tmpDir, waitFor, type TestBridge } from "./helpers.js";

const RELAY_MAIN = path.join(ROOT, "..", "relay", "dist", "src", "main.js");

async function startRelay(): Promise<{ url: string; proc: ChildProcess }> {
  const proc = spawn(process.execPath, [RELAY_MAIN], { env: { ...process.env, PORT: "0", HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    proc.stdout!.on("data", (d) => {
      out += d.toString();
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    proc.once("exit", (code) => reject(new Error(`relay exited ${code}`)));
  });
  return { url: `ws://127.0.0.1:${port}`, proc };
}

async function pairWatch(tb: TestBridge, code = generateCode()): Promise<FakeWatch> {
  await tb.ctl("POST", "/control/pair/open");
  const wp = FakeWatch.pair(tb.url, code);
  await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "watch waiting");
  assert.equal((await tb.ctl("POST", "/control/pair/attempt", { code }, 15000)).ok, true);
  return wp;
}

function joinUrl(relay: string, creds: WatchCreds): string {
  return `${relay}/v1/join/${relayRoom(relayHostKey(creds))}`;
}

test("relay keys: HKDF(deviceSecret, 'wristline relay v1', 'host ' + deviceId) and room = SHA-256(hostKey)", () => {
  const secret = Buffer.alloc(32, 7);
  const key = relayHostKey({ deviceId: "d1", deviceSecret: secret.toString("base64") });
  const want = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.from("wristline relay v1"), Buffer.from("host d1"), 32)).toString("hex");
  assert.equal(key, want);
  assert.equal(relayRoom(key), crypto.createHash("sha256").update(Buffer.from(key, "hex")).digest("hex"));
  // Vector shared with wear/protocol RelayKeysTest: secret = 32 x 0x07, deviceId = "d1".
  assert.equal(key, "a21dd212d13798360d4bbed991afc78b56ca76f87722f21cd1dbd9d82ef2fbc4");
  assert.equal(relayRoom(key), "d5a4b0772967b070edaa1a2d8c8dc9865ecd0d990d7caeaaefc1c0a985f3d960");
});

test("relay URLs: wss anywhere, ws only to local or Tailscale addresses", () => {
  assert.equal(checkRelayUrl("wss://relay.example.com"), null);
  assert.equal(checkRelayUrl("wss://relay.example.com/base"), null);
  assert.equal(checkRelayUrl("ws://127.0.0.1:8080"), null);
  assert.equal(checkRelayUrl("ws://192.168.1.20:8080"), null);
  assert.equal(checkRelayUrl("ws://100.101.102.103"), null);
  assert.equal(checkRelayUrl("ws://box.tail1234.ts.net"), null);
  assert.match(checkRelayUrl("ws://relay.example.com")!, /wss/);
  assert.match(checkRelayUrl("ws://8.8.8.8")!, /wss/);
  assert.match(checkRelayUrl("https://relay.example.com")!, /wss/);
  assert.match(checkRelayUrl("wss://relay.example.com/?x=1")!, /Leave out/);
  assert.match(checkRelayUrl("not a url")!, /Not a URL/);
});

test("relay: a paired watch reaches the bridge through the relay, learns the relay URL, and can't pair through it", async (t) => {
  if (!fs.existsSync(RELAY_MAIN)) return t.skip("build relay/ first (cd relay && npm ci && npm run build)");
  const relay = await startRelay();
  const tb = await startBridge();
  try {
    const local = await pairWatch(tb);
    const creds = local.creds!;
    local.close();

    // Bad URLs are refused; a good one is saved and the link comes up.
    assert.equal((await tb.ctl("POST", "/control/relay", { url: "ws://relay.example.com" })).ok, false);
    const set = await tb.ctl("POST", "/control/relay", { url: relay.url + "/" });
    assert.equal(set.ok, true);
    assert.equal(set.relay.url, relay.url);
    await waitFor(async () => (await tb.ctl("GET", "/control/relay")).state === "online", 5000, "relay online");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tb.stateDir, "state.json"), "utf8")).relayUrl, relay.url);

    // Directly on the LAN the watch is told where the relay is.
    const direct = await FakeWatch.auth(tb.url, creds);
    assert.equal((await direct.next((m) => m.t === "relay")).url, relay.url);
    direct.close();

    // Through the relay: same handshake, same protocol.
    const away = await FakeWatch.auth(joinUrl(relay.url, creds), creds);
    const pong = await away.request({ t: "ping" });
    assert.equal(pong.t, "pong");
    const list = await away.request({ t: "sessions.list" });
    assert.equal(list.t, "sessions");
    const st = await tb.ctl("GET", "/control/status");
    assert.ok(st.watches.some((w: any) => String(w.ip).startsWith("relay:")), JSON.stringify(st.watches));
    away.close();

    // Pairing is refused over the relay even with the window open.
    await tb.ctl("POST", "/control/pair/open");
    await assert.rejects(FakeWatch.pair(joinUrl(relay.url, creds), generateCode()), (e: unknown) => e instanceof HandshakeError && e.code === "not_pairing");
    await tb.ctl("POST", "/control/pair/close");

    // Unpairing removes the room from the relay: the watch is told its Mac isn't there.
    await tb.ctl("POST", "/control/unpair", { deviceId: creds.deviceId });
    await waitFor(async () => {
      try {
        const w = await FakeWatch.auth(joinUrl(relay.url, creds), creds);
        w.close();
        return false;
      } catch {
        return true;
      }
    }, 5000, "room removed");

    // Turning it off tells connected watches and stops the link.
    const off = await tb.ctl("POST", "/control/relay", { url: null });
    assert.deepEqual(off.relay, { url: null, state: "off" });
  } finally {
    await tb.bridge.stop();
    relay.proc.kill();
  }
});

test("relay: a relay that is down is reported as an error and retried", async (t) => {
  if (!fs.existsSync(RELAY_MAIN)) return t.skip("build relay/ first");
  const tb = await startBridge();
  try {
    await tb.ctl("POST", "/control/relay", { url: "ws://127.0.0.1:1" });
    await waitFor(async () => (await tb.ctl("GET", "/control/relay")).state === "error", 5000, "relay error");
    const r = await tb.ctl("GET", "/control/relay");
    assert.ok(r.error, "an error message is reported");
  } finally {
    await tb.bridge.stop();
  }
});

test("relay: a device that already deleted its secret revokes itself through the relay with its kept room and token", async (t) => {
  if (!fs.existsSync(RELAY_MAIN)) return t.skip("build relay/ first");
  const relay = await startRelay();
  const tb = await startBridge();
  try {
    const local = await pairWatch(tb);
    const creds = local.creds!;
    local.close();
    await tb.ctl("POST", "/control/relay", { url: relay.url });
    await waitFor(async () => (await tb.ctl("GET", "/control/relay")).state === "online", 5000, "relay online");
    // What the watch keeps after a local unpair: the room (not secret-equivalent) and the revoke token.
    const keptUrl = joinUrl(relay.url, creds);
    const token = revokeTokenFor(creds);
    const ans = await sendRevoke(keptUrl, creds.deviceId, token);
    assert.deepEqual(ans, { t: "revoked", deviceId: creds.deviceId });
    assert.equal((await tb.ctl("GET", "/control/devices")).devices.length, 0);
  } finally {
    await tb.bridge.stop();
    relay.proc.kill();
  }
});

test("relay: apps other than Wristline are LAN-only unless the owner opts in", async (t) => {
  if (!fs.existsSync(RELAY_MAIN)) return t.skip("build relay/ first");
  const relay = await startRelay();
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "example", scopes: ["example.read"] });
  seedState(stateDir, [phone.record]);
  const tb = await startBridge({ stateDir, apps: [{ definition: EXAMPLE_APP, onMessage: (c, m) => c.send({ t: "example.pong", id: m.id }) }] });
  try {
    await tb.ctl("POST", "/control/relay", { url: relay.url });
    await waitFor(async () => (await tb.ctl("GET", "/control/relay")).state === "online", 5000, "relay online");
    // On the LAN it works and is not told about the relay.
    const local = await FakeWatch.auth(tb.url, phone.creds);
    await local.request({ t: "hub.hello", apps: { example: [1, 1] } });
    assert.equal((await local.request({ t: "example.ping" })).t, "example.pong");
    await sleep(100);
    assert.equal(local.inbox.filter((m) => m.t === "relay").length, 0);
    local.close();
    // Through the relay: authenticated, then refused and closed.
    const away = await FakeWatch.auth(joinUrl(relay.url, phone.creds), phone.creds);
    const err = await away.next((m) => m.t === "error");
    assert.equal(err.code, "policy_lan_only");
    await away.waitClosed();
    // The owner opts in: now it works through the relay too.
    assert.ok(tb.bridge.apps.setOptIn("example", "relay", true));
    const away2 = await FakeWatch.auth(joinUrl(relay.url, phone.creds), phone.creds);
    await away2.request({ t: "hub.hello", apps: { example: [1, 1] } });
    assert.equal((await away2.request({ t: "example.ping" })).t, "example.pong");
    away2.close();
  } finally {
    await tb.bridge.stop();
    relay.proc.kill();
  }
});
