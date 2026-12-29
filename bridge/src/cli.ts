#!/usr/bin/env node
/**
 * wristline: the Mac-side bridge for the Wristline Wear OS app.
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
import { isStale } from "./hub/revoke.js";
import { renderQr } from "./hub/qr.js";
import { loadAppsConfig, saveAppsConfig, validateWorkerConfig, workerConfigFor } from "./hub/appsConfig.js";
import { appsDataRoot, loadPrivate, PRIVATE_MARKER, savePrivate } from "./hub/private.js";
import os from "node:os";
import path from "node:path";
import { runInTmux } from "./tmux.js";
import { spawn } from "node:child_process";
import { AccountStore, MAIN_ID, shellInit, type AccountView, type UsageWindow } from "./accounts.js";
import { editStatusline, runStatusline } from "./statusline.js";
import { checkRelayUrl } from "./relay.js";
import { defaultServiceEnv, installService, restartService, serviceStatus, uninstallService, type ServiceResult } from "./service.js";

const HELP = `wristline — follow and steer Claude Code sessions from your watch

Usage:
  wristline start [--no-mdns] [--no-sdk] [--permission-timeout <s>]
                                  Run the bridge (watches: 0.0.0.0:47821/v1, hooks: 127.0.0.1:47822)
  wristline service install [--keep-awake]
                                  Start the bridge by itself at login and keep it running
  wristline service uninstall | status | restart
  wristline relay [set <wss://url> | off]
                                  Use a self-hosted relay so the watch reaches this Mac from any
                                  network (docs/RELAY.md). Without arguments: show its state
  wristline pair               Open a 5-minute pairing window and type the code shown on the watch
  wristline pair --app <id> [--qr | --no-qr] [--code-too]
                                  Pair a device for another app on this hub. Shows a QR code with a
                                  one-time secret; only that secret pairs unless --code-too also
                                  allows the typed code; --qr for a watch too
  wristline devices            List paired devices with their app, scopes and last seen
  wristline devices revoke <deviceId>
                                  Forget a device; its secret stops working at once
  wristline unpair <deviceId>  Same as devices revoke
  wristline apps                 Apps on this hub and the state of each worker
  wristline apps add <id> <file> [args...]
                                  Add a worker app (docs/HUB-WORKER-API.md); LAN-only by default
  wristline apps remove <id> | relay <id> on|off | enable|disable <id> | restart <id>
  wristline private [add <dir> | add-config <dir> | remove <dir> | mark <dir> | unmark <dir>]
                                  Claude Code sessions that never show on the watch and that the
                                  hooks ignore (a folder, a CLAUDE_CONFIG_DIR, or a marked folder)
  wristline install-hooks [--yes] [--settings <file>] [--absolute]
  wristline uninstall-hooks [--yes] [--settings <file>]
  claude-watch hook <Event>       (run by Claude Code) forward a hook event to the bridge
  wristline run [claude args]  Start claude in a new tmux session so the watch can type into it
  wristline status             Bridge status, connected watches, known sessions

Accounts (each Claude account lives in its own Claude Code config folder):
  wristline accounts                     List accounts with their 5-hour and weekly use
  wristline accounts add <name> [--dir <folder>]
                                            Add an account folder (shares settings and session history)
  wristline accounts login <name>        Log in to Claude in that account's folder
  wristline accounts use <name>          New sessions start on this account (running ones keep going)
  wristline accounts rename <name> <new name>
  wristline accounts remove <name>       Forget an account (its folder and login stay)
  wristline accounts dir                 Print the active account's folder (empty for the main one)
  wristline shell-init                   Shell function so plain \`claude\` uses the active account:
                                              echo 'eval "$(wristline shell-init)"' >> ~/.zshrc
  wristline install-statusline [--yes]   Report usage from every session (keeps your own status line)
  wristline uninstall-statusline [--yes]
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
    if (err.code === "EADDRINUSE") log.error("A port is already in use. Is another `wristline start` running? (`wristline status`)");
    else log.error(err.message);
    return 1;
  }
  console.error(`\nReady. Pair a watch with:  wristline pair\nStop with Ctrl-C.\n`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  log.info("Stopping…");
  await bridge.stop();
  return 0;
}

async function cmdPair(args: string[]): Promise<number> {
  let app: string | undefined;
  let qr: boolean | undefined;
  let typedCode = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--app") app = args[++i];
    else if (args[i] === "--qr") qr = true;
    else if (args[i] === "--no-qr") qr = false;
    else if (args[i] === "--code-too") typedCode = true;
    else {
      console.error("Usage: wristline pair [--app <id>] [--qr | --no-qr] [--code-too]");
      return 1;
    }
  }
  if (args.includes("--app") && !app) {
    console.error("Usage: wristline pair --app <id>");
    return 1;
  }
  let opened: { ok: boolean; expiresAt: number; app: string; scopes: string[]; qr: string | null; typedCode?: boolean; message?: string };
  try {
    opened = await request("POST", "/control/pair/open", { app, qr, typedCode });
  } catch (e) {
    if (e instanceof BridgeDown) {
      console.error("The bridge is not running. Start it at login with `wristline service install`, or in another terminal with `wristline start`.");
      return 1;
    }
    throw e;
  }
  if (opened.ok === false) {
    console.error(opened.message ?? "Couldn't open a pairing window.");
    return 1;
  }
  const appName = opened.app ?? "wristline";
  console.log(`Pairing window open for 5 minutes${appName === "wristline" ? "" : ` for ${appName}`}.`);
  if (opened.scopes?.length) console.log(`The device will be allowed: ${opened.scopes.join(", ")}`);
  if (opened.qr) {
    const art = await renderQr(opened.qr);
    if (art) console.log(art);
    else console.log("(Install the optional `uqr` package to draw the QR code here.)");
    console.log(`Scan this with the app, or paste: ${opened.qr}`);
    if (opened.typedCode) console.log("If the device can't scan, type the code it shows instead.");
    else console.log("Only this QR code pairs. Waiting for the device… (Ctrl-C to cancel)");
  } else {
    console.log("Open Wristline on your watch, pick this Mac, then type the code it shows:");
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  let lines: AsyncIterableIterator<string> | null = null;
  if (!process.stdin.isTTY) lines = rl[Symbol.asyncIterator]();
  // QR pairing finishes on the bridge without typing: poll for it while the prompt waits.
  const stop = new AbortController();
  let pairedByQr: { deviceId: string; deviceName: string } | null = null;
  const poll = opened.qr
    ? (async () => {
        while (!stop.signal.aborted) {
          await new Promise((r) => setTimeout(r, 500));
          const st = await request("GET", "/control/pair/state").catch(() => null);
          if (st && !st.open) {
            pairedByQr = st.paired ?? null;
            stop.abort();
          }
        }
      })()
    : null;
  const stopped = new Promise<null>((resolve) => stop.signal.addEventListener("abort", () => resolve(null)));
  const rlClosed = new Promise<null>((resolve) => rl.once("close", () => resolve(null)));
  const ask = async (): Promise<string | null> => {
    const remaining = opened.expiresAt - Date.now();
    if (remaining <= 0 || stop.signal.aborted) return null;
    if (opened.qr && !opened.typedCode) {
      // QR only: nothing to type. Wait for the device, the window to close, or Ctrl-C.
      let t: NodeJS.Timeout | undefined;
      await Promise.race([stopped, rlClosed, new Promise((r) => (t = setTimeout(r, remaining)))]);
      clearTimeout(t);
      return null;
    }
    if (lines) {
      process.stdout.write("Code: ");
      const r = await Promise.race([lines.next(), stopped]);
      return !r || r.done ? null : r.value;
    }
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), remaining);
    const onStop = () => ac.abort();
    stop.signal.addEventListener("abort", onStop);
    try {
      return await rl.question("Code: ", { signal: ac.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(t);
      stop.signal.removeEventListener("abort", onStop);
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
      if (pairedByQr) {
        const p = pairedByQr as { deviceId: string; deviceName: string };
        console.log(`\nPaired with "${p.deviceName}". Device id: ${p.deviceId}`);
        return 0;
      }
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
    stop.abort();
    await poll;
    rl.close();
  }
}

async function cmdDevices(args: string[]): Promise<number> {
  const sub = args[0] ?? "list";
  if (sub === "revoke" || sub === "remove") return cmdUnpair(args.slice(1));
  if (sub !== "list") {
    console.error("Usage: wristline devices [list | revoke <deviceId>]");
    return 1;
  }
  let devices: any[];
  try {
    devices = (await request("GET", "/control/devices")).devices;
  } catch (e) {
    if (!(e instanceof BridgeDown)) throw e;
    devices = loadState().devices.map((d) => ({ ...d, connected: false, stale: isStale(d), deviceSecret: undefined }));
  }
  if (!devices.length) {
    console.log("No paired watches. Pair one with: wristline pair");
    return 0;
  }
  for (const d of devices) {
    console.log(`${d.deviceId}  ${d.deviceName}  [${d.app ?? "wristline"}]  paired ${ago(d.pairedAt)}  last seen ${ago(d.lastSeenAt)}${d.connected ? "  (connected)" : ""}`);
    if (Array.isArray(d.scopes)) console.log(`    scopes: ${d.scopes.join(", ") || "(none)"}`);
    if (d.stale) console.log(`    not seen for over 90 days. If it's lost or gone: wristline devices revoke ${d.deviceId}`);
  }
  return 0;
}

async function cmdUnpair(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    console.error("Usage: wristline devices revoke <deviceId>   (see: wristline devices)");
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
  console.log(ok ? `Revoked ${id}. Its secret no longer works on this Mac.` : `No paired device with id ${id}.`);
  return ok ? 0 : 1;
}

async function cmdStatus(): Promise<number> {
  let s: any;
  try {
    s = await request("GET", "/control/status");
  } catch (e) {
    if (e instanceof BridgeDown) {
      console.log(`Bridge: not running (${e.message}). Start it with: wristline start`);
      console.log(`State dir: ${stateDir()}  paired watches: ${fs.existsSync(stateDir()) ? loadState().devices.length : 0}`);
      return 1;
    }
    throw e;
  }
  console.log(`Bridge ${s.bridgeId} "${s.name}"  up ${s.uptimeS}s  watches :${s.wsPort}/v1  hooks 127.0.0.1:${s.hookPort}`);
  console.log(`SDK delivery: ${s.sdk ? "available" : "off"}   Deepgram key: ${s.deepgramKey ? "found" : "missing"}   pairing: ${s.pairing.open ? "OPEN" : "closed"}`);
  if (!s.deepgramKey) console.log(`  Add a Deepgram key for voice prompts:  security add-generic-password -s claude-watch-deepgram -a "$USER" -w <key>`);
  const active = (s.accounts?.accounts ?? []).find((a: any) => a.active);
  if (active) console.log(`Active account: ${active.label}   (wristline accounts)`);
  if (s.relay) console.log(describeRelay(s.relay));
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
      console.error(key ? `No account called "${key}". See: wristline accounts` : "Name the account. See: wristline accounts");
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
      if (!view.some((v) => v.updatedAt)) console.log("\nNo usage yet: run `wristline install-statusline`, then use Claude Code on each account.");
      return 0;
    }
    case "add": {
      const dir = option(rest, "--dir");
      const label = rest.join(" ").trim();
      if (!label) {
        console.error("Usage: wristline accounts add <name> [--dir <folder>]");
        return 1;
      }
      try {
        const r = store.add(label, dir);
        console.log(`Added "${r.account.label}" in ${r.account.configDir}`);
        if (r.linked.length) console.log(`Shared with your main account: ${r.linked.join(", ")}`);
        if (r.skipped.length)
          console.log(`Already in that folder, left as is: ${r.skipped.join(", ")}${r.skipped.includes("projects") ? "\n  (sessions in it can't move to other accounts until its projects folder is shared)" : ""}`);
        console.log(`\nNext, log in to Claude there:  wristline accounts login "${r.account.label}"`);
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

function describeRelay(r: { url: string | null; state: string; error?: string | null }): string {
  if (!r.url) return "Relay: off. Watches connect on this Mac's network only. Set one with: wristline relay set wss://…";
  const extra = r.state === "error" && r.error ? ` (${r.error})` : "";
  return `Relay: ${r.url}  ${r.state}${extra}`;
}

async function cmdRelay(args: string[]): Promise<number> {
  const [sub, value] = args;
  if (sub === "set" && !value) {
    console.error("Usage: wristline relay set wss://relay.example.com");
    return 1;
  }
  if (sub !== undefined && sub !== "status" && sub !== "set" && sub !== "off") {
    console.error(`Unknown relay command: ${sub}\n\n${HELP}`);
    return 1;
  }
  const url = sub === "set" ? value.trim().replace(/\/+$/, "") : sub === "off" ? null : undefined;
  if (url) {
    const bad = checkRelayUrl(url);
    if (bad) {
      console.error(bad);
      return 1;
    }
  }
  try {
    const r = url === undefined ? await request("GET", "/control/relay") : await request("POST", "/control/relay", { url });
    if (r.ok === false) {
      console.error(r.error);
      return 1;
    }
    console.log(describeRelay(url === undefined ? r : r.relay));
    if (url) console.log("Paired watches pick up the relay the next time they connect on this network.");
    return 0;
  } catch (e) {
    if (!(e instanceof BridgeDown)) throw e;
  }
  // Bridge not running: read or edit the state file directly; it's used on the next start.
  const st = loadState();
  if (url !== undefined) {
    st.relayUrl = url;
    saveState(st);
  }
  console.log(describeRelay({ url: st.relayUrl ?? null, state: st.relayUrl ? "used when the bridge starts" : "off" }));
  return 0;
}

/** `wristline apps`: worker apps on this hub (docs/HUB-WORKER-API.md). */
async function cmdApps(args: string[]): Promise<number> {
  const [sub = "list", ...rest] = args;
  const dir = stateDir();
  const reload = async (): Promise<void> => {
    try {
      const r = await request("POST", "/control/apps/reload");
      for (const e of r.errors ?? []) console.error(e);
    } catch (e) {
      if (!(e instanceof BridgeDown)) throw e;
      console.log("The bridge isn't running; this takes effect when it starts.");
    }
  };
  if (sub === "add") {
    const [id, file, ...extra] = rest;
    if (!id || !file) {
      console.error("Usage: wristline apps add <id> <worker file> [args...]");
      return 1;
    }
    if (!fs.existsSync(file)) {
      console.error(`No such file: ${file}`);
      return 1;
    }
    const cfg = workerConfigFor(id, file, extra);
    const bad = validateWorkerConfig(cfg);
    if (bad) {
      console.error(bad);
      return 1;
    }
    const { apps } = loadAppsConfig(dir);
    if (apps.some((a) => a.id === id)) {
      console.error(`${id} is already added. Remove it first: wristline apps remove ${id}`);
      return 1;
    }
    saveAppsConfig(dir, [...apps, cfg]);
    console.log(`Added ${id}: ${[cfg.command, ...cfg.args].join(" ")}`);
    console.log(`It works on this Mac's network only. Pair a device for it with: wristline pair --app ${id}`);
    await reload();
    return 0;
  }
  if (sub === "remove") {
    const id = rest[0];
    const { apps } = loadAppsConfig(dir);
    if (!id || !apps.some((a) => a.id === id)) {
      console.error(`Usage: wristline apps remove <id>   (added: ${apps.map((a) => a.id).join(", ") || "none"})`);
      return 1;
    }
    saveAppsConfig(dir, apps.filter((a) => a.id !== id));
    console.log(`Removed ${id}. Its paired devices stay listed until you revoke them (wristline devices).`);
    await reload();
    return 0;
  }
  if (sub === "relay" || sub === "enable" || sub === "disable") {
    const id = rest[0];
    const on = sub === "relay" ? rest[1] : sub === "enable" ? "on" : "off";
    const { apps } = loadAppsConfig(dir);
    const i = apps.findIndex((a) => a.id === id);
    if (i < 0 || (on !== "on" && on !== "off")) {
      console.error("Usage: wristline apps relay <id> on|off   |   wristline apps enable|disable <id>");
      return 1;
    }
    if (sub === "relay") apps[i] = { ...apps[i], relay: on === "on" };
    else apps[i] = { ...apps[i], enabled: on === "on" };
    saveAppsConfig(dir, apps);
    console.log(sub === "relay" ? `${id}: relay ${on === "on" ? "allowed (still end-to-end encrypted; the relay sees timing and sizes)" : "off (this Mac's network only)"}` : `${id}: ${on === "on" ? "enabled" : "disabled"}`);
    await reload();
    return 0;
  }
  if (sub === "restart") {
    try {
      const r = await request("POST", "/control/apps/restart", { id: rest[0] });
      console.log(r.ok ? `Restarted ${rest[0]}.` : r.message);
      return r.ok ? 0 : 1;
    } catch (e) {
      if (!(e instanceof BridgeDown)) throw e;
      console.error("The bridge isn't running.");
      return 1;
    }
  }
  if (sub !== "list") {
    console.error("Usage: wristline apps [list | add <id> <file> | remove <id> | relay <id> on|off | enable|disable <id> | restart <id>]");
    return 1;
  }
  try {
    const { apps } = await request("GET", "/control/apps");
    for (const a of apps) {
      const w = a.worker;
      const state = w ? `${w.state}${w.pid ? ` pid ${w.pid}` : ""}${w.restarts ? `, ${w.restarts} restart(s)` : ""}` : "running";
      console.log(`${a.id}  [${a.kind}]  ${state}  routes: ${(a.routes ?? []).join("+") || "-"}  devices: ${a.devices ?? 0}${a.connected ? ` (${a.connected} connected)` : ""}`);
      if (w?.lastError) console.log(`    last error: ${w.lastError}`);
    }
    return 0;
  } catch (e) {
    if (!(e instanceof BridgeDown)) throw e;
  }
  console.log("wristline  [built-in]");
  for (const a of loadAppsConfig(dir).apps) console.log(`${a.id}  [worker]  ${a.enabled ? "starts with the bridge" : "disabled"}  relay: ${a.relay ? "on" : "off"}`);
  return 0;
}

/** `wristline private`: Claude Code sessions Wristline must never show (PROTOCOL.md 5a). */
async function cmdPrivate(args: string[]): Promise<number> {
  const [sub = "list", target] = args;
  const dir = stateDir();
  const cfg = loadPrivate(dir);
  const abs = target ? path.resolve(target.replace(/^~(?=$|\/)/, os.homedir())) : "";
  const reload = async (): Promise<void> => {
    try {
      const r = await request("POST", "/control/private/reload");
      if (r.removed) console.log(`Removed ${r.removed} session(s) from the watch.`);
    } catch (e) {
      if (!(e instanceof BridgeDown)) throw e;
    }
  };
  switch (sub) {
    case "list": {
      console.log(`Always private: ${appsDataRoot(dir)} (worker apps' data)`);
      console.log(`Private Claude config dirs: ${cfg.configDirs.join(", ") || "none"}`);
      console.log(`Private folders: ${cfg.dirs.join(", ") || "none"}`);
      console.log(`Also private: any folder with a ${PRIVATE_MARKER} file in it or above it (wristline private mark <dir>).`);
      return 0;
    }
    case "add-config":
    case "add": {
      if (!target) {
        console.error(`Usage: wristline private ${sub} <dir>`);
        return 1;
      }
      const key = sub === "add" ? "dirs" : "configDirs";
      if (!cfg[key].includes(abs)) cfg[key].push(abs);
      savePrivate(dir, cfg);
      console.log(sub === "add" ? `Sessions working in ${abs} are private now.` : `Sessions using CLAUDE_CONFIG_DIR=${abs} are private now.`);
      await reload();
      return 0;
    }
    case "remove": {
      if (!target) {
        console.error("Usage: wristline private remove <dir>");
        return 1;
      }
      const before = cfg.dirs.length + cfg.configDirs.length;
      cfg.dirs = cfg.dirs.filter((d) => d !== abs);
      cfg.configDirs = cfg.configDirs.filter((d) => d !== abs);
      if (cfg.dirs.length + cfg.configDirs.length === before) {
        console.error(`${abs} isn't in the list.`);
        return 1;
      }
      savePrivate(dir, cfg);
      console.log(`Removed ${abs}. New sessions there show on the watch again.`);
      await reload();
      return 0;
    }
    case "mark":
    case "unmark": {
      if (!target || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        console.error(`Usage: wristline private ${sub} <existing folder>`);
        return 1;
      }
      const f = path.join(abs, PRIVATE_MARKER);
      if (sub === "mark") fs.writeFileSync(f, "Claude Code sessions in this folder never show on Wristline.\n");
      else fs.rmSync(f, { force: true });
      console.log(sub === "mark" ? `Marked ${abs} private (${PRIVATE_MARKER}).` : `Unmarked ${abs}.`);
      await reload();
      return 0;
    }
    default:
      console.error("Usage: wristline private [list | add <dir> | add-config <dir> | remove <dir> | mark <dir> | unmark <dir>]");
      return 1;
  }
}

function printService(r: ServiceResult): number {
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  return r.ok ? 0 : 1;
}

function cmdService(args: string[]): number {
  const env = defaultServiceEnv();
  const [sub, ...rest] = args;
  switch (sub) {
    case "install": {
      const keepAwake = flag(rest, "--keep-awake");
      const startArgs = rest.filter((a) => ["--no-mdns", "--no-sdk"].includes(a));
      return printService(installService(env, { keepAwake, startArgs }));
    }
    case "uninstall":
      return printService(uninstallService(env));
    case undefined:
    case "status":
      return printService(serviceStatus(env));
    case "restart":
      return printService(restartService(env));
    default:
      console.error(`Unknown service command: ${sub}\n\n${HELP}`);
      return 1;
  }
}

async function main(): Promise<number> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "start":
      return cmdStart(args);
    case "service":
      return cmdService(args);
    case "relay":
      return cmdRelay(args);
    case "pair":
      return cmdPair(args);
    case "devices":
      return cmdDevices(args);
    case "apps":
      return cmdApps(args);
    case "private":
      return cmdPrivate(args);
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
