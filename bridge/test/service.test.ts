/**
 * `wristline service`: the launchd plist and the launchctl calls, checked without a Mac.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  LEGACY_LABEL,
  SERVICE_LABEL,
  agentPath,
  buildPlist,
  installService,
  plistPath,
  restartService,
  serviceStatus,
  uninstallService,
  type ServiceEnv,
} from "../src/service.js";
import { tmpDir } from "./helpers.js";

function fakeEnv(over: Partial<ServiceEnv> = {}): ServiceEnv & { calls: string[][]; next: Map<string, { code: number; out: string }> } {
  const calls: string[][] = [];
  const next = new Map<string, { code: number; out: string }>();
  return {
    home: tmpDir("svc-home"),
    uid: 501,
    platform: "darwin",
    path: "/Users/me/.nvm/versions/node/v22/bin:/usr/bin",
    node: "/opt/homebrew/bin/node",
    cli: "/opt/homebrew/lib/node_modules/wristline-bridge/dist/src/cli.js",
    calls,
    next,
    launchctl(args) {
      calls.push(args);
      return next.get(args[0]) ?? { code: 0, out: "" };
    },
    ...over,
  };
}

test("service: plist runs `start` with absolute node + cli paths, keeps alive, escapes XML", () => {
  const env = fakeEnv({ cli: "/Users/me/a&b/cli.js" });
  const xml = buildPlist(env);
  assert.match(xml, new RegExp(`<string>${SERVICE_LABEL}</string>`));
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/me\/a&amp;b\/cli.js<\/string>\s*<string>start<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /Library\/Logs\/wristline.log/);
  assert.doesNotMatch(xml, /caffeinate/);
  assert.match(buildPlist(env, { keepAwake: true, startArgs: ["--no-sdk"] }), /<string>\/usr\/bin\/caffeinate<\/string>\s*<string>-is<\/string>[\s\S]*<string>start<\/string>\s*<string>--no-sdk<\/string>/);
});

test("service: PATH keeps the shell's folders first, adds Homebrew and system folders once, drops relative entries", () => {
  const p = agentPath({ home: "/Users/me", node: "/opt/homebrew/bin/node", path: "/Users/me/.nvm/bin:.:/usr/bin:/opt/homebrew/bin" }).split(":");
  assert.equal(p[0], "/opt/homebrew/bin");
  assert.equal(p[1], "/Users/me/.nvm/bin");
  assert.ok(p.includes("/usr/local/bin") && p.includes("/Users/me/.local/bin") && p.includes("/bin"));
  assert.ok(!p.includes("."));
  assert.equal(new Set(p).size, p.length);
});

test("service: install writes the plist and bootstraps it; running it again replaces the agent", () => {
  const env = fakeEnv();
  const r = installService(env);
  assert.equal(r.ok, true, r.lines.join("\n"));
  const file = plistPath(env);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(env.calls, [
    ["bootout", `gui/501/${SERVICE_LABEL}`],
    ["bootstrap", "gui/501", file],
  ]);
  assert.ok(fs.existsSync(path.join(env.home, "Library", "Logs")));

  env.calls.length = 0;
  assert.equal(installService(env, { keepAwake: true }).ok, true);
  assert.match(fs.readFileSync(file, "utf8"), /caffeinate/);
  assert.deepEqual(env.calls[0], ["bootout", `gui/501/${SERVICE_LABEL}`]);
});

test("service: install stops and parks the old hand-made agent so two bridges don't fight over the ports", () => {
  const env = fakeEnv();
  const legacy = plistPath(env, LEGACY_LABEL);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, "<plist/>");
  const r = installService(env);
  assert.equal(r.ok, true);
  assert.deepEqual(env.calls[0], ["bootout", `gui/501/${LEGACY_LABEL}`]);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(`${legacy}.disabled`), true);
  assert.match(r.lines[0], /old login item/);
});

test("service: a failed bootstrap is reported, not hidden", () => {
  const env = fakeEnv();
  env.next.set("bootstrap", { code: 5, out: "Bootstrap failed: 5: Input/output error" });
  const r = installService(env);
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /Input\/output error/);
});

test("service: status reads launchctl print; uninstall removes the plist; restart kickstarts", () => {
  const env = fakeEnv();
  assert.equal(serviceStatus(env).ok, false); // not set up
  installService(env);
  env.next.set("print", { code: 0, out: "state = running\n\tpid = 4242\n" });
  const st = serviceStatus(env);
  assert.equal(st.ok, true);
  assert.match(st.lines[0], /running \(pid 4242\)/);

  env.calls.length = 0;
  assert.equal(restartService(env).ok, true);
  assert.deepEqual(env.calls, [["kickstart", "-k", `gui/501/${SERVICE_LABEL}`]]);

  assert.equal(uninstallService(env).ok, true);
  assert.equal(fs.existsSync(plistPath(env)), false);
  assert.equal(uninstallService(env).ok, true); // idempotent
});

test("service: refuses politely off macOS and touches nothing", () => {
  const env = fakeEnv({ platform: "linux" });
  for (const r of [installService(env), uninstallService(env), serviceStatus(env), restartService(env)]) {
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /only works on a Mac/);
  }
  assert.equal(env.calls.length, 0);
  assert.equal(fs.existsSync(plistPath(env)), false);
});
