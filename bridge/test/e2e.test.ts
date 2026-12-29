/**
 * End to end through the real CLI: `claude-watch start` and `claude-watch pair` as child processes,
 * the hook command fed with documented payloads on stdin, and the fake watch over the network.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { FakeWatch, generateCode } from "./fake-watch.js";
import { CLI, FIXTURES, SESSION_ID, makeClaudeDir, tmpDir, waitFor } from "./helpers.js";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function runCli(args: string[], env: NodeJS.ProcessEnv, stdin?: string, timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => {
      child.kill();
      reject(new Error(`cli ${args.join(" ")} timed out; stderr=${stderr}`));
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - t0 });
    });
    child.stdin.end(stdin ?? "");
  });
}

test("CLI end to end: start, pair, hooks, permission round trip, status, devices, unpair", async (t) => {
  const home = tmpDir("home");
  const { claudeDir, transcript } = makeClaudeDir(false);
  fs.writeFileSync(transcript, "");
  const wsPort = await freePort();
  const hookPort = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_WATCH_HOME: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_WATCH_PORT: String(wsPort),
    CLAUDE_WATCH_HOOK_PORT: String(hookPort),
    CLAUDE_WATCH_NAME: "E2E Mac",
    CLAUDE_WATCH_PERMISSION_TIMEOUT: "30",
    CLAUDE_WATCH_INSIGHTS: "0",
    CLAUDE_WATCH_TERMINAL: "0",
    CLAUDE_WATCH_AGENTS: "0",
    CLAUDE_WATCH_KEYCHAIN_ITEM: "claude-watch-deepgram-test-none",
  };
  delete env.TMUX_PANE;
  delete env.TMUX;
  delete env.CLAUDE_WATCH_SDK;

  // Hook with the bridge down: exits 0 fast, prints nothing.
  const down = await runCli(["hook", "PreToolUse"], env, fs.readFileSync(path.join(FIXTURES, "hook-PreToolUse.json"), "utf8"));
  assert.equal(down.code, 0);
  assert.equal(down.stdout, "");
  assert.ok(down.ms < 3000, `took ${down.ms} ms`);

  const bridge: ChildProcess = spawn(process.execPath, [CLI, "start", "--no-mdns", "--no-sdk"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let bridgeLog = "";
  bridge.stderr!.on("data", (d) => (bridgeLog += d));
  t.after(() => {
    bridge.kill("SIGTERM");
  });
  await waitFor(() => bridgeLog.includes("listening"), 10_000, "bridge start");
  // The bridge id is 8 random hex chars and is logged on purpose; about 1 run in 40 it is all digits
  // and looked like a pairing code. Mask it before looking for code-like numbers.
  const logWithoutBridgeId = bridgeLog.replace(/\bBridge [0-9a-f]{8}\b/g, "Bridge <id>");
  assert.ok(!logWithoutBridgeId.match(/\b\d{8}\b/), "no code-like secrets in the log");

  // Pair through the real `claude-watch pair` command, typing the code on its stdin.
  const code = generateCode();
  const pairProc = spawn(process.execPath, [CLI, "pair"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let pairOut = "";
  pairProc.stdout.on("data", (d) => (pairOut += d));
  await waitFor(() => pairOut.includes("type the code"), 5000, "pair prompt");
  const watchP = FakeWatch.pair(`ws://127.0.0.1:${wsPort}/v1`, code, "Galaxy Watch7");
  await waitFor(() => bridgeLog.includes("waiting for the code"), 5000, "watch held");
  pairProc.stdin.write(`${code.slice(0, 4)} ${code.slice(4)}\n`);
  const watch = await watchP;
  await new Promise((r) => pairProc.on("exit", r));
  assert.match(pairOut, /Paired with "Galaxy Watch7"/);
  assert.ok(!bridgeLog.includes(code), "pairing code never logged");
  assert.ok(!bridgeLog.includes(watch.creds!.deviceSecret), "secret never logged");
  t.after(() => watch.close());

  // `pair --qr` (QR only, review fix C2): no code prompt; the CLI waits and reports the QR pairing.
  const qrProc = spawn(process.execPath, [CLI, "pair", "--qr"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let qrOut = "";
  qrProc.stdout.on("data", (d) => (qrOut += d));
  await waitFor(() => qrOut.includes("Only this QR code pairs"), 5000, "QR-only notice");
  assert.ok(!qrOut.includes("Code:"), "no code prompt in a QR-only window");
  const qrSecret = new URL(qrOut.match(/wristline:\/\/pair\?\S+/)![0]).searchParams.get("s")!;
  const phone = await FakeWatch.pair(`ws://127.0.0.1:${wsPort}/v1`, qrSecret, "Phone (fake)");
  const qrExit = await new Promise((r) => qrProc.on("exit", r));
  assert.equal(qrExit, 0);
  assert.match(qrOut, /Paired with "Phone \(fake\)"/);
  assert.ok(!bridgeLog.includes(qrSecret), "QR secret never logged");
  // Forget the phone again so the rest of this test sees only the watch.
  assert.equal((await runCli(["unpair", phone.creds!.deviceId], env)).code, 0);
  await phone.waitClosed();

  // Hooks through the real hook command.
  const fixture = (ev: string) => fs.readFileSync(path.join(FIXTURES, `hook-${ev}.json`), "utf8").replace("__TRANSCRIPT__", transcript);
  const r1 = await runCli(["hook", "SessionStart"], { ...env, TMUX_PANE: "%42" }, fixture("SessionStart"));
  assert.equal(r1.code, 0);
  assert.equal(r1.stdout, "");
  // Startup discovery of the (empty) transcript can broadcast first, before the hook gives the cwd;
  // on a fast machine the watch is already connected by then. Wait for the hook's update.
  const upd = await watch.next((m) => m.t === "session.updated" && m.session.id === SESSION_ID && m.session.cwd !== "");
  assert.equal(upd.session.name, "demo-api");

  // Permission: hook blocks until the watch answers, then prints the documented decision JSON.
  const permP = runCli(["hook", "PermissionRequest"], env, fixture("PermissionRequest"), 40_000);
  const req = await watch.next((m) => m.t === "permission.request", 10_000);
  await watch.request({ t: "permission.respond", requestId: req.requestId, decision: "allow" });
  const perm = await permP;
  assert.equal(perm.code, 0);
  assert.deepEqual(JSON.parse(perm.stdout), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });

  // Deny path
  const permP2 = runCli(["hook", "PermissionRequest"], env, fixture("PermissionRequest"), 40_000);
  const req2 = await watch.next((m) => m.t === "permission.request", 10_000);
  await watch.request({ t: "permission.respond", requestId: req2.requestId, decision: "deny" });
  assert.deepEqual(JSON.parse((await permP2).stdout).hookSpecificOutput.decision, { behavior: "deny", message: "Denied from Wristline" });

  // Inside an SDK run the permission hook stays silent.
  const sdkRun = await runCli(["hook", "PermissionRequest"], { ...env, CLAUDE_WATCH_SDK: "1" }, fixture("PermissionRequest"));
  assert.equal(sdkRun.stdout, "");
  assert.ok(sdkRun.ms < 3000);

  const status = await runCli(["status"], env);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /Connected watches \(1\)/);
  assert.match(status.stdout, /demo-api/);

  const devices = await runCli(["devices"], env);
  assert.match(devices.stdout, new RegExp(watch.creds!.deviceId));
  assert.match(devices.stdout, /connected/);

  const unpair = await runCli(["unpair", watch.creds!.deviceId], env);
  assert.equal(unpair.code, 0);
  await watch.waitClosed();
  const devices2 = await runCli(["devices"], env);
  assert.match(devices2.stdout, /No paired watches/);

  bridge.kill("SIGTERM");
  await new Promise((r) => bridge.on("exit", r));
});

test("install-hooks via CLI on a temp settings file", async () => {
  const dir = tmpDir("cli-settings");
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }, null, 2));
  const r = await runCli(["install-hooks", "--yes", "--settings", file], process.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Backup saved/);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
  assert.equal(s.hooks.PermissionRequest[0].hooks[0].command, "claude-watch hook PermissionRequest");
  const noTty = await runCli(["uninstall-hooks", "--settings", file], process.env);
  assert.equal(noTty.code, 1); // refuses without a terminal or --yes
  const u = await runCli(["uninstall-hooks", "--yes", "--settings", file], process.env);
  assert.equal(u.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { permissions: { allow: ["Bash(npm test)"] } });
});
