/**
 * install-hooks / uninstall-hooks: merge our hook entries into ~/.claude/settings.json.
 * Backs the file up, prints a diff, asks y/N. Never touches the user's other hooks.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { claudeDir } from "./config.js";

/** Long-established events (unknown names could make an older Claude Code reject the settings file). */
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;

/** Events whose hook should not block Claude Code. PermissionRequest must block; SessionStart/End stay sync. */
const ASYNC_EVENTS = new Set(["UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"]);

export function isOurCommand(cmd: unknown): boolean {
  return typeof cmd === "string" && /claude-watch|CLAUDE_WATCH_HOOK=1/.test(cmd) && /\shook\s+[A-Za-z]+\s*$/.test(cmd);
}

export function hookCommand(event: string, base = "claude-watch"): string {
  return `${base} hook ${event}`;
}

type Json = Record<string, any>;

export function addHooks(settings: Json, base = "claude-watch"): Json {
  const out: Json = JSON.parse(JSON.stringify(settings ?? {}));
  const cleaned = removeHooks(out);
  const hooks: Json = cleaned.hooks && typeof cleaned.hooks === "object" ? cleaned.hooks : {};
  for (const ev of HOOK_EVENTS) {
    const handler: Json = { type: "command", command: hookCommand(ev, base) };
    if (ev === "PermissionRequest") handler.timeout = 600;
    else if (ASYNC_EVENTS.has(ev)) handler.async = true;
    else handler.timeout = 5;
    const groups: Json[] = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    groups.push({ hooks: [handler] });
    hooks[ev] = groups;
  }
  cleaned.hooks = hooks;
  return cleaned;
}

export function removeHooks(settings: Json): Json {
  const out: Json = JSON.parse(JSON.stringify(settings ?? {}));
  if (!out.hooks || typeof out.hooks !== "object") return out;
  for (const ev of Object.keys(out.hooks)) {
    const groups = out.hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept: Json[] = [];
    for (const g of groups) {
      if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const hs = g.hooks.filter((h: Json) => !(h && isOurCommand(h.command)));
      if (hs.length === g.hooks.length) kept.push(g);
      else if (hs.length) kept.push({ ...g, hooks: hs });
    }
    if (kept.length) out.hooks[ev] = kept;
    else delete out.hooks[ev];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

/** Minimal LCS line diff, unified-ish output. */
export function lineDiff(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push("  " + x[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push("- " + x[i++]);
    else out.push("+ " + y[j++]);
  }
  while (i < n) out.push("- " + x[i++]);
  while (j < m) out.push("+ " + y[j++]);
  // Show only changed lines with 2 lines of context.
  const keep = new Set<number>();
  out.forEach((l, k) => {
    if (!l.startsWith("  ")) for (let d = -2; d <= 2; d++) keep.add(k + d);
  });
  const lines: string[] = [];
  let last = -2;
  out.forEach((l, k) => {
    if (!keep.has(k)) return;
    if (k !== last + 1) lines.push("  ...");
    lines.push(l);
    last = k;
  });
  return lines.join("\n");
}

export interface EditOptions {
  settingsPath?: string;
  yes?: boolean;
  base?: string;
}

export async function editHooks(mode: "install" | "uninstall", o: EditOptions = {}): Promise<number> {
  const file = o.settingsPath ?? path.join(claudeDir(), "settings.json");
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
  const next = mode === "install" ? addHooks(settings, o.base) : removeHooks(settings);
  const after = JSON.stringify(next, null, 2) + "\n";
  const beforeNorm = before.trim() ? JSON.stringify(settings, null, 2) + "\n" : "";
  if (after === beforeNorm || (mode === "uninstall" && !before)) {
    console.log(mode === "install" ? "Hooks are already installed; nothing to change." : "No Claude Watch hooks found; nothing to change.");
    return 0;
  }
  console.log(`Changes to ${file}:\n`);
  console.log(lineDiff(beforeNorm, after));
  console.log("");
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
  // settings.json may be a link shared by several account folders: write to what it points at.
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    /* new file */
  }
  const tmp = `${target}.claude-watch-tmp`;
  fs.writeFileSync(tmp, after, { mode: mode0 });
  fs.renameSync(tmp, target);
  console.log(mode === "install" ? "Hooks installed. New Claude Code sessions will report to the bridge." : "Hooks removed.");
  return 0;
}
