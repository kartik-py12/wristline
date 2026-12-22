/**
 * Accounts: account folders, usage readings from the status line, alerts, switching and moving
 * sessions, and the CLI commands that go with them.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AccountStore, MAIN_ID, currentWindow, limitResetFromText, parseWindow, shellInit } from "../src/accounts.js";
import { AccountsHub } from "../src/accountsHub.js";
import { SessionStore } from "../src/sessions.js";
import { defaultLine, editStatusline, statuslinePayload } from "../src/statusline.js";
import { FakeWatch, generateCode } from "./fake-watch.js";
import { CLI, SESSION_ID, startBridge, tmpDir, waitFor, type TestBridge } from "./helpers.js";

function newStore(): { store: AccountStore; state: string; main: string } {
  const state = tmpDir("acct-state");
  const main = path.join(tmpDir("acct-home"), ".claude");
  fs.mkdirSync(path.join(main, "projects"), { recursive: true });
  fs.writeFileSync(path.join(main, "settings.json"), '{"hooks":{}}\n');
  fs.writeFileSync(path.join(main, "CLAUDE.md"), "# mine\n");
  return { store: new AccountStore(state, main), state, main };
}

test("accounts: main is always there; add links shared entries; folder maps back to the account", () => {
  const { store, state, main } = newStore();
  assert.deepEqual(
    store.list().map((a) => a.id),
    [MAIN_ID],
  );
  assert.equal(store.activeId, MAIN_ID);

  const dir = path.join(tmpDir("acct-dirs"), "work");
  const r = store.add("Work 1", dir);
  assert.equal(r.account.id, "work-1");
  assert.ok(r.linked.includes("projects") && r.linked.includes("settings.json") && r.linked.includes("CLAUDE.md"));
  assert.equal(fs.realpathSync(path.join(dir, "projects")), fs.realpathSync(path.join(main, "projects")));
  assert.equal(fs.lstatSync(path.join(dir, "settings.json")).isSymbolicLink(), true);
  // never the login or Claude Code's own config file
  assert.equal(fs.existsSync(path.join(dir, ".credentials.json")), false);
  assert.equal(fs.existsSync(path.join(dir, ".claude.json")), false);

  // folder -> account ("" and unset are main)
  assert.equal(store.forConfigDir("")?.id, MAIN_ID);
  assert.equal(store.forConfigDir(undefined)?.id, MAIN_ID);
  assert.equal(store.forConfigDir(dir + "/")?.id, "work-1");
  assert.equal(store.forConfigDir("/somewhere/else"), undefined);

  // the main account must run WITHOUT CLAUDE_CONFIG_DIR (its Keychain login is keyed to "no folder")
  assert.equal(store.envFor(store.get(MAIN_ID)!, { CLAUDE_CONFIG_DIR: "/x", PATH: "/bin" }).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(store.envFor(store.get("work-1")!, {}).CLAUDE_CONFIG_DIR, fs.realpathSync(dir));
  assert.deepEqual(store.envArgs(store.get(MAIN_ID)!), ["env", "-u", "CLAUDE_CONFIG_DIR"]);

  // duplicates and the main folder are refused
  assert.throws(() => store.add("work 1", path.join(dir, "..", "other")), /already an account/);
  assert.throws(() => store.add("Again", dir), /already uses that folder/);
  assert.throws(() => store.add("Main dir", main), /main account/);

  // a folder that already has its own projects/ keeps it (reported)
  const own = path.join(tmpDir("acct-dirs"), "own");
  fs.mkdirSync(path.join(own, "projects"), { recursive: true });
  const r2 = store.add("Own", own);
  assert.ok(r2.skipped.includes("projects"));
  assert.equal(fs.lstatSync(path.join(own, "projects")).isSymbolicLink(), false);

  // persisted (0600), switch, rename, remove
  store.setActive("work-1");
  const again = new AccountStore(state, main);
  assert.equal(again.activeId, "work-1");
  assert.equal(fs.statSync(again.accountsPath).mode & 0o777, 0o600);
  again.rename("work-1", "Office");
  assert.equal(again.find("office")?.id, "work-1");
  assert.throws(() => again.remove(MAIN_ID), /can't be removed/);
  again.remove("work-1");
  assert.equal(again.activeId, MAIN_ID);
  // the other store notices the file changed
  assert.equal(store.reloadIfChanged(), true);
  assert.equal(store.get("work-1"), undefined);
});

test("accounts: usage windows, reset, alerts once per level and period, limit marks", () => {
  const { store } = newStore();
  store.add("Spare", path.join(tmpDir("acct-dirs"), "spare"));
  const now = 1_800_000_000_000;
  // statusline windows: resets_at in epoch seconds
  const w = parseWindow({ used_percentage: 81.26, resets_at: now / 1000 + 3600 });
  assert.deepEqual(w, { pct: 81.3, resetsAt: now + 3600_000 });
  assert.equal(parseWindow({ used_percentage: "x" }), null);
  assert.deepEqual(parseWindow({ used_percentage: 140 }), { pct: 100, resetsAt: null });
  assert.deepEqual(currentWindow({ pct: 90, resetsAt: now - 1 }, now), { pct: 0, resetsAt: null });

  let r = store.recordUsage(MAIN_ID, w, { pct: 40, resetsAt: now + 86400_000 }, now);
  assert.equal(r.changed, true);
  assert.deepEqual(
    r.alerts.map((a) => [a.window, a.level]),
    [["five_hour", 80]],
  );
  assert.equal(r.alerts[0].suggest?.id, "spare");
  // same level again: no alert
  r = store.recordUsage(MAIN_ID, { pct: 85, resetsAt: now + 3600_000 }, null, now + 1000);
  assert.equal(r.alerts.length, 0);
  // 96 -> 95 alert; 100 -> limit alert
  assert.deepEqual(
    store.recordUsage(MAIN_ID, { pct: 96, resetsAt: now + 3600_000 }, null, now + 2000).alerts.map((a) => a.level),
    [95],
  );
  assert.deepEqual(
    store.recordUsage(MAIN_ID, { pct: 100, resetsAt: now + 3600_000 }, null, now + 3000).alerts.map((a) => a.level),
    [100],
  );
  let v = store.view(new Map(), now + 4000).find((x) => x.id === MAIN_ID)!;
  assert.equal(v.limited, true);
  assert.equal(v.limitedUntil, now + 3600_000);
  // next window: alerts again
  assert.deepEqual(
    store.recordUsage(MAIN_ID, { pct: 82, resetsAt: now + 4 * 3600_000 }, null, now + 3600_000 + 10).alerts.map((a) => a.level),
    [80],
  );
  // after the reset the old reading counts as 0
  v = store.view(new Map(), now + 5 * 3600_000).find((x) => x.id === MAIN_ID)!;
  assert.equal(v.fiveHour?.pct, 0);
  assert.equal(v.limited, false);

  // a session stopped by a limit marks the account until the reset in the message, or the 5h reset
  assert.equal(limitResetFromText("Claude AI usage limit reached|1800003600", now), now + 3600_000);
  assert.equal(limitResetFromText("rate limited", now), null);
  assert.equal(store.markLimited("spare", null, now), true);
  assert.equal(store.view(new Map(), now).find((x) => x.id === "spare")!.limited, true);
  assert.equal(store.roomiest(MAIN_ID, now), null); // spare is limited: nothing to suggest
  // a later reading under 100% clears it
  store.recordUsage("spare", { pct: 10, resetsAt: now + 3600_000 }, null, now + 60_000);
  assert.equal(store.view(new Map(), now + 60_000).find((x) => x.id === "spare")!.limited, false);
});

test("statusline: forwards only usage numbers; default line; install keeps and restores the user's own", async () => {
  const p = statuslinePayload(
    {
      session_id: "s1",
      transcript_path: "/secret/path.jsonl",
      workspace: { current_dir: "/Users/k/x" },
      rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600, extra: 1 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } },
    },
    "/Users/k/.claude-work",
  );
  assert.deepEqual(p, {
    session_id: "s1",
    config_dir: "/Users/k/.claude-work",
    rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } },
  });
  assert.equal(defaultLine("Work", { pct: 71.4, resetsAt: null }, { pct: 40, resetsAt: null }, "Opus"), "[Work] · Opus · 5h 71% · wk 40%");

  const state = tmpDir("sl-state");
  const settings = path.join(tmpDir("sl-claude"), "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: "~/bin/my-line.sh", padding: 1 }, model: "opus" }));
  const log = console.log;
  console.log = () => undefined;
  try {
    assert.equal(await editStatusline("install", { settingsPath: settings, yes: true, stateDir: state }), 0);
    let s = JSON.parse(fs.readFileSync(settings, "utf8"));
    assert.equal(s.statusLine.command, "claude-watch statusline");
    assert.equal(s.statusLine.padding, 1);
    assert.equal(s.model, "opus");
    assert.equal(new AccountStore(state, tmpDir("x")).statuslineNext, "~/bin/my-line.sh");
    // installing twice changes nothing
    assert.equal(await editStatusline("install", { settingsPath: settings, yes: true, stateDir: state }), 0);
    assert.equal(new AccountStore(state, tmpDir("x")).statuslineNext, "~/bin/my-line.sh");
    assert.equal(await editStatusline("uninstall", { settingsPath: settings, yes: true, stateDir: state }), 0);
    s = JSON.parse(fs.readFileSync(settings, "utf8"));
    assert.equal(s.statusLine.command, "~/bin/my-line.sh");
    assert.equal(new AccountStore(state, tmpDir("x")).statuslineNext, null);
  } finally {
    console.log = log;
  }
  assert.match(shellInit(), /claude\(\) \{[\s\S]*claude-watch accounts dir[\s\S]*command claude "\$@"/);
});

async function pairWatch(tb: TestBridge): Promise<FakeWatch> {
  const code = generateCode();
  await tb.ctl("POST", "/control/pair/open");
  const wp = FakeWatch.pair(tb.url, code);
  await waitFor(async () => (await tb.ctl("GET", "/control/pair/state")).waiting, 5000, "watch waiting");
  const r = await tb.ctl("POST", "/control/pair/attempt", { code }, 15000);
  assert.equal(r.ok, true, JSON.stringify(r));
  return wp;
}

test("bridge: status line readings, accounts on the watch, alerts, hooks tag sessions, switch from the watch", async () => {
  const main = path.join(tmpDir("br-home"), ".claude");
  fs.mkdirSync(path.join(main, "projects"), { recursive: true });
  const stateDir = tmpDir("br-state");
  const accounts = new AccountStore(stateDir, main);
  const workDir = path.join(tmpDir("br-dirs"), "work");
  accounts.add("Work", workDir);
  const tb = await startBridge({ stateDir, accounts });
  try {
    const w = await pairWatch(tb);
    let list = await w.request({ t: "accounts.list" });
    assert.equal(list.t, "accounts");
    assert.equal(list.activeId, MAIN_ID);
    assert.deepEqual(
      list.accounts.map((a: any) => [a.id, a.label, a.active, a.fiveHour]),
      [
        [MAIN_ID, "Main", true, null],
        ["work", "Work", false, null],
      ],
    );

    // a status line reading from a Work session
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const updated = w.next((m) => m.t === "accounts.updated" && m.accounts.find((a: any) => a.id === "work")?.fiveHour?.pct === 96);
    const alert = w.next((m) => m.t === "account.alert");
    const res = await tb.ctl("POST", "/statusline", { session_id: SESSION_ID, config_dir: workDir, rate_limits: { five_hour: { used_percentage: 96, resets_at: reset }, seven_day: { used_percentage: 30, resets_at: reset + 86400 } } });
    assert.equal(res.label, "Work");
    assert.equal(res.fiveHour.pct, 96);
    const al = await alert;
    assert.deepEqual([al.accountId, al.window, al.level, al.resetsAt, al.suggest?.id], ["work", "five_hour", 95, reset * 1000, MAIN_ID]);
    await updated;
    // persisted for the next bridge start
    assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "usage.json"), "utf8")).usage.work.fiveHour.pct, 96);

    // a hook from a session running in the Work folder tags the session
    await tb.ctl("POST", "/hook", { hook_event_name: "SessionStart", session_id: "acct-s1", cwd: "/tmp/x", _config_dir: workDir, _ts: Date.now() });
    await tb.ctl("POST", "/hook", { hook_event_name: "SessionStart", session_id: "acct-s2", cwd: "/tmp/y", _config_dir: "", _ts: Date.now() });
    await waitFor(() => tb.bridge.store.get("acct-s1")?.session.account === "work" && tb.bridge.store.get("acct-s2")?.session.account === MAIN_ID, 3000, "accounts on sessions");
    list = await w.request({ t: "accounts.list" });
    assert.equal(list.accounts.find((a: any) => a.id === "work").sessions, 1);

    // a turn stopped by a usage limit marks the session and the account
    tb.bridge.store.addEvent("acct-s1", { ts: Date.now(), kind: "error", text: `Claude AI usage limit reached|${reset}` });
    await waitFor(() => tb.bridge.store.get("acct-s1")?.session.limited === true, 3000, "limited");
    // assistant text that only talks about rate limits doesn't
    tb.bridge.store.addEvent("acct-s2", { ts: Date.now(), kind: "assistant_text", text: "I added a rate limit to the API." });
    assert.equal(tb.bridge.store.get("acct-s2")?.session.limited, false);

    // switch from the watch: active account changes, nobody's session stops
    const ack = await w.request({ t: "account.switch", accountId: "work" });
    assert.equal(ack.ok, true, JSON.stringify(ack));
    assert.equal(new AccountStore(stateDir, main).activeId, "work");
    assert.equal(tb.bridge.accounts.activeEnv({}).CLAUDE_CONFIG_DIR, fs.realpathSync(workDir));
    const bad = await w.request({ t: "account.switch", accountId: "nope" });
    assert.equal(bad.ok, false);
    // moving a session that's mid-turn is refused with a reason
    tb.bridge.store.patch("acct-s2", { status: "working" });
    const mv = await w.request({ t: "account.switch", accountId: "work", move: ["acct-s2"] });
    assert.equal(mv.ok, true);
    assert.equal(mv.moved[0].ok, false);
    assert.match(mv.moved[0].error, /Busy/);

    // CLI edits to accounts.json reach the watch within a tick
    const renamed = w.next((m) => m.t === "accounts.updated" && m.accounts.some((a: any) => a.label === "Office"), 6000);
    new AccountStore(stateDir, main).rename("work", "Office");
    await renamed;
    w.close();
  } finally {
    await tb.bridge.stop();
  }
});

test("hub: moving an idle session resumes it on the new account in tmux; limit-stopped ones continue", async () => {
  const { store: accounts, main } = newStore();
  const spare = accounts.add("Spare", path.join(tmpDir("acct-dirs"), "spare")).account;
  const store = new SessionStore(5);
  const enc = "-Users-k-code-pulse-api";
  fs.mkdirSync(path.join(main, "projects", enc), { recursive: true });
  const transcript = path.join(main, "projects", enc, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(transcript, "");
  const rec = store.ensure(SESSION_ID, { cwd: "/Users/k/code/pulse-api" });
  rec.transcriptPath = transcript;
  store.patch(SESSION_ID, { status: "waiting_input", account: MAIN_ID, limited: true });
  rec.tmuxPane = "%7";
  let paneOpen = true;
  const typed: string[] = [];
  const calls: string[][] = [];
  const hub = new AccountsHub({
    store,
    accounts,
    broadcast: () => undefined,
    refreshLive: async () => undefined,
    paneAlive: async () => paneOpen,
    typeInPane: async (_r, text) => {
      typed.push(text);
      paneOpen = false; // claude exits, the pane closes
    },
    runner: async (_bin, args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    claudeBin: "claude",
    exitWaitMs: 1000,
  });
  const r = await hub.switchTo(spare.id, [SESSION_ID, "unknown-id"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.moved[0], { sessionId: SESSION_ID, ok: true });
  assert.equal(r.moved[1].ok, false);
  assert.deepEqual(typed, ["/exit"]);
  const args = calls[0];
  assert.equal(args[0], "new-session");
  const dd = args.indexOf("--");
  assert.deepEqual(args.slice(dd + 1), ["env", `CLAUDE_CONFIG_DIR=${spare.configDir}`, "claude", "--resume", SESSION_ID, "Continue where you left off."]);
  assert.ok(args.includes("/Users/k/code/pulse-api"));
  assert.equal(store.get(SESSION_ID)?.session.account, spare.id);
  assert.equal(store.get(SESSION_ID)?.session.limited, false);
  assert.equal(accounts.activeId, spare.id);

  // a session whose history the target can't see is refused
  const own = accounts.add("Own", (() => {
    const d = path.join(tmpDir("acct-dirs"), "own");
    fs.mkdirSync(path.join(d, "projects"), { recursive: true });
    return d;
  })()).account;
  store.patch(SESSION_ID, { status: "waiting_input" });
  const r2 = await hub.switchTo(own.id, [SESSION_ID]);
  assert.match(r2.moved[0].error!, /can't see this session's history/);
  hub.close();
});

function runCli(args: string[], env: NodeJS.ProcessEnv, stdin = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => {
      child.kill();
      reject(new Error(`cli ${args.join(" ")} timed out; stderr=${stderr}`));
    }, 15_000);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

test("CLI: accounts add/use/dir/list and the statusline command, with and without the bridge", async () => {
  const home = tmpDir("cli-home");
  const main = path.join(home, ".claude");
  fs.mkdirSync(main, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_WATCH_HOME: path.join(home, ".claude-watch"), CLAUDE_WATCH_MAIN_DIR: main, CLAUDE_WATCH_HOOK_PORT: "1" };
  delete env.CLAUDE_CONFIG_DIR;
  const workDir = path.join(home, ".claude-work");
  let r = await runCli(["accounts", "add", "Work", "--dir", workDir], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Added "Work"/);
  r = await runCli(["accounts", "dir"], env);
  assert.equal(r.stdout, ""); // main is active: no folder
  r = await runCli(["accounts", "use", "work"], env);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(["accounts", "dir"], env);
  assert.equal(r.stdout.trim(), fs.realpathSync(workDir));
  r = await runCli(["accounts", "use", "nobody"], env);
  assert.equal(r.code, 1);

  // statusline with the bridge down: prints the default line from the files, exits 0 fast
  const input = JSON.stringify({ session_id: "x", model: { display_name: "Opus" }, rate_limits: { five_hour: { used_percentage: 12, resets_at: Math.floor(Date.now() / 1000) + 600 } } });
  r = await runCli(["statusline"], { ...env, CLAUDE_CONFIG_DIR: workDir }, input);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "[Work] · Opus");

  // with a bridge: the reading is recorded and shown
  const tb = await startBridge({ stateDir: env.CLAUDE_WATCH_HOME, accounts: new AccountStore(env.CLAUDE_WATCH_HOME, main) });
  try {
    const benv = { ...env, CLAUDE_WATCH_HOOK_PORT: String(tb.bridge.hookPort) };
    r = await runCli(["statusline"], { ...benv, CLAUDE_CONFIG_DIR: workDir }, input);
    assert.equal(r.stdout.trim(), "[Work] · Opus · 5h 12%");
    assert.equal(tb.bridge.accounts.view().accounts.find((a) => a.id === "work")?.fiveHour?.pct, 12);
    // the user's own status line runs after ours, with the same stdin
    new AccountStore(env.CLAUDE_WATCH_HOME, main).setStatuslineNext("cat >/dev/null; echo mine");
    r = await runCli(["statusline"], { ...benv, CLAUDE_CONFIG_DIR: workDir }, input);
    assert.equal(r.stdout.trim(), "mine");
    r = await runCli(["accounts"], benv);
    assert.match(r.stdout, /\*\s+Work\s+12%/);
    // the hook command tags the account folder
    r = await runCli(["hook", "SessionStart"], { ...benv, CLAUDE_CONFIG_DIR: workDir }, JSON.stringify({ hook_event_name: "SessionStart", session_id: "cli-s1", cwd: "/tmp" }));
    await waitFor(() => tb.bridge.store.get("cli-s1")?.session.account === "work", 3000, "hook account");
  } finally {
    await tb.bridge.stop();
  }
});
