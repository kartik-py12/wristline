/**
 * Worker apps (docs/HUB-WORKER-API.md): the JSON-RPC line protocol, apps.json, the supervisor
 * (register, health, restart with backoff, error state), namespace routing to the worker with scope
 * checks both ways, the hub's stt service, LAN-only by default, and the `wristline apps` CLI.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { loadAppsConfig, saveAppsConfig, validateWorkerConfig, workerConfigFor, type WorkerConfig } from "../src/hub/appsConfig.js";
import { RPC, RpcCallError, RpcPeer } from "../src/hub/rpc.js";
import { workerEnv } from "../src/hub/worker.js";
import { FakeWatch } from "./fake-watch.js";
import { CLI, ROOT, newDevice, seedState, sleep, startBridge, tmpDir, waitFor, type TestBridge } from "./helpers.js";
import { WRISTLINE_DEFAULT_SCOPES } from "../src/hub/apps.js";

const ECHO = path.join(ROOT, "examples", "echo-worker", "worker.mjs");
const FAST = { registerTimeoutMs: 1_500, healthEveryMs: 150, healthTimeoutMs: 150, healthMisses: 2, backoffMinMs: 50, backoffMaxMs: 200, crashWindowMs: 60_000, maxCrashes: 3, shutdownGraceMs: 1_000 };

function echoConfig(env: Record<string, string> = {}): WorkerConfig {
  return { ...workerConfigFor("echo", ECHO, []), env };
}

async function appState(tb: TestBridge, id = "echo"): Promise<any> {
  return (await tb.ctl("GET", "/control/apps")).apps.find((a: any) => a.id === id);
}

test("rpc: requests, notifications, errors, timeouts and junk lines over newline-delimited JSON", async () => {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const seen: string[] = [];
  const b = new RpcPeer(aToB, bToA, (method, params, isRequest) => {
    seen.push(`${method}:${isRequest}`);
    if (method === "add") return params.x + params.y;
    if (method === "fail") throw new RpcCallError(RPC.FORBIDDEN, "nope", { why: 1 });
    if (method === "slow") return new Promise((r) => setTimeout(() => r("late"), 500));
    if (method === "boom") throw new Error("secret detail");
    return undefined;
  });
  const errors: string[] = [];
  const a = new RpcPeer(bToA, aToB, () => undefined, (why) => errors.push(why));
  assert.equal(await a.request("add", { x: 2, y: 3 }), 5);
  await assert.rejects(a.request("fail"), (e: unknown) => e instanceof RpcCallError && e.code === RPC.FORBIDDEN && (e.data as any).why === 1);
  await assert.rejects(a.request("boom"), (e: unknown) => e instanceof RpcCallError && e.code === RPC.INTERNAL && e.message === "Internal error");
  await assert.rejects(a.request("slow", {}, 50), (e: unknown) => e instanceof RpcCallError && e.code === RPC.TIMEOUT);
  a.notify("ping", {});
  aToB.write("not json\n");
  bToA.write('{"no":"jsonrpc"}\n');
  await sleep(50);
  assert.ok(seen.includes("ping:false"));
  assert.deepEqual(errors, ["not JSON-RPC 2.0"]);
  b.close();
  a.close();
  await assert.rejects(a.request("add", { x: 1, y: 1 }), (e: unknown) => e instanceof RpcCallError && e.code === RPC.NOT_CONNECTED);
});

test("apps.json: validation, loading, and the minimal worker environment", () => {
  const dir = tmpDir("state");
  const good = echoConfig();
  assert.equal(validateWorkerConfig(good), null);
  assert.equal(good.command, process.execPath, "a .mjs file runs with this Node");
  assert.match(validateWorkerConfig({ ...good, id: "wristline" })!, /built in/);
  assert.match(validateWorkerConfig({ ...good, id: "Bad" })!, /id/);
  assert.match(validateWorkerConfig({ ...good, env: { lower: "x" } })!, /env/);
  assert.match(validateWorkerConfig({ ...good, relay: "yes" })!, /relay/);
  saveAppsConfig(dir, [good]);
  assert.equal(fs.statSync(path.join(dir, "apps.json")).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, "apps.json"), JSON.stringify({ apps: [good, good, { id: "x" }] }));
  const loaded = loadAppsConfig(dir);
  assert.equal(loaded.apps.length, 1);
  assert.equal(loaded.errors.length, 2);
  assert.deepEqual(loadAppsConfig(tmpDir("empty")), { apps: [], errors: [] });

  const env = workerEnv({ ...good, env: { ECHO_X: "1" } }, { PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/secret", DEEPGRAM_API_KEY: "k", ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", ECHO_X: "1", WRISTLINE_APP_ID: "echo", WRISTLINE_WORKER: "1", CLAUDE_WATCH_INTERNAL: "1" });
});

test("worker: the echo example registers, gets its devices' messages and answers them within its scopes", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "echo", scopes: ["echo.use", "voice.stt"] });
  const phone2 = newDevice({ app: "echo", scopes: ["echo.use"] });
  const watch = newDevice({ app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] });
  seedState(stateDir, [phone.record, phone2.record, watch.record]);
  saveAppsConfig(stateDir, [echoConfig()]);
  const tb = await startBridge({ stateDir, workerTimings: FAST });
  try {
    await waitFor(async () => (await appState(tb))?.worker?.state === "running", 5000, "echo running");
    const st = await appState(tb);
    assert.deepEqual(st.routes, ["lan"], "worker apps are LAN-only by default");
    assert.deepEqual(st.proto, [1, 2]);

    const w = await FakeWatch.auth(tb.url, watch.creds);
    const p = await FakeWatch.auth(tb.url, phone.creds);
    assert.equal((await p.request({ t: "echo.say", text: "x" })).code, "hello_required");
    const wel = await p.request({ t: "hub.hello", apps: { echo: [1, 2] }, features: ["upper"], client: { name: "Phone", version: "1" } });
    assert.deepEqual([wel.proto, wel.features, wel.policy.routes], [2, ["upper"], ["lan"]]);
    // app.connected reached the worker, which greeted the device.
    assert.equal((await p.next((m) => m.t === "echo.hello")).proto, 2);
    const said = await p.request({ t: "echo.say", text: "hello hub" });
    assert.deepEqual([said.t, said.text], ["echo.said", "hello hub"]);
    // Scope it doesn't hold: refused by the hub, never reaches the worker.
    assert.equal((await p.request({ t: "echo.shout", text: "x" })).code, "forbidden");
    // The worker can't send another app's types.
    assert.equal((await p.request({ t: "echo.forbidden" })).text, String(RPC.FORBIDDEN));
    // Wristline types from an echo device are refused; the hub's stt service is reachable.
    assert.equal((await p.request({ t: "sessions.list" })).code, "unknown_type");
    const stt = await p.request({ t: "stt.start", streamId: "s1", sampleRate: 16000, encoding: "linear16", channels: 1 });
    assert.equal(stt.t, "ack");
    assert.equal(stt.ok, false, "no Deepgram key in tests, but the hub answered");

    // The hub's tts service: no key here, a device without the scope, then a fake Deepgram.
    assert.equal((await p.request({ t: "tts.start", streamId: "t0", text: "hi" })).ok, false);
    const speech = Buffer.from(Array.from({ length: 20_001 }, (_, i) => i % 251)); // odd: half a sample at the end
    const asked: { url: string; auth?: string; text: string }[] = [];
    let status = 200;
    const dg = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        asked.push({ url: req.url!, auth: req.headers.authorization, text: JSON.parse(body).text });
        res.writeHead(status);
        res.write(speech.subarray(0, 7_001)); // splits a sample across network chunks
        if (JSON.parse(body).text === "long") return; // keeps talking
        setTimeout(() => res.end(speech.subarray(7_001)), 20);
      });
    });
    await new Promise<void>((r) => dg.listen(0, "127.0.0.1", r));
    const saved = { key: process.env.DEEPGRAM_API_KEY, url: process.env.CLAUDE_WATCH_DEEPGRAM_TTS_URL };
    process.env.DEEPGRAM_API_KEY = "test-key";
    process.env.CLAUDE_WATCH_DEEPGRAM_TTS_URL = `http://127.0.0.1:${(dg.address() as any).port}/v2/speak`;
    try {
      assert.equal((await p.request({ t: "tts.start", streamId: "t1", text: "You have ten rupees left." })).ok, true);
      await p.next((m) => m.t === "tts.end" && m.streamId === "t1" && !m.error);
      const parts = p.inbox.filter((m) => m.t === "tts.audio" && m.streamId === "t1");
      assert.deepEqual(parts.map((m) => m.seq), parts.map((_, i) => i));
      const got = parts.map((m) => Buffer.from(m.data, "base64"));
      assert.ok(got.every((b) => b.length % 2 === 0), "whole samples only");
      assert.ok(Buffer.concat(got).equals(speech.subarray(0, 20_000)));
      assert.match(asked[0].url, /model=flux-arjun-hi&encoding=linear16&sample_rate=24000/);
      assert.deepEqual([asked[0].auth, asked[0].text], ["Token test-key", "You have ten rupees left."]);
      assert.match((await p.request({ t: "tts.start", streamId: "t2", text: "x".repeat(2_001) })).error, /longer than/);
      // Stopping ends it without another message; a new text replaces the one being spoken.
      assert.equal((await p.request({ t: "tts.start", streamId: "t3", text: "long", voice: "flux-divya-hi" })).ok, true);
      assert.match(asked.at(-1)!.url, /model=flux-divya-hi/);
      p.send({ t: "tts.stop", streamId: "t3" });
      assert.equal((await p.request({ t: "tts.start", streamId: "t4", text: "long", voice: "../x" })).ok, true);
      assert.match(asked.at(-1)!.url, /model=flux-arjun-hi/);
      status = 401;
      assert.match((await p.request({ t: "tts.start", streamId: "t5", text: "hi" })).error, /rejected the API key/);
      await sleep(100);
      assert.equal(p.inbox.filter((m) => m.t === "tts.end" && ["t3", "t4", "t5"].includes(m.streamId)).length, 0);
    } finally {
      for (const [k, v] of [["DEEPGRAM_API_KEY", saved.key], ["CLAUDE_WATCH_DEEPGRAM_TTS_URL", saved.url]] as const)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      dg.closeAllConnections();
      dg.close();
    }

    // Broadcast reaches only negotiated devices of this app.
    const p2 = await FakeWatch.auth(tb.url, phone2.creds);
    await p2.request({ t: "hub.hello", apps: { echo: [1, 1] } });
    await p2.next((m) => m.t === "echo.hello");
    await p.request({ t: "echo.everyone", text: "all" }).catch(() => undefined);
    assert.equal((await p2.next((m) => m.t === "echo.said")).text, "all");
    await sleep(100);
    assert.equal(w.inbox.filter((m) => m.t.startsWith("echo")).length, 0, "the watch sees no echo traffic");

    // Status shows the worker and its connections.
    const s2 = await appState(tb);
    assert.equal(s2.connected, 2);
    assert.ok(s2.worker.pid > 0);
    for (const c of [w, p, p2]) c.close();
  } finally {
    await tb.bridge.stop();
  }
  // The bridge stopped the worker cleanly.
});

test("worker: crashes restart with backoff, then stop in an error state; devices get app_unavailable meanwhile", async () => {
  const stateDir = tmpDir("state");
  const phone = newDevice({ app: "echo", scopes: ["echo.use"] });
  seedState(stateDir, [phone.record]);
  saveAppsConfig(stateDir, [echoConfig({ ECHO_CRASH_AFTER_REGISTER: "1" })]);
  const tb = await startBridge({ stateDir, workerTimings: FAST });
  try {
    await waitFor(async () => (await appState(tb))?.worker?.state === "error", 8000, "error state");
    const st = await appState(tb);
    assert.equal(st.worker.restarts, 2, "3 crashes = 2 restarts, then it gives up");
    assert.match(st.worker.lastError, /exited with code 3/);
    const p = await FakeWatch.auth(tb.url, phone.creds);
    await p.request({ t: "hub.hello", apps: { echo: [1, 1] } });
    assert.equal((await p.request({ t: "echo.say", text: "x" })).code, "app_unavailable");
    p.close();
    // The owner fixes it and restarts it.
    saveAppsConfig(stateDir, [echoConfig()]);
    assert.equal((await tb.ctl("POST", "/control/apps/reload")).ok, true);
    await waitFor(async () => (await appState(tb))?.worker?.state === "running", 5000, "running again");
  } finally {
    await tb.bridge.stop();
  }
});

test("worker: no register in time, a wrong id, or failing health checks get it killed and restarted", async () => {
  const stateDir = tmpDir("state");
  saveAppsConfig(stateDir, [
    { ...echoConfig({ ECHO_NO_REGISTER: "1" }), id: "echo" },
  ]);
  const tb = await startBridge({ stateDir, workerTimings: { ...FAST, registerTimeoutMs: 300 } });
  try {
    await waitFor(async () => ((await appState(tb))?.worker?.restarts ?? 0) >= 1, 5000, "restart after register timeout");
    assert.match((await appState(tb)).worker.lastError, /did not register/);

    saveAppsConfig(stateDir, [echoConfig({ ECHO_WRONG_ID: "1" })]);
    await tb.ctl("POST", "/control/apps/reload");
    await waitFor(async () => /registered as "not-echo"/.test((await appState(tb))?.worker?.lastError ?? ""), 5000, "wrong id refused");

    // Review fix C1: a worker can't claim Wristline's message types to receive terminal traffic.
    saveAppsConfig(stateDir, [echoConfig({ ECHO_GREEDY: "1" })]);
    await tb.ctl("POST", "/control/apps/reload");
    await waitFor(async () => /reserved for Wristline/.test((await appState(tb))?.worker?.lastError ?? ""), 5000, "Wristline types refused");

    saveAppsConfig(stateDir, [echoConfig({ ECHO_UNHEALTHY: "1" })]);
    await tb.ctl("POST", "/control/apps/reload");
    await waitFor(async () => /health checks/.test((await appState(tb))?.worker?.lastError ?? ""), 5000, "killed for health");

    // Removing it from apps.json stops it and unregisters the app.
    saveAppsConfig(stateDir, []);
    await tb.ctl("POST", "/control/apps/reload");
    await waitFor(async () => !(await appState(tb)), 3000, "gone");
  } finally {
    await tb.bridge.stop();
  }
});

test("CLI: wristline apps add, list, relay, remove", async () => {
  const stateDir = tmpDir("state");
  const tb = await startBridge({ stateDir, workerTimings: FAST });
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CLAUDE_WATCH_HOME: stateDir, CLAUDE_WATCH_HOOK_PORT: String(tb.bridge.hookPort) } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  try {
    const add = await run("apps", "add", "echo", ECHO);
    assert.equal(add.code, 0, add.out);
    assert.match(add.out, /pair --app echo/);
    await waitFor(async () => (await appState(tb))?.worker?.state === "running", 5000, "started by add");
    assert.equal((await run("apps", "add", "echo", ECHO)).code, 1, "no duplicates");
    const list = await run("apps");
    assert.match(list.out, /echo\s+\[worker\]\s+running/);
    assert.match(list.out, /wristline\s+\[built-in\]/);
    assert.equal((await run("apps", "relay", "echo", "on")).code, 0);
    await waitFor(async () => ((await appState(tb))?.routes ?? []).includes("relay"), 3000, "relay opted in");
    assert.equal(loadAppsConfig(stateDir).apps[0].relay, true);
    assert.equal((await run("apps", "restart", "echo")).code, 0);
    assert.equal((await run("apps", "remove", "echo")).code, 0);
    await waitFor(async () => !(await appState(tb)), 3000, "removed");
    assert.equal((await run("apps", "bogus")).code, 1);
  } finally {
    await tb.bridge.stop();
  }
});
