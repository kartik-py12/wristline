#!/usr/bin/env node
/**
 * claude-watch: the Mac-side bridge for the Claude Watch Wear OS app.
 */
import fs from "node:fs";
import readline from "node:readline/promises";
import { Bridge } from "./bridge.js";
import { stateDir } from "./config.js";
import { BridgeDown, request } from "./control.js";
import { runHook } from "./hookClient.js";
import { editHooks } from "./hooksInstall.js";
import { log } from "./log.js";
import { loadState, saveState } from "./state.js";
import { runInTmux } from "./tmux.js";
import { spawn } from "node:child_process";
import { AccountStore, MAIN_ID, shellInit, type AccountView, type UsageWindow } from "./accounts.js";
import { editStatusline, runStatusline } from "./statusline.js";

const HELP = `claude-watch — follow and steer Claude Code sessions from your watch

Usage:
  claude-watch start [--no-mdns] [--no-sdk] [--permission-timeout <s>]
                                  Run the bridge (watches: 0.0.0.0:47821/v1, hooks: 127.0.0.1:47822)
  claude-watch pair               Open a 5-minute pairing window and type the code shown on the watch
  claude-watch devices            List paired watches
  claude-watch unpair <deviceId>  Forget a watch
  claude-watch install-hooks [--yes] [--settings <file>] [--absolute]
  claude-watch uninstall-hooks [--yes] [--settings <file>]
  claude-watch hook <Event>       (run by Claude Code) forward a hook event to the bridge
  claude-watch run [claude args]  Start claude in a new tmux session so the watch can type into it
  claude-watch status             Bridge status, connected watches, known sessions

Accounts (each Claude account lives in its own Claude Code config folder):
  claude-watch accounts                     List accounts with their 5-hour and weekly use
  claude-watch accounts add <name> [--dir <folder>]
                                            Add an account folder (shares settings and session history)
  claude-watch accounts login <name>        Log in to Claude in that account's folder
  claude-watch accounts use <name>          New sessions start on this account (running ones keep going)
  claude-watch accounts rename <name> <new name>
  claude-watch accounts remove <name>       Forget an account (its folder and login stay)
  claude-watch accounts dir                 Print the active account's folder (empty for the main one)
  claude-watch shell-init                   Shell function so plain \`claude\` uses the active account:
                                              echo 'eval "$(claude-watch shell-init)"' >> ~/.zshrc
  claude-watch install-statusline [--yes]   Report usage from every session (keeps your own status line)
  claude-watch uninstall-statusline [--yes]
`;

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function ago(ms: number | null | undefined): string {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

async function cmdStart(args: string[]): Promise<number> {
  const noMdns = flag(args, "--no-mdns");
  const noSdk = flag(args, "--no-sdk");
  const pt = option(args, "--permission-timeout");
  const bridge = new Bridge({ mdns: !noMdns, sdk: !noSdk, permissionTimeoutS: pt ? Math.max(5, Number(pt) || 120) : undefined });
  try {
    await bridge.start();
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "EADDRINUSE") log.error("A port is already in use. Is another `claude-watch start` running? (`claude-watch status`)");
    else log.error(err.message);
    return 1;
  }
  console.error(`\nReady. Pair a watch with:  claude-watch pair\nStop with Ctrl-C.\n`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  log.info("Stopping…");
  await bridge.stop();
  return 0;
}

async function cmdPair(): Promise<number> {
  let opened: { expiresAt: number };
  try {
    opened = await request("POST", "/control/pair/open");
  } catch (e) {
    if (e instanceof BridgeDown) {
      console.error("The bridge is not running. Start it first in another terminal:  claude-watch start");
      return 1;
    }
    throw e;
  }
  console.log("Pairing window open for 5 minutes.");
  console.log("Open Claude Watch on your watch, pick this Mac, then type the code it shows:");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  let lines: AsyncIterableIterator<string> | null = null;
  if (!process.stdin.isTTY) lines = rl[Symbol.asyncIterator]();
  const ask = async (): Promise<string | null> => {
    const remaining = opened.expiresAt - Date.now();
    if (remaining <= 0) return null;
    if (lines) {
      process.stdout.write("Code: ");
      const r = await lines.next();
      return r.done ? null : r.value;
    }
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), remaining);
    try {
      return await rl.question("Code: ", { signal: ac.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };
  let cancelled = false;
  rl.on("SIGINT", () => {
    cancelled = true;
    rl.close();
  });
  try {
    for (;;) {
      const input = await ask();
      if (input === null || cancelled) {
        await request("POST", "/control/pair/close").catch(() => undefined);
        console.log(cancelled ? "\nPairing cancelled." : "\nPairing window closed.");
        return 1;
      }
      const code = input.replace(/[\s-]/g, "");
      if (!/^\d{8}$/.test(code)) {
        console.log("The code is 8 digits, like 4821 7730.");
        continue;
      }
      const r = await request("POST", "/control/pair/attempt", { code }, { timeoutMs: 20_000 });
      if (r.ok) {
        console.log(`Paired with "${r.deviceName}". Device id: ${r.deviceId}`);
        return 0;
      }
      console.log(r.message ?? "Pairing failed.");
      if (r.reason === "locked" || r.reason === "not_pairing") return 1;
    }
  } finally {
    rl.close();
  }
}

async function cmdDevices(): Promise<number> {
  let devices: any[];
  try {
    devices = (await request("GET", "/control/devices")).devices;
  } catch (e) {
    if (!(e instanceof BridgeDown)) throw e;
    devices = loadState().devices.map((d) => ({ ...d, connected: false, deviceSecret: undefined }));
  }
  if (!devices.length) {
    console.log("No paired watches. Pair one with: claude-watch pair");
    return 0;
  }
  for (const d of devices) {
    console.log(`${d.deviceId}  ${d.deviceName}  paired ${ago(d.pairedAt)}  last seen ${ago(d.lastSeenAt)}${d.connected ? "  (connected)" : ""}`);
  }
  return 0;
}

async function cmdUnpair(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    console.error("Usage: claude-watch unpair <deviceId>   (see: claude-watch devices)");
    return 1;
  }
  let ok: boolean;
  try {
    ok = (await request("POST", "/control/unpair", { deviceId: id })).ok;
  } catch (e) {
    if (!(e instanceof BridgeDown)) throw e;
    const st = loadState();
    const n = st.devices.length;
    st.devices = st.devices.filter((d) => d.deviceId !== id);
    ok = st.devices.length !== n;
    if (ok) saveState(st);
  }
  console.log(ok ? `Unpaired ${id}.` : `No paired watch with id ${id}.`);
  return ok ? 0 : 1;
}

async function cmdStatus(): Promise<number> {
  let s: any;
  try {
    s = await request("GET", "/control/status");
  } catch (e) {
    if (e instanceof BridgeDown) {
      console.log(`Bridge: not running (${e.message}). Start it with: claude-watch start`);
      console.log(`State dir: ${stateDir()}  paired watches: ${fs.existsSync(stateDir()) ? loadState().devices.length : 0}`);
      return 1;
    }
    throw e;
  }
  console.log(`Bridge ${s.bridgeId} "${s.name}"  up ${s.uptimeS}s  watches :${s.wsPort}/v1  hooks 127.0.0.1:${s.hookPort}`);
  console.log(`SDK delivery: ${s.sdk ? "available" : "off"}   Deepgram key: ${s.deepgramKey ? "found" : "missing"}   pairing: ${s.pairing.open ? "OPEN" : "closed"}`);
  if (!s.deepgramKey) console.log(`  Add a Deepgram key for voice prompts:  security add-generic-password -s claude-watch-deepgram -a "$USER" -w <key>`);
  const active = (s.accounts?.accounts ?? []).find((a: any) => a.active);
  if (active) console.log(`Active account: ${active.label}   (claude-watch accounts)`);
  console.log(`\nConnected watches (${s.watches.length}):`);
  for (const w of s.watches) console.log(`  ${w.deviceName}  ${w.ip}  since ${ago(w.connectedAt)}`);
  console.log(`\nSessions (${s.sessions.length}):`);
  for (const x of s.sessions) {
    const ctl = [x.controllable.tmux ? "tmux" : "", x.controllable.terminal ? "terminal" : "", x.controllable.agent ? "agent" : "", x.controllable.sdk ? "sdk" : ""].filter(Boolean).join("+") || "view-only";
    console.log(`  ${x.status.padEnd(16)} ${x.name}${x.branch ? ` [${x.branch}]` : ""}  ${x.activity || ""}  (${ctl}, ${ago(x.lastActivityAt)})  ${x.id}`);
  }
  if (s.pendingPermissions) console.log(`\nPending permission requests: ${s.pendingPermissions}`);
  return 0;
}

function pct(w: UsageWindow | null): string {
  return w ? `${Math.round(w.pct)}%`.padStart(4) : "   -";
}

function clock(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? t : `${d.toLocaleDateString([], { weekday: "short" })} ${t}`;
}

/** Tell a running bridge the accounts file changed (it also notices within 2 s). */
async function pokeBridge(): Promise<void> {
  await request("POST", "/control/accounts/changed", {}, { timeoutMs: 1500 }).catch(() => undefined);
}

async function cmdAccounts(args: string[]): Promise<number> {
  const store = new AccountStore();
  const [sub, ...rest] = args;
  const need = (key: string | undefined) => {
    const a = key ? store.find(key) : undefined;
    if (!a) {
      console.error(key ? `No account called "${key}". See: claude-watch accounts` : "Name the account. See: claude-watch accounts");
      return null;
    }
    return a;
  };
  switch (sub) {
    case undefined:
    case "list": {
      let view: AccountView[];
      try {
        view = (await request("GET", "/control/accounts", undefined, { timeoutMs: 2000 })).accounts;
      } catch {
        view = store.view();
      }
      console.log("   Account          5h    week  Resets              Sessions  Login");
      for (const v of view) {
        const resets = v.limited ? `at limit, back ${clock(v.limitedUntil)}` : clock(v.fiveHour?.resetsAt ?? null);
        console.log(
          `${v.active ? "*" : " "}  ${v.label.padEnd(15).slice(0, 15)} ${pct(v.fiveHour)}  ${pct(v.sevenDay)}  ${resets.padEnd(20).slice(0, 20)} ${String(v.sessions).padStart(5)}     ${v.loggedIn ? v.email ?? "yes" : "not logged in"}`,
        );
      }
      if (!view.some((v) => v.updatedAt)) console.log("\nNo usage yet: run `claude-watch install-statusline`, then use Claude Code on each account.");
      return 0;
    }
    case "add": {
      const dir = option(rest, "--dir");
      const label = rest.join(" ").trim();
      if (!label) {
        console.error("Usage: claude-watch accounts add <name> [--dir <folder>]");
        return 1;
      }
      try {
        const r = store.add(label, dir);
        console.log(`Added "${r.account.label}" in ${r.account.configDir}`);
        if (r.linked.length) console.log(`Shared with your main account: ${r.linked.join(", ")}`);
        if (r.skipped.length)
          console.log(`Already in that folder, left as is: ${r.skipped.join(", ")}${r.skipped.includes("projects") ? "\n  (sessions in it can't move to other accounts until its projects folder is shared)" : ""}`);
        console.log(`\nNext, log in to Claude there:  claude-watch accounts login "${r.account.label}"`);
        await pokeBridge();
        return 0;
      } catch (e) {
        console.error((e as Error).message);
        return 1;
      }
    }
    case "login": {
      const a = need(rest.join(" "));
      if (!a) return 1;
      console.log(`Logging in to Claude for "${a.label}" (${store.homeOf(a)}). Use the Claude account you want here.`);
      const bin = process.env.CLAUDE_WATCH_CLAUDE_BIN || "claude";
      return await new Promise<number>((resolve) => {
        const child = spawn(bin, ["auth", "login"], { stdio: "inherit", env: store.envFor(a) });
        child.on("exit", async (code) => {
          await pokeBridge();
          resolve(code ?? 0);
        });
        child.on("error", (e) => {
          console.error(`Could not run ${bin}: ${e.message}`);
          resolve(1);
        });
      });
    }
    case "use": {
      const a = need(rest.join(" "));
      if (!a) return 1;
      try {
        await request("POST", "/control/accounts/switch", { accountId: a.id }, { timeoutMs: 5000 });
      } catch (e) {
        if (!(e instanceof BridgeDown)) throw e;
        store.setActive(a.id);
      }
      console.log(`New sessions now start on "${a.label}". Running sessions keep their account.`);
      return 0;
    }
    case "rename": {
      const [key, ...name] = rest;
      const a = need(key);
      if (!a) return 1;
      try {
        store.rename(a.id, name.join(" "));
      } catch (e) {
        console.error((e as Error).message);
        return 1;
      }
      console.log(`Renamed to "${name.join(" ").trim()}".`);
      await pokeBridge();
      return 0;
    }
    case "remove": {
      const a = need(rest.join(" "));
      if (!a) return 1;
      try {
        store.remove(a.id);
      } catch (e) {
        console.error((e as Error).message);
        return 1;
      }
      console.log(`Forgot "${a.label}". Its folder (${a.configDir}) and login are untouched.`);
      await pokeBridge();
      return 0;
    }
    case "dir": {
      const a = store.active;
      if (a.id !== MAIN_ID && a.configDir) console.log(a.configDir);
      return 0;
    }
    default:
      console.error(`Unknown accounts command: ${sub}\n\n${HELP}`);
      return 1;
  }
}

async function main(): Promise<number> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "start":
      return cmdStart(args);
    case "pair":
      return cmdPair();
    case "devices":
      return cmdDevices();
    case "unpair":
      return cmdUnpair(args);
    case "install-hooks":
    case "uninstall-hooks": {
      const yes = flag(args, "--yes") || flag(args, "-y");
      const absolute = flag(args, "--absolute");
      const settingsPath = option(args, "--settings");
      const base = absolute ? `CLAUDE_WATCH_HOOK=1 "${process.execPath}" "${fs.realpathSync(process.argv[1])}"` : "claude-watch";
      return editHooks(cmd === "install-hooks" ? "install" : "uninstall", { yes, settingsPath, base });
    }
    case "hook":
      if (!args[0] || !/^[A-Za-z]+$/.test(args[0])) return 0;
      await runHook(args[0]);
      return 0;
    case "run":
      return runInTmux(args);
    case "status":
      return cmdStatus();
    case "accounts":
      return cmdAccounts(args);
    case "shell-init":
      process.stdout.write(shellInit());
      return 0;
    case "statusline":
      await runStatusline();
      return 0;
    case "install-statusline":
    case "uninstall-statusline": {
      const yes = flag(args, "--yes") || flag(args, "-y");
      const absolute = flag(args, "--absolute");
      const settingsPath = option(args, "--settings");
      const base = absolute ? `CLAUDE_WATCH_HOOK=1 "${process.execPath}" "${fs.realpathSync(process.argv[1])}"` : "claude-watch";
      return editStatusline(cmd === "install-statusline" ? "install" : "uninstall", { yes, settingsPath, base });
    }
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return 0;
    default:
      console.error(`Unknown command: ${cmd}\n\n${HELP}`);
      return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    // The hook and status line commands must never fail Claude Code.
    if (process.argv[2] === "hook" || process.argv[2] === "statusline") process.exit(0);
    console.error((e as Error).message);
    process.exit(1);
  },
);
