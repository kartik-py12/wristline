import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { statePath } from "../src/state.js";
import { FakeWatch, HandshakeError, generateCode, type WatchCreds } from "./fake-watch.js";
import { InsightService } from "../src/insight.js";
import { TerminalApp } from "../src/terminal.js";
import { SESSION_ID, hookFixture, sleep, startBridge, waitFor, type TestBridge } from "./helpers.js";

async function pairWatch(tb: TestBridge, code = generateCode()): Promise<FakeWatch> {
  await tb.ctl("POST", "/control/pair/open");
  const wp = FakeWatch.pair(tb.url, code);
  await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "watch waiting");
  const r = await tb.ctl("POST", "/control/pair/attempt", { code }, 15000);
  assert.equal(r.ok, true, JSON.stringify(r));
  return wp;
}

test("pairing: window, wrong code, success, single use, state file 0600", async () => {
  const tb = await startBridge();
  try {
    // closed window
    await assert.rejects(FakeWatch.pair(tb.url, "12345678"), (e: any) => e instanceof HandshakeError && e.code === "not_pairing");

    await tb.ctl("POST", "/control/pair/open");
    // no watch yet: doesn't count as a wrong code
    let r = await tb.ctl("POST", "/control/pair/attempt", { code: "11112222" });
    assert.equal(r.reason, "no_watch");
    // malformed code rejected without counting
    r = await tb.ctl("POST", "/control/pair/attempt", { code: "123" });
    assert.equal(r.reason, "format");

    // wrong code
    const p1 = FakeWatch.pair(tb.url, "48217730");
    p1.catch(() => undefined);
    await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "waiting");
    // a second watch can't jump in while one is held
    await assert.rejects(FakeWatch.pair(tb.url, "00000000"), (e: any) => e.code === "not_pairing");
    r = await tb.ctl("POST", "/control/pair/attempt", { code: "4821 7731" });
    assert.equal(r.reason, "bad_code");
    assert.equal(r.attemptsLeft, 2);
    await assert.rejects(p1, (e: any) => e instanceof HandshakeError && e.code === "bad_code");

    // right code (new code from the watch)
    const p2 = FakeWatch.pair(tb.url, "55501234");
    await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "waiting");
    r = await tb.ctl("POST", "/control/pair/attempt", { code: "5550 1234" });
    assert.equal(r.ok, true);
    const w = await p2;
    assert.match(w.creds!.deviceId, /^[0-9a-f-]{36}$/);
    assert.equal(Buffer.from(w.creds!.deviceSecret, "base64").length, 32);
    assert.equal(w.creds!.name, "Test Mac");
    assert.equal(w.creds!.bridgeId, tb.bridge.bridgeId);
    // the pair connection is usable right away
    assert.equal((await w.request({ t: "ping" })).t, "pong");

    // window closed after success (single use)
    assert.equal((await tb.ctl("GET", "/control/pair/state")).open, false);
    await assert.rejects(FakeWatch.pair(tb.url, "55501234"), (e: any) => e.code === "not_pairing");

    const mode = fs.statSync(statePath(tb.stateDir)).mode & 0o777;
    assert.equal(mode, 0o600);
    const st = JSON.parse(fs.readFileSync(statePath(tb.stateDir), "utf8"));
    assert.equal(st.devices.length, 1);
    assert.equal(st.devices[0].deviceId, w.creds!.deviceId);
    w.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("pairing: 3 wrong codes close the window", async () => {
  const tb = await startBridge();
  try {
    await tb.ctl("POST", "/control/pair/open");
    for (let i = 0; i < 3; i++) {
      const p = FakeWatch.pair(tb.url, "99990000");
      p.catch(() => undefined);
      await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "waiting");
      const r = await tb.ctl("POST", "/control/pair/attempt", { code: `1234000${i}` });
      assert.equal(r.ok, false);
      if (i < 2) assert.equal(r.reason, "bad_code");
      else assert.equal(r.reason, "locked");
      await assert.rejects(p);
    }
    assert.equal((await tb.ctl("GET", "/control/pair/state")).open, false);
    await assert.rejects(FakeWatch.pair(tb.url, "99990000"), (e: any) => e.code === "not_pairing");
  } finally {
    await tb.bridge.stop();
  }
});

test("auth: good secret works; bad secret / unknown device rejected; rate limit", async () => {
  const tb = await startBridge();
  try {
    const w = await pairWatch(tb);
    const creds = w.creds!;
    w.close();
    const a = await FakeWatch.auth(tb.url, creds);
    assert.equal((await a.request({ t: "ping" })).t, "pong");
    a.close();
    const bad: WatchCreds = { ...creds, deviceSecret: Buffer.alloc(32, 7).toString("base64") };
    await assert.rejects(FakeWatch.auth(tb.url, bad), (e: any) => e.code === "bad_device");
    await assert.rejects(FakeWatch.auth(tb.url, { ...creds, deviceId: "nope" }), (e: any) => e.code === "bad_device");
    // 5 failures from one IP block it
    for (let i = 0; i < 3; i++) await assert.rejects(FakeWatch.auth(tb.url, bad));
    await assert.rejects(FakeWatch.auth(tb.url, creds), /429|closed|Unexpected server response/);
    const st = await tb.ctl("GET", "/control/devices");
    assert.equal(st.devices.length, 1);
  } finally {
    await tb.bridge.stop();
  }
});

test("encrypted channel: bad counter and replay close the connection; unknown types get an error", async () => {
  const tb = await startBridge();
  try {
    const w = await pairWatch(tb);
    const err = await w.request({ t: "no.such.thing" });
    assert.equal(err.t, "error");
    assert.equal(err.code, "unknown_type");
    w.ws.send(w.seal({ t: "ping", id: "x" }, 99n));
    assert.ok((await w.waitClosed()) >= 1000);

    const w2 = await FakeWatch.auth(tb.url, w.creds!);
    const f = w2.seal({ t: "ping", id: "a" });
    w2.ws.send(f);
    await w2.next((m) => m.id === "a");
    w2.ws.send(f); // replay
    await w2.waitClosed();
    // plaintext after handshake is rejected too
    const w3 = await FakeWatch.auth(tb.url, w.creds!);
    w3.ws.send(JSON.stringify({ t: "ping", id: "p" }));
    await w3.waitClosed();
  } finally {
    await tb.bridge.stop();
  }
});

test("sessions: hooks + transcript -> list, subscribe snapshot, live events, updates", async () => {
  const tb = await startBridge();
  try {
    const w = await pairWatch(tb);
    fs.writeFileSync(tb.transcript, "");
    await tb.ctl("POST", "/hook", hookFixture("SessionStart", tb.transcript));
    const upd = await w.next((m) => m.t === "session.updated" && m.session.id === SESSION_ID);
    assert.equal(upd.session.status, "waiting_input");
    assert.equal(upd.session.name, "pulse-api");
    assert.equal(upd.session.model, "opus");

    let list = await w.request({ t: "sessions.list" });
    assert.equal(list.t, "sessions");
    assert.ok(list.sessions.some((s: any) => s.id === SESSION_ID));

    const snap = await w.request({ t: "session.subscribe", sessionId: SESSION_ID });
    assert.equal(snap.t, "session.snapshot");
    assert.equal(snap.session.id, SESSION_ID);
    assert.ok(snap.events.some((e: any) => e.kind === "status" && e.text === "Session started"));

    await tb.ctl("POST", "/hook", hookFixture("UserPromptSubmit", tb.transcript));
    await tb.ctl("POST", "/hook", hookFixture("PreToolUse", tb.transcript));
    const working = await w.next((m) => m.t === "session.updated" && m.session.activity === "Running npm test");
    assert.equal(working.session.status, "working");

    // the transcript grows: rich events stream to the subscriber
    fs.appendFileSync(tb.transcript, fs.readFileSync(new URL("../../test/fixtures/transcript.jsonl", import.meta.url), "utf8").split("\n").slice(0, 9).join("\n") + "\n");
    const ev = await w.next((m) => m.t === "session.event" && m.event.kind === "tool_use" && m.event.tool === "Bash");
    assert.equal(ev.event.text, "Running npm test");
    const todos = await w.next((m) => m.t === "session.updated" && m.session.todos.length === 2, 5000);
    assert.equal(todos.session.todos[0].status, "in_progress");

    await tb.ctl("POST", "/hook", hookFixture("Stop", tb.transcript));
    const stopped = await w.next((m) => m.t === "session.updated" && m.session.status === "waiting_input" && m.session.lastMessage.startsWith("Tests pass"));
    assert.equal(stopped.session.activity, "Waiting for you");
    // a late async PreToolUse from the finished turn doesn't flip it back to working
    await tb.ctl("POST", "/hook", { ...hookFixture("PreToolUse", tb.transcript), _ts: Date.now() - 60_000 });
    await sleep(100);
    assert.equal(tb.bridge.store.get(SESSION_ID)!.session.status, "waiting_input");

    await tb.ctl("POST", "/hook", hookFixture("SessionEnd", tb.transcript));
    await w.next((m) => m.t === "session.updated" && m.session.status === "ended");
    w.send({ t: "session.unsubscribe", sessionId: SESSION_ID });
    list = await w.request({ t: "sessions.list" });
    assert.equal(list.sessions.find((s: any) => s.id === SESSION_ID).status, "ended");
    const missing = await w.request({ t: "session.subscribe", sessionId: "nope" });
    assert.equal(missing.code, "unknown_session");
  } finally {
    await tb.bridge.stop();
  }
});

test("discovery: transcripts modified in the last 24 h appear as idle sessions", async () => {
  const tb = await startBridge({ withTranscript: true });
  try {
    const rec = tb.bridge.store.get(SESSION_ID);
    assert.ok(rec);
    assert.equal(rec!.session.status, "idle");
    assert.equal(rec!.session.lastMessage, "Tests pass. I'll commit next.");
    assert.equal(rec!.session.branch, "feat/auth");
    const w = await pairWatch(tb);
    const snap = await w.request({ t: "session.subscribe", sessionId: SESSION_ID });
    assert.ok(snap.events.length >= 8 && snap.events.length <= 50);
    assert.ok(snap.events[0].ts <= snap.events.at(-1).ts, "oldest first");
    // macOS mtimes have sub-millisecond fractions; a real watch parses epoch ms as Long and drops the
    // whole connection on "1797775526006.8647". Rediscover with such an mtime and check the wire.
    tb.bridge.store.remove(SESSION_ID);
    const t = (Date.now() + 5000) / 1000 + 0.0001234;
    fs.utimesSync(tb.transcript, t, t);
    await tb.bridge.discover();
    const list = await w.request({ t: "sessions.list" });
    const s = list.sessions.find((x: any) => x.id === SESSION_ID);
    assert.ok(s, "rediscovered");
    for (const k of ["startedAt", "lastActivityAt"]) assert.ok(Number.isInteger(s[k]), `${k} = ${s[k]}`);
  } finally {
    await tb.bridge.stop();
  }
});

test("permissions via hook: allow, deny with message, timeout, no watch, terminal took over", async () => {
  const tb = await startBridge({ permissionTimeoutS: 1 });
  try {
    // no watch connected: immediate empty answer -> terminal prompt
    const t0 = Date.now();
    let r = await tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript));
    assert.deepEqual(r, {});
    assert.ok(Date.now() - t0 < 1000);

    const w = await pairWatch(tb);
    // allow
    let hookRes = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    let req = await w.next((m) => m.t === "permission.request");
    assert.equal(req.tool, "Bash");
    assert.equal(req.summary, "Run: rm -rf node_modules");
    assert.equal(req.sessionId, SESSION_ID);
    assert.ok(req.expiresAt > Date.now());
    const pend = await w.next((m) => m.t === "session.updated" && m.session.status === "needs_permission");
    assert.equal(pend.session.pendingPermissionId, req.requestId);
    let ack = await w.request({ t: "permission.respond", requestId: req.requestId, decision: "allow" });
    assert.equal(ack.ok, true);
    assert.deepEqual(await hookRes, { decision: "allow" });
    let res = await w.next((m) => m.t === "permission.resolved" && m.requestId === req.requestId);
    assert.equal(res.decision, "allow");
    assert.equal(res.by, "watch");
    // answering twice fails cleanly
    ack = await w.request({ t: "permission.respond", requestId: req.requestId, decision: "deny" });
    assert.equal(ack.ok, false);

    // deny with message
    hookRes = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    req = await w.next((m) => m.t === "permission.request");
    await w.request({ t: "permission.respond", requestId: req.requestId, decision: "deny", message: "not now" });
    assert.deepEqual(await hookRes, { decision: "deny", message: "not now" });

    // timeout (1 s in this test)
    hookRes = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    req = await w.next((m) => m.t === "permission.request");
    assert.deepEqual(await hookRes, {});
    res = await w.next((m) => m.t === "permission.resolved" && m.requestId === req.requestId);
    assert.equal(res.decision, "timeout");
    assert.equal(res.by, "timeout");

    // terminal took over: the hook process disappears, then the tool runs
    const ac = new AbortController();
    const body = JSON.stringify(hookFixture("PermissionRequest", tb.transcript));
    const token = fs.readFileSync(`${tb.stateDir}/control.token`, "utf8").trim();
    const p = fetch(`http://127.0.0.1:${tb.bridge.hookPort}/hook`, { method: "POST", body, headers: { "x-claude-watch-token": token }, signal: ac.signal }).catch(() => null);
    req = await w.next((m) => m.t === "permission.request");
    ac.abort();
    await p;
    await sleep(100);
    await tb.ctl("POST", "/hook", hookFixture("PostToolUse", tb.transcript, { tool_name: "Bash" }));
    res = await w.next((m) => m.t === "permission.resolved" && m.requestId === req.requestId);
    assert.equal(res.by, "terminal");
    assert.equal(res.decision, "allow");

    // a watch that connects later sees requests still pending
    hookRes = tb.ctl("POST", "/hook", hookFixture("PermissionRequest", tb.transcript), 10_000);
    req = await w.next((m) => m.t === "permission.request");
    const w2 = await FakeWatch.auth(tb.url, w.creds!);
    const again = await w2.next((m) => m.t === "permission.request");
    assert.equal(again.requestId, req.requestId);
    await w2.request({ t: "permission.respond", requestId: req.requestId, decision: "allow" });
    assert.deepEqual(await hookRes, { decision: "allow" });
  } finally {
    await tb.bridge.stop();
  }
});

test("control port requires the token and refuses browser origins", async () => {
  const tb = await startBridge();
  try {
    let r = await fetch(`http://127.0.0.1:${tb.bridge.hookPort}/control/status`);
    assert.equal(r.status, 401);
    const token = fs.readFileSync(`${tb.stateDir}/control.token`, "utf8").trim();
    r = await fetch(`http://127.0.0.1:${tb.bridge.hookPort}/control/status`, { headers: { "x-claude-watch-token": token, origin: "http://evil.example" } });
    assert.equal(r.status, 403);
    const s = await tb.ctl("GET", "/control/status");
    assert.equal(s.bridgeId, tb.bridge.bridgeId);
    assert.equal(fs.statSync(`${tb.stateDir}/control.token`).mode & 0o777, 0o600);
  } finally {
    await tb.bridge.stop();
  }
});

function haveTmux(): boolean {
  try {
    execFileSync("tmux", ["-V"]);
    return true;
  } catch {
    return false;
  }
}

test("prompt.send and session.interrupt through a real tmux pane (non-default socket)", { skip: !haveTmux() && "tmux not installed" }, async () => {
  const tb = await startBridge();
  const sock = `${tb.stateDir}/tmux.sock`;
  const tmux = (...a: string[]) => execFileSync("tmux", ["-S", sock, ...a], { encoding: "utf8" });
  try {
    tmux("new-session", "-d", "-s", "cwtest", "-x", "200", "-y", "20", "cat");
    const pane = tmux("display-message", "-p", "-t", "cwtest", "#{pane_id}").trim();
    const w = await pairWatch(tb);
    await tb.ctl("POST", "/hook", hookFixture("SessionStart", tb.transcript, { _tmux_pane: pane, _tmux_socket: sock }));
    const upd = await w.next((m) => m.t === "session.updated" && m.session.controllable.tmux === true);
    assert.equal(upd.session.controllable.sdk, false);
    const ack = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "fix the failing test\nplease" });
    assert.deepEqual(ack, { t: "ack", id: ack.id, ok: true, via: "tmux" });
    const screen = await waitFor(() => {
      const s = tmux("capture-pane", "-p", "-t", pane);
      return s.includes("fix the failing test please") ? s : "";
    }, 3000, "text in pane");
    assert.ok(screen);
    const intr = await w.request({ t: "session.interrupt", sessionId: SESSION_ID });
    assert.equal(intr.ok, true);
    assert.equal(intr.via, "tmux");
    // While a terminal permission dialog is up, typing is refused (Enter could answer the dialog).
    await tb.ctl("POST", "/hook", hookFixture("Notification", tb.transcript));
    await w.next((m) => m.t === "session.updated" && m.session.status === "needs_permission");
    const blocked = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "yes" });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /permission/);
    await tb.ctl("POST", "/hook", hookFixture("PostToolUse", tb.transcript));
    await w.next((m) => m.t === "session.updated" && m.session.status === "working");
    // pane gone -> clean failure
    tmux("kill-server");
    const ack2 = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "hello" });
    assert.equal(ack2.ok, false);
    assert.match(ack2.error, /tmux|SDK/);
    const bad = await w.request({ t: "prompt.send", sessionId: "unknown", text: "x" });
    assert.equal(bad.ok, false);
  } finally {
    try {
      tmux("kill-server");
    } catch {
      /* gone */
    }
    await tb.bridge.stop();
  }
});

test("SDK delivery for idle sessions routes canUseTool to the watch", async () => {
  const calls: any[] = [];
  const fakeSdk = {
    query({ prompt, options }: any) {
      calls.push({ prompt, options });
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: options.resume };
        const d = await options.canUseTool("Bash", { command: "git push" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" });
        calls.push({ decision: d });
        yield { type: "result", subtype: "success", is_error: false, result: "ok" };
      })();
    },
  };
  const tb = await startBridge({ withTranscript: true, sdk: true, sdkLoader: async () => fakeSdk });
  try {
    const w = await pairWatch(tb);
    let list = await w.request({ t: "sessions.list" });
    const s = list.sessions.find((x: any) => x.id === SESSION_ID);
    assert.equal(s.status, "idle");
    assert.deepEqual(s.controllable, { tmux: false, sdk: true, terminal: false, agent: false });
    const ack = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "push it" });
    assert.equal(ack.ok, true);
    assert.equal(ack.via, "sdk");
    const req = await w.next((m) => m.t === "permission.request");
    assert.equal(req.summary, "Run: git push");
    await w.request({ t: "permission.respond", requestId: req.requestId, decision: "deny", message: "no pushing" });
    await waitFor(() => calls.find((c) => c.decision), 3000, "decision");
    assert.deepEqual(calls.find((c) => c.decision).decision, { behavior: "deny", message: "no pushing" });
    assert.equal(calls[0].prompt, "push it");
    assert.equal(calls[0].options.resume, SESSION_ID);
    assert.equal(calls[0].options.env.CLAUDE_WATCH_SDK, "1");
    await waitFor(() => !tb.bridge.store.get(SESSION_ID)!.sdkRunning, 3000, "sdk done");
    assert.equal(tb.bridge.store.get(SESSION_ID)!.session.status, "idle");
  } finally {
    await tb.bridge.stop();
  }
});

test("SDK delivery is refused while a live Claude Code process has the session open", async () => {
  const calls: any[] = [];
  const fakeSdk = { query: (a: any) => (calls.push(a), (async function* () {})()) };
  const tb = await startBridge({ withTranscript: true, sdk: true, sdkLoader: async () => fakeSdk });
  try {
    // Claude Code's own marker for a running session: ~/.claude/sessions/<pid>.json (our pid is alive).
    fs.mkdirSync(path.join(tb.claudeDir, "sessions"), { recursive: true });
    const marker = path.join(tb.claudeDir, "sessions", `${process.pid}.json`);
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, sessionId: SESSION_ID, cwd: "/x", kind: "interactive" }));
    const w = await pairWatch(tb);
    const ack = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "hi" });
    assert.equal(ack.ok, false);
    assert.match(ack.error, /still open in a terminal/);
    assert.equal(calls.length, 0);
    await waitFor(async () => (await w.request({ t: "sessions.list" })).sessions.find((x: any) => x.id === SESSION_ID).controllable.sdk === false, 3000, "sdk off");
    // Process gone (stale marker with a dead pid): headless resume works again.
    fs.writeFileSync(marker, JSON.stringify({ pid: 2 ** 22 + 12345, sessionId: SESSION_ID }));
    const ack2 = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "hi" });
    assert.equal(ack2.ok, true);
    assert.equal(ack2.via, "sdk");
  } finally {
    await tb.bridge.stop();
  }
});

test("after a bridge restart, a live session is found again in its tmux pane", async () => {
  const sent: string[] = [];
  const tmux = {
    listPanes: async () => [{ pane: "%7", pid: process.pid }],
    paneAlive: async (r: any) => r.pane === "%7",
    sendPrompt: async (_r: any, text: string) => void sent.push(text),
    sendEscape: async () => undefined,
    available: async () => true,
  } as any;
  const marker = (dir: string) => {
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SESSION_ID }));
  };
  const tb = await startBridge({ withTranscript: true, tmux, discover: false });
  try {
    marker(tb.claudeDir);
    await tb.bridge.discover();
    const w = await pairWatch(tb);
    const s = (await w.request({ t: "sessions.list" })).sessions.find((x: any) => x.id === SESSION_ID);
    assert.deepEqual(s.controllable, { tmux: true, sdk: false, terminal: false, agent: false });
    const ack = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "run the tests" });
    assert.deepEqual([ack.ok, ack.via], [true, "tmux"]);
    assert.deepEqual(sent, ["run the tests"]);
  } finally {
    await tb.bridge.stop();
  }
});

test("insight: pushed to subscribers after subscribe, cached until the session moves on; history pages back", async () => {
  const prompts: string[] = [];
  const insights = new InsightService(async (p) => {
    prompts.push(p);
    return 'Sure:\n{"summary":"Fixed the login test; waiting for you.","replies":["Run the tests","Commit it","Run the tests","Open a PR","Explain the fix"]}';
  }, true);
  const tb = await startBridge({ withTranscript: true, insights });
  try {
    const w = await pairWatch(tb);
    await w.request({ t: "session.subscribe", sessionId: SESSION_ID });
    const ins = await w.next((m) => m.t === "session.insight" && !m.pending && m.summary, 3000);
    assert.equal(ins.summary, "Fixed the login test; waiting for you.");
    assert.deepEqual(ins.replies, ["Run the tests", "Commit it", "Open a PR", "Explain the fix"]); // de-duplicated, max 4
    assert.match(prompts[0], /Project: pulse-api/);
    assert.match(prompts[0], /USER: /);
    // Asking again with nothing new: answered from cache, no new model call.
    const again = await w.request({ t: "session.insight", sessionId: SESSION_ID });
    assert.equal(again.pending, false);
    assert.equal(again.summary, ins.summary);
    assert.equal(prompts.length, 1);

    // History: newest page first, then older with `before`, inclusive of the boundary timestamp.
    const p1 = await w.request({ t: "session.history", sessionId: SESSION_ID, limit: 4 });
    assert.equal(p1.events.length, 4);
    assert.equal(p1.more, true);
    const p2 = await w.request({ t: "session.history", sessionId: SESSION_ID, before: p1.events[0].ts, limit: 100 });
    assert.ok(p2.events.length >= 1 && p2.more === false);
    assert.ok(p2.events.every((e: any) => e.ts <= p1.events[0].ts));
  } finally {
    await tb.bridge.stop();
  }
});

test("a live session in a Terminal.app tab gets prompts typed there (stubbed osascript)", async () => {
  const calls: string[][] = [];
  const runner = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === "ps") return { code: 0, stdout: "ttys042\n", stderr: "" };
    if (cmd === "osascript") return { code: 0, stdout: args[3] === "probe" ? "found" : "typed", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const tb = await startBridge({ withTranscript: true, terminal: new TerminalApp(runner as any, true), discover: false });
  try {
    fs.mkdirSync(path.join(tb.claudeDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(tb.claudeDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SESSION_ID }));
    await tb.bridge.discover();
    const w = await pairWatch(tb);
    const s = (await w.request({ t: "sessions.list" })).sessions.find((x: any) => x.id === SESSION_ID);
    assert.deepEqual(s.controllable, { tmux: false, sdk: false, terminal: true, agent: false });
    const ack = await w.request({ t: "prompt.send", sessionId: SESSION_ID, text: "run the\ntests" });
    assert.deepEqual([ack.ok, ack.via], [true, "terminal"]);
    const typed = calls.find((c) => c[0] === "osascript" && c[4] === "type")!;
    assert.deepEqual(typed.slice(3), ["/dev/ttys042", "type", "run the tests"]); // text passed as an argument
    const stop = await w.request({ t: "session.interrupt", sessionId: SESSION_ID });
    assert.deepEqual([stop.ok, stop.via], [true, "terminal"]);
  } finally {
    await tb.bridge.stop();
  }
});

test("stt: no key -> clear error; with key -> proxied to (fake) Deepgram", async () => {
  const saved = { key: process.env.DEEPGRAM_API_KEY, url: process.env.CLAUDE_WATCH_DEEPGRAM_URL };
  delete process.env.DEEPGRAM_API_KEY;
  const tb = await startBridge();
  const dg = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => dg.once("listening", r));
  const seen: { auth?: string; query?: URLSearchParams; bytes: number; closeStream: boolean } = { bytes: 0, closeStream: false };
  dg.on("connection", (ws: WebSocket, req) => {
    seen.auth = req.headers.authorization;
    seen.query = new URL(req.url!, "http://x").searchParams;
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        seen.bytes += data.length;
        if (seen.bytes === 3200) ws.send(JSON.stringify({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: "run the" }] } }));
        if (seen.bytes === 6400) ws.send(JSON.stringify({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "Run the tests." }] } }));
        return;
      }
      const m = JSON.parse(data.toString());
      if (m.type === "CloseStream") {
        seen.closeStream = true;
        ws.send(JSON.stringify({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "Then commit." }] } }));
        ws.send(JSON.stringify({ type: "Metadata" }));
        ws.close();
      }
    });
  });
  try {
    const w = await pairWatch(tb);
    let ack = await w.request({ t: "stt.start", streamId: "s1", sampleRate: 16000, encoding: "linear16", channels: 1 });
    assert.equal(ack.ok, false);
    assert.match(ack.error, /No Deepgram key/);

    process.env.DEEPGRAM_API_KEY = "test-key";
    process.env.CLAUDE_WATCH_DEEPGRAM_URL = `ws://127.0.0.1:${(dg.address() as any).port}/v1/listen`;
    ack = await w.request({ t: "stt.start", streamId: "s2", sampleRate: 16000, encoding: "linear16", channels: 1, language: "en" });
    assert.equal(ack.ok, true, ack.error);
    assert.equal(seen.auth, "Token test-key");
    for (const [k, v] of Object.entries({ model: "nova-3", encoding: "linear16", sample_rate: "16000", channels: "1", interim_results: "true", smart_format: "true", language: "en" }))
      assert.equal(seen.query!.get(k), v, k);
    const chunk = Buffer.alloc(3200).toString("base64"); // 100 ms of 16 kHz PCM16
    w.send({ t: "stt.audio", streamId: "s2", data: chunk });
    const r1 = await w.next((m) => m.t === "stt.result");
    assert.deepEqual([r1.text, r1.isFinal], ["run the", false]);
    w.send({ t: "stt.audio", streamId: "s2", data: chunk });
    const r2 = await w.next((m) => m.t === "stt.result");
    assert.deepEqual([r2.text, r2.isFinal], ["Run the tests.", false]);
    w.send({ t: "stt.stop", streamId: "s2" });
    const r3 = await w.next((m) => m.t === "stt.result" && m.isFinal === true);
    assert.equal(r3.text, "Run the tests. Then commit.");
    const end = await w.next((m) => m.t === "stt.end");
    assert.equal(end.streamId, "s2");
    assert.equal(seen.closeStream, true);
    assert.equal(seen.bytes, 6400);
  } finally {
    if (saved.key === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = saved.key;
    if (saved.url === undefined) delete process.env.CLAUDE_WATCH_DEEPGRAM_URL;
    else process.env.CLAUDE_WATCH_DEEPGRAM_URL = saved.url;
    dg.close();
    await tb.bridge.stop();
  }
});
