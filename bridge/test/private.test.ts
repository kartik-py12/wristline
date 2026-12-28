/**
 * Private sessions (PROTOCOL.md 5a): sessions with a private CLAUDE_CONFIG_DIR, in a private folder,
 * under a .wristline-private marker, or under the worker apps' data folder never show on the watch,
 * and the hooks send nothing for them.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { appsDataRoot, isUnder, normPath, PRIVATE_MARKER, PrivateSessions, savePrivate, transcriptCwd } from "../src/hub/private.js";
import { saveAppsConfig, workerConfigFor } from "../src/hub/appsConfig.js";
import { WRISTLINE_DEFAULT_SCOPES } from "../src/hub/apps.js";
import { FakeWatch } from "./fake-watch.js";
import { CLI, FIXTURES, ROOT, SESSION_ID, hookFixture, newDevice, seedState, sleep, startBridge, tmpDir, waitFor } from "./helpers.js";

const OTHER_ID = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

test("private: config dirs, folders, markers above the cwd, the apps data folder, symlinks and macOS case", () => {
  const state = tmpDir("state");
  const priv = tmpDir("priv");
  const cfgDir = tmpDir("cfg");
  const marked = tmpDir("marked");
  fs.writeFileSync(path.join(marked, PRIVATE_MARKER), "");
  fs.mkdirSync(path.join(marked, "a", "b"), { recursive: true });
  savePrivate(state, { configDirs: [cfgDir], dirs: [priv] });
  const ps = new PrivateSessions(state);
  assert.equal(ps.reason({ configDir: cfgDir }), "private config dir");
  assert.equal(ps.reason({ transcriptPath: path.join(cfgDir, "projects", "x", "s.jsonl") }), "transcript in a private config dir");
  assert.equal(ps.reason({ cwd: path.join(priv, "sub") }), "private folder");
  assert.equal(ps.reason({ cwd: path.join(marked, "a", "b") }), `${PRIVATE_MARKER} file`);
  assert.equal(ps.reason({ cwd: path.join(appsDataRoot(state), "notes", "work") }), "private folder");
  assert.equal(ps.reason({ configDir: path.join(appsDataRoot(state), "notes", "claude") }), "private config dir");
  assert.equal(ps.reason({ cwd: tmpDir("open"), configDir: tmpDir("acct") }), null);
  assert.equal(ps.reason({ cwd: "relative/path", configDir: 7 }), null);
  // A symlink to a private folder is the same folder.
  const link = path.join(tmpDir("links"), "to-priv");
  fs.symlinkSync(priv, link);
  assert.equal(ps.reason({ cwd: link }), "private folder");
  // Prefix lookalikes don't count.
  assert.equal(isUnder("/a/bc", "/a/b"), false);
  assert.equal(isUnder("/a/b/c", "/a/b"), true);
  assert.equal(normPath("/Users/K/Code", "darwin"), "/users/k/code");
});

test("private: transcriptCwd reads the cwd from the first lines", async () => {
  assert.equal(await transcriptCwd(path.join(FIXTURES, "transcript.jsonl")), "/Users/k/code/demo-api");
  const f = path.join(tmpDir("t"), "x.jsonl");
  fs.writeFileSync(f, '{"type":"summary"}\n{"cwd":"/w"}\n');
  assert.equal(await transcriptCwd(f), "/w");
  assert.equal(await transcriptCwd(path.join(tmpDir("t"), "missing.jsonl")), null);
});

test("bridge: private sessions are not discovered, their hooks are ignored, and adding a folder removes live ones", async () => {
  const stateDir = tmpDir("state");
  const marked = tmpDir("marked");
  fs.writeFileSync(path.join(marked, PRIVATE_MARKER), "");
  const watch = newDevice({ app: "wristline", scopes: [...WRISTLINE_DEFAULT_SCOPES] });
  seedState(stateDir, [watch.record]);
  const tb = await startBridge({ stateDir, withTranscript: true, discover: false });
  try {
    // A second transcript whose session works in the marked folder.
    const proj = path.join(tb.claudeDir, "projects", "-tmp-marked");
    fs.mkdirSync(proj, { recursive: true });
    const raw = fs.readFileSync(path.join(FIXTURES, "transcript.jsonl"), "utf8").replaceAll(SESSION_ID, OTHER_ID).replaceAll("/Users/k/code/demo-api", marked);
    fs.writeFileSync(path.join(proj, `${OTHER_ID}.jsonl`), raw);
    await tb.bridge.discover();
    const w = await FakeWatch.auth(tb.url, watch.creds);
    const ids = (await w.request({ t: "sessions.list" })).sessions.map((s: any) => s.id);
    assert.deepEqual(ids, [SESSION_ID], "the marked session isn't listed");

    // Its hooks are ignored, permission prompts included (straight to the terminal, no waiting).
    const priv = hookFixture("PermissionRequest", path.join(proj, `${OTHER_ID}.jsonl`), { session_id: OTHER_ID, cwd: marked });
    const t0 = Date.now();
    assert.deepEqual(await tb.ctl("POST", "/hook", priv, 5000), {});
    assert.ok(Date.now() - t0 < 1000);
    await sleep(100);
    assert.equal(w.inbox.filter((m) => m.t === "permission.request").length, 0);
    assert.equal(w.inbox.filter((m) => m.session?.id === OTHER_ID || m.sessionId === OTHER_ID).length, 0);

    // Making the open session's folder private removes it from the watch at once.
    savePrivate(stateDir, { configDirs: [], dirs: ["/Users/k/code"] });
    const r = await tb.ctl("POST", "/control/private/reload");
    assert.equal(r.removed, 1);
    assert.equal((await w.next((m) => m.t === "session.removed")).sessionId, SESSION_ID);
    assert.equal((await w.request({ t: "sessions.list" })).sessions.length, 0);
    // And a hook from it later doesn't bring it back.
    await tb.ctl("POST", "/hook", hookFixture("UserPromptSubmit", tb.transcript));
    assert.equal((await w.request({ t: "sessions.list" })).sessions.length, 0);
    w.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("hook client: sends nothing for a private config dir or marked folder; normal sessions still arrive", async () => {
  const stateDir = tmpDir("state");
  const cfgDir = tmpDir("cfg");
  savePrivate(stateDir, { configDirs: [cfgDir], dirs: [] });
  const tb = await startBridge({ stateDir });
  const hook = (event: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) =>
    new Promise<number>((resolve) => {
      const env: Record<string, string | undefined> = { ...process.env, CLAUDE_WATCH_HOME: stateDir, CLAUDE_WATCH_HOOK_PORT: String(tb.bridge.hookPort), ...extraEnv };
      if (!extraEnv.CLAUDE_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
      delete env.CLAUDE_WATCH_INTERNAL;
      const child = spawn(process.execPath, [CLI, "hook", event], { env, stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end(JSON.stringify(payload));
      child.on("close", (code) => resolve(code ?? 1));
    });
  try {
    const base = hookFixture("SessionStart", tb.transcript);
    assert.equal(await hook("SessionStart", { ...base, session_id: OTHER_ID }, { CLAUDE_CONFIG_DIR: cfgDir }), 0);
    const marked = tmpDir("marked");
    fs.writeFileSync(path.join(marked, PRIVATE_MARKER), "");
    assert.equal(await hook("SessionStart", { ...base, session_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", cwd: marked }), 0);
    await sleep(200);
    assert.equal((await tb.ctl("GET", "/control/status")).sessions.length, 0, "nothing reached the bridge");
    assert.equal(await hook("SessionStart", base), 0);
    await waitFor(async () => (await tb.ctl("GET", "/control/status")).sessions.length === 1, 3000, "normal session arrives");
  } finally {
    await tb.bridge.stop();
  }
});

test("CLI: wristline private add, mark and remove; workers get a private data folder", async () => {
  const stateDir = tmpDir("state");
  saveAppsConfig(stateDir, [workerConfigFor("echo", path.join(ROOT, "examples", "echo-worker", "worker.mjs"), [])]);
  const tb = await startBridge({ stateDir, workerTimings: { registerTimeoutMs: 2000, healthEveryMs: 60_000, healthTimeoutMs: 1000, healthMisses: 3, backoffMinMs: 50, backoffMaxMs: 100, crashWindowMs: 60_000, maxCrashes: 3, shutdownGraceMs: 1000 } });
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CLAUDE_WATCH_HOME: stateDir, CLAUDE_WATCH_HOOK_PORT: String(tb.bridge.hookPort) } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  try {
    const dir = tmpDir("proj");
    assert.equal((await run("private", "add", dir)).code, 0);
    assert.equal((await run("private", "add-config", path.join(dir, "cfg"))).code, 0);
    let list = await run("private");
    assert.match(list.out, new RegExp(`Private folders: ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(list.out, /worker apps' data/);
    const got = await tb.ctl("GET", "/control/private");
    assert.deepEqual(got.dirs, [dir]);
    assert.equal((await run("private", "mark", dir)).code, 0);
    assert.ok(fs.existsSync(path.join(dir, PRIVATE_MARKER)));
    assert.equal((await run("private", "unmark", dir)).code, 0);
    assert.ok(!fs.existsSync(path.join(dir, PRIVATE_MARKER)));
    assert.equal((await run("private", "remove", dir)).code, 0);
    assert.equal((await run("private", "remove", dir)).code, 1);
    list = await run("private");
    assert.match(list.out, /Private folders: none/);

    await waitFor(async () => (await tb.ctl("GET", "/control/apps")).apps.some((a: any) => a.worker?.state === "running"), 5000, "worker up");
    const data = path.join(appsDataRoot(stateDir), "echo");
    assert.equal(fs.statSync(data).mode & 0o777, 0o700);
  } finally {
    await tb.bridge.stop();
  }
});
