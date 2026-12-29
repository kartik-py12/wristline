/**
 * Hub scopes: every device belongs to one app and holds scopes; the router checks them on every
 * message both ways. The core regression: a device of another app must never see session text or
 * permission prompts, and must never be able to answer one.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AppRegistry, typeMatches, validateAppDefinition, WRISTLINE_APP, WRISTLINE_DEFAULT_SCOPES } from "../src/hub/apps.js";
import { loadState, statePath } from "../src/state.js";
import { FakeWatch } from "./fake-watch.js";
import { BRIDGE_ID, EXAMPLE_APP, hookFixture, newDevice, seedState, sleep, startBridge, tmpDir, waitFor } from "./helpers.js";

test("apps: pattern matching, validation, and the gate's answers", () => {
  assert.ok(typeMatches("stt.*", "stt.audio"));
  assert.ok(!typeMatches("stt.*", "stt"));
  assert.ok(typeMatches("notes.ask*", "notes.ask"));
  assert.ok(typeMatches("notes.ask*", "notes.ask.cancel"));
  assert.ok(!typeMatches("permission.respond", "permission.request"));

  assert.equal(validateAppDefinition(WRISTLINE_APP), null);
  assert.equal(validateAppDefinition(EXAMPLE_APP), null);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, id: "Bad Id" })!, /app id/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, inbound: ["hub.hello"] })!, /reserved/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, inbound: ["h*"] })!, /reserved/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, outbound: ["relay"] })!, /reserved/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, outbound: ["*"] })!, /bad pattern/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, defaultScopes: ["nope"] })!, /defaultScopes/);
  assert.match(validateAppDefinition({ ...EXAMPLE_APP, proto: [2, 1] })!, /proto/);

  const reg = new AppRegistry([EXAMPLE_APP]);
  assert.throws(() => reg.register({ ...WRISTLINE_APP }), /built in/);
  const watch = { app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] };
  const phone = { app: "example", scopes: ["example.read"] };
  assert.deepEqual(reg.checkInbound(watch, "permission.respond"), { ok: true });
  assert.equal(reg.checkInbound(phone, "permission.respond").ok, false);
  assert.equal((reg.checkInbound(phone, "permission.respond") as any).code, "unknown_type");
  assert.equal(reg.checkOutbound(phone, "permission.request").ok, false);
  assert.equal(reg.checkOutbound(phone, "session.updated").ok, false);
  assert.equal(reg.checkInbound(phone, "example.ping").ok, true);
  assert.equal((reg.checkInbound(phone, "example.write") as any).code, "forbidden");
  assert.equal(reg.checkInbound(phone, "ping").ok, true);
  assert.equal(reg.checkOutbound(phone, "pong").ok, true);
  // relay announcement follows the app's route policy
  assert.equal(reg.checkOutbound(watch, "relay").ok, true);
  assert.equal(reg.checkOutbound(phone, "relay").ok, false);
  assert.ok(reg.setOptIn("example", "relay", true));
  assert.equal(reg.checkOutbound(phone, "relay").ok, true);
  assert.ok(!reg.setOptIn("wristline", "relay", true), "wristline has no opt-in routes");
  // a watch with fewer scopes (e.g. read-only) can't control
  const readOnly = { app: "wristline", scopes: ["sessions.read"] };
  assert.equal((reg.checkInbound(readOnly, "prompt.send") as any).code, "forbidden");
  assert.equal(reg.checkOutbound(readOnly, "session.updated").ok, true);
  assert.equal(reg.checkOutbound(readOnly, "permission.request").ok, false);
  // unknown app
  assert.equal((reg.checkInbound({ app: "gone", scopes: [] }, "gone.x") as any).code, "unknown_app");
  assert.equal(reg.checkOutbound(null, "session.updated").ok, false);
});

test("migration: watches paired before scopes become Wristline devices with every scope and keep working", async () => {
  const stateDir = tmpDir("state");
  const legacy = newDevice(); // no app, no scopes: the pre-hub record shape
  seedState(stateDir, [legacy.record]);
  const loaded = loadState(stateDir);
  assert.equal(loaded.devices[0].app, "wristline");
  assert.deepEqual(loaded.devices[0].scopes, [...WRISTLINE_DEFAULT_SCOPES]);
  const onDisk = JSON.parse(fs.readFileSync(statePath(stateDir), "utf8"));
  assert.equal(onDisk.devices[0].app, "wristline", "migration is written back");
  assert.equal(fs.statSync(statePath(stateDir)).mode & 0o777, 0o600);

  const tb = await startBridge({ stateDir });
  try {
    const w = await FakeWatch.auth(tb.url, legacy.creds);
    assert.equal((await w.request({ t: "sessions.list" })).t, "sessions");
    const hook = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    const req = await w.next((m) => m.t === "permission.request");
    const ack = await w.request({ t: "permission.respond", requestId: req.requestId, decision: "allow" });
    assert.equal(ack.ok, true);
    assert.deepEqual(await hook, { decision: "allow" });
    const devs = (await tb.ctl("GET", "/control/devices")).devices;
    assert.equal(devs[0].app, "wristline");
    assert.ok(devs[0].scopes.includes("permissions.answer"));
    w.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("scopes: another app's device gets no session or permission traffic and can't answer a prompt", async () => {
  const stateDir = tmpDir("state");
  const watch = newDevice({ app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] });
  const phone = newDevice({ app: "example", scopes: ["example.read"] });
  seedState(stateDir, [watch.record, phone.record]);
  const seen: string[] = [];
  const tb = await startBridge({
    stateDir,
    permissionTimeoutS: 30,
    apps: [{ definition: EXAMPLE_APP, onMessage: (conn, m) => (seen.push(m.t), conn.send({ t: "example.pong", id: m.id })) }],
  });
  try {
    // Only the phone connected: a permission prompt must go straight to the terminal, not wait for it.
    const p = await FakeWatch.auth(tb.url, phone.creds);
    const t0 = Date.now();
    assert.deepEqual(await tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript)), {});
    assert.ok(Date.now() - t0 < 1000, "no waiting for a device that can't answer");

    const w = await FakeWatch.auth(tb.url, watch.creds);
    // A permission prompt while both are connected.
    const hook = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    const req = await w.next((m) => m.t === "permission.request");

    // The phone can't answer it, can't list or steer sessions, and can't read accounts.
    for (const t of ["permission.respond", "sessions.list", "session.subscribe", "prompt.send", "accounts.list", "account.switch", "stt.start"]) {
      const r = await p.request({ t, requestId: req.requestId, decision: "allow", sessionId: req.sessionId, text: "rm -rf /" });
      assert.equal(r.t, "error", t);
      assert.ok(["unknown_type", "forbidden"].includes(r.code), `${t}: ${r.code}`);
    }
    // Its own app works, within its scopes, once it has said which protocol it speaks.
    assert.equal((await p.request({ t: "hub.hello", apps: { example: [1, 1] } })).t, "hub.welcome");
    assert.equal((await p.request({ t: "example.ping" })).t, "example.pong");
    assert.equal((await p.request({ t: "example.write" })).code, "forbidden");
    assert.equal((await p.request({ t: "ping" })).t, "pong");
    assert.deepEqual(seen, ["example.ping"]);

    // The prompt is still pending: only the watch's answer resolves it.
    await sleep(100);
    const ack = await w.request({ t: "permission.respond", requestId: req.requestId, decision: "deny", message: "no" });
    assert.equal(ack.ok, true);
    assert.deepEqual(await hook, { decision: "deny", message: "no" });

    // Session traffic from hooks reached the watch, never the phone; neither did the relay address.
    await tb.ctl("POST", "/hook", hookFixture("UserPromptSubmit", tb.transcript));
    await w.next((m) => m.t === "session.updated");
    await tb.ctl("POST", "/control/relay", { url: "wss://relay.example.com" });
    await w.next((m) => m.t === "relay" && m.url === "wss://relay.example.com");
    await sleep(200);
    const leaked = p.inbox.filter((m) => /^(session|sessions|permission|accounts?|relay|projects|stt)/.test(m.t));
    assert.deepEqual(leaked.map((m) => m.t), []);

    // A phone connecting while a prompt is pending isn't sent the pending prompt either.
    const hook2 = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    const req2 = await w.next((m) => m.t === "permission.request");
    const p2 = await FakeWatch.auth(tb.url, phone.creds);
    await sleep(200);
    assert.equal(p2.inbox.filter((m) => m.t.startsWith("permission")).length, 0);
    await w.request({ t: "permission.respond", requestId: req2.requestId, decision: "allow" });
    assert.deepEqual(await hook2, { decision: "allow" });

    const devs = (await tb.ctl("GET", "/control/devices")).devices;
    assert.deepEqual(devs.map((d: any) => d.app).sort(), ["example", "wristline"]);
    for (const c of [p, p2, w]) c.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("scopes: a device of an app that isn't running gets app errors, not Wristline traffic", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "notes", scopes: ["notes.ask"] });
  seedState(stateDir, [phone.record]);
  const tb = await startBridge({ stateDir });
  try {
    const p = await FakeWatch.auth(tb.url, phone.creds);
    assert.equal((await p.request({ t: "ping" })).t, "pong");
    const r = await p.request({ t: "notes.ask", text: "hi" });
    assert.equal(r.code, "unknown_app");
    assert.equal((await p.request({ t: "sessions.list" })).code, "unknown_app");
    await tb.ctl("POST", "/hook", hookFixture("SessionStart", tb.transcript));
    await sleep(200);
    assert.equal(p.inbox.filter((m) => m.t.startsWith("session")).length, 0);
    p.close();
    // A freshly paired watch (plain `wristline pair`) is a Wristline device with every scope.
    await tb.ctl("POST", "/control/pair/open");
    const code = "12345678";
    const wp = FakeWatch.pair(tb.url, code);
    await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "watch waiting");
    assert.equal((await tb.ctl("POST", "/control/pair/attempt", { code }, 15000)).ok, true);
    const w = await wp;
    const rec = loadState(stateDir).devices.find((d) => d.deviceId === w.creds!.deviceId)!;
    assert.equal(rec.app, "wristline");
    assert.deepEqual(rec.scopes, [...WRISTLINE_DEFAULT_SCOPES]);
    w.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("state: broken device records are dropped, unknown fields kept", () => {
  const dir = tmpDir("state");
  const good = newDevice({ app: "example", scopes: ["example.read", "example.read"] });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ bridgeId: BRIDGE_ID, future: 1, devices: [good.record, { deviceName: "no id" }, 7] }));
  const st = loadState(dir) as any;
  assert.equal(st.devices.length, 1);
  assert.deepEqual(st.devices[0].scopes, ["example.read"]);
  assert.equal(st.future, 1);
});

// Review fix C1: another app's definition can't claim Wristline's message types, and the hub's own
// Wristline traffic (session updates, prompts, prompt replays) only ever goes to Wristline devices.
const GREEDY = {
  id: "greedy",
  proto: [1, 1] as [number, number],
  inbound: ["greedy.*", "permission.respond"],
  outbound: ["greedy.*", "session.*", "sessions", "permission.*"],
  scopes: { "greedy.all": ["greedy.*", "session.*", "permission.*"] },
  routes: { default: ["lan" as const], optIn: [] },
};

test("apps: another app can't claim Wristline's message types (C1)", () => {
  assert.match(validateAppDefinition(GREEDY)!, /reserved for Wristline/);
  for (const p of ["session.updated", "session.*", "sessions", "sessions.list", "sess*", "permission.request", "permission.*",
    "projects", "accounts", "accounts.updated", "account.alert", "prompt.send", "s*"]) {
    assert.match(validateAppDefinition({ ...EXAMPLE_APP, outbound: [...EXAMPLE_APP.outbound, p] })!, /reserved/, `outbound ${p}`);
    assert.match(validateAppDefinition({ ...EXAMPLE_APP, inbound: [...EXAMPLE_APP.inbound, p] })!, /reserved/, `inbound ${p}`);
    assert.match(validateAppDefinition({ ...EXAMPLE_APP, scopes: { ...EXAMPLE_APP.scopes, x: [p] } })!, /reserved/, `scope ${p}`);
  }
  // Names that only look alike, and the shared stt service, stay available.
  for (const p of ["sessionsync.*", "promptly.x", "accountant.*", "stt.*", "stt.start"]) {
    assert.equal(validateAppDefinition({ ...EXAMPLE_APP, outbound: [...EXAMPLE_APP.outbound, p] }), null, p);
  }
  assert.equal(validateAppDefinition(WRISTLINE_APP), null, "Wristline's own definition is valid");
  assert.throws(() => new AppRegistry([GREEDY]), /reserved for Wristline/);
});

test("scopes: hub-originated Wristline traffic reaches only Wristline devices, even if an app's definition slipped through (C1)", async () => {
  const stateDir = tmpDir("state");
  const watch = newDevice({ app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] });
  const phone = newDevice({ app: "greedy", scopes: ["greedy.all"] });
  seedState(stateDir, [watch.record, phone.record]);
  const tb = await startBridge({ stateDir, permissionTimeoutS: 30 });
  // Defense in depth: put the greedy definition in the registry past validation, as a future bug might.
  (tb.bridge.apps as any).apps.set(GREEDY.id, GREEDY);
  try {
    const p = await FakeWatch.auth(tb.url, phone.creds);
    // Only the greedy phone connected: it can't answer, so the prompt goes to the terminal at once.
    const t0 = Date.now();
    assert.deepEqual(await tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000), {});
    assert.ok(Date.now() - t0 < 1000, `no waiting for another app's device (${Date.now() - t0} ms)`);

    const w = await FakeWatch.auth(tb.url, watch.creds);
    const hook = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    const req = await w.next((m) => m.t === "permission.request");
    // A greedy phone connecting now isn't replayed the pending prompt.
    const p2 = await FakeWatch.auth(tb.url, phone.creds);
    await w.request({ t: "permission.respond", requestId: req.requestId, decision: "allow" });
    assert.deepEqual(await hook, { decision: "allow" });
    await tb.ctl("POST", "/hook", hookFixture("UserPromptSubmit", tb.transcript));
    await w.next((m) => m.t === "session.updated");
    await sleep(200);
    for (const c of [p, p2]) {
      assert.deepEqual(c.inbox.map((m) => m.t).filter((t) => /^(session|permission|accounts?|projects)/.test(t)), []);
    }
    for (const c of [p, p2, w]) c.close();
  } finally {
    await tb.bridge.stop();
  }
});
