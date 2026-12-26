/**
 * `claude-watch statusline`: Claude Code's status line command.
 *
 * Claude Code runs it with session JSON on stdin (documented: https://code.claude.com/docs/en/statusline),
 * including `rate_limits.five_hour` / `rate_limits.seven_day` ({used_percentage, resets_at}) for
 * claude.ai subscribers. We forward only those numbers, the session id and which config folder this
 * process runs under to the bridge, then print the user's own status line (saved by
 * install-statusline) or a short default. Never slow or break Claude Code: quick timeouts, always exit 0.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { AccountStore, currentWindow, type UsageWindow } from "./accounts.js";
import { claudeDir, hookPort } from "./config.js";
import { request } from "./control.js";
import { lineDiff } from "./hooksInstall.js";

type Json = Record<string, any>;

function readStdin(maxBytes = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    const chunks: Buffer[] = [];
    let n = 0;
    process.stdin.on("data", (c: Buffer) => {
      n += c.length;
      if (n <= maxBytes) chunks.push(c);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

/** The fields we pass on, nothing else from the status line JSON. */
export function statuslinePayload(input: Json, configDir: string | undefined): Json {
  const rl = input?.rate_limits && typeof input.rate_limits === "object" ? input.rate_limits : {};
  const pick = (w: any) => (w && typeof w === "object" ? { used_percentage: w.used_percentage, resets_at: w.resets_at } : undefined);
  return {
    session_id: typeof input?.session_id === "string" ? input.session_id : undefined,
    config_dir: configDir ?? "",
    rate_limits: { five_hour: pick(rl.five_hour), seven_day: pick(rl.seven_day) },
  };
}

function fmtWindow(name: string, w: UsageWindow | null | undefined): string | null {
  return w ? `${name} ${Math.round(w.pct)}%` : null;
}

export function defaultLine(label: string | null, fiveHour: UsageWindow | null, sevenDay: UsageWindow | null, model?: string): string {
  const parts = [label ? `[${label}]` : null, model || null, fmtWindow("5h", fiveHour), fmtWindow("wk", sevenDay)].filter(Boolean);
  return parts.join(" · ");
}

export async function runStatusline(stateDir?: string): Promise<void> {
  const raw = await readStdin();
  let input: Json = {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object") input = v;
  } catch {
    /* print what we can */
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  let label: string | null = null;
  let fiveHour: UsageWindow | null = null;
  let sevenDay: UsageWindow | null = null;
  let next: string | null = null;
  try {
    const res = await request("POST", "/statusline", statuslinePayload(input, configDir), { timeoutMs: 400, port: hookPort() });
    label = typeof res?.label === "string" ? res.label : null;
    fiveHour = res?.fiveHour ?? null;
    sevenDay = res?.sevenDay ?? null;
    next = typeof res?.next === "string" ? res.next : null;
  } catch {
    // Bridge down: read the files ourselves.
    try {
      const store = new AccountStore(stateDir);
      const a = store.forConfigDir(configDir);
      label = a?.label ?? null;
      next = store.statuslineNext;
      const u = a ? store.usage(a.id) : undefined;
      fiveHour = currentWindow(u?.fiveHour ?? null);
      sevenDay = currentWindow(u?.sevenDay ?? null);
    } catch {
      /* nothing */
    }
  }
  if (next) {
    // The user's own status line gets the same JSON on stdin; we print whatever it prints.
    const out = await runNext(next, raw);
    if (out !== null) {
      process.stdout.write(out);
      return;
    }
  }
  const model = typeof input?.model?.display_name === "string" ? input.model.display_name : undefined;
  process.stdout.write(defaultLine(label, fiveHour, sevenDay, model) + "\n");
}

function runNext(cmd: string, stdin: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", cmd], { stdio: ["pipe", "pipe", "ignore"], env: process.env });
    let out = "";
    const t = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => {
      clearTimeout(t);
      resolve(null);
    });
    child.on("close", () => {
      clearTimeout(t);
      resolve(out);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

export function isOurStatusline(cmd: unknown): boolean {
  return typeof cmd === "string" && /claude-watch|CLAUDE_WATCH_HOOK=1/.test(cmd) && /\sstatusline\s*$/.test(cmd);
}

/**
 * install-statusline / uninstall-statusline. Saves the user's own status line command so ours runs it,
 * and puts it back on uninstall. Backs up settings.json, prints a diff, asks y/N (like install-hooks).
 */
export async function editStatusline(
  mode: "install" | "uninstall",
  o: { settingsPath?: string; yes?: boolean; base?: string; stateDir?: string } = {},
): Promise<number> {
  const file = o.settingsPath ?? path.join(claudeDir(), "settings.json");
  const store = new AccountStore(o.stateDir);
  let before = "";
  let settings: Json = {};
  try {
    before = fs.readFileSync(file, "utf8");
    settings = before.trim() ? JSON.parse(before) : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Cannot parse ${file}: ${(e as Error).message}\nFix the file by hand first; nothing was changed.`);
      return 1;
    }
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    console.error(`${file} is not a JSON object; nothing was changed.`);
    return 1;
  }
  const next: Json = JSON.parse(JSON.stringify(settings));
  const cur = settings.statusLine;
  const curCmd = cur && typeof cur === "object" && typeof cur.command === "string" ? cur.command : null;
  let saveNext: string | null | undefined;
  if (mode === "install") {
    if (isOurStatusline(curCmd)) {
      console.log("The Claude Watch status line is already installed; nothing to change.");
      return 0;
    }
    saveNext = curCmd; // may be null: then ours prints the short default
    next.statusLine = { ...(cur && typeof cur === "object" ? cur : {}), type: "command", command: `${o.base ?? "claude-watch"} statusline` };
  } else {
    if (!isOurStatusline(curCmd)) {
      console.log("No Claude Watch status line found; nothing to change.");
      return 0;
    }
    const prev = store.statuslineNext;
    if (prev) next.statusLine = { ...cur, command: prev };
    else delete next.statusLine;
    saveNext = null;
  }
  const after = JSON.stringify(next, null, 2) + "\n";
  const beforeNorm = before.trim() ? JSON.stringify(settings, null, 2) + "\n" : "";
  console.log(`Changes to ${file}:\n`);
  console.log(lineDiff(beforeNorm, after));
  console.log("");
  if (mode === "install") {
    console.log(
      curCmd
        ? "Your own status line keeps working: Claude Watch runs it after noting your usage."
        : "Your status line will show the account and its 5-hour and weekly use.",
    );
  }
  if (!o.yes) {
    if (!process.stdin.isTTY) {
      console.error("Not a terminal; re-run with --yes to apply.");
      return 1;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question("Apply these changes? [y/N] ")).trim().toLowerCase();
    rl.close();
    if (ans !== "y" && ans !== "yes") {
      console.log("Nothing changed.");
      return 0;
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode0 = 0o600;
  if (before) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let backup = `${file}.claude-watch-backup-${stamp}`;
    for (let n = 2; fs.existsSync(backup); n++) backup = `${file}.claude-watch-backup-${stamp}-${n}`;
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    mode0 = fs.statSync(file).mode & 0o777;
    console.log(`Backup saved to ${backup}`);
  }
  if (saveNext !== undefined) store.setStatuslineNext(saveNext);
  // Write through a symlinked settings.json (shared between account folders) to its target.
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    /* new file */
  }
  const tmp = `${target}.claude-watch-tmp`;
  fs.writeFileSync(tmp, after, { mode: mode0 });
  fs.renameSync(tmp, target);
  console.log(mode === "install" ? "Status line installed. Usage shows up once a session on each account makes a request." : "Status line removed.");
  return 0;
}
