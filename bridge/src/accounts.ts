/**
 * Several Claude accounts on one Mac, each in its own Claude Code config folder.
 *
 * - Login: Claude Code keeps a separate login per config folder (CLAUDE_CONFIG_DIR; on macOS a
 *   Keychain entry keyed to the folder). The bridge never reads, stores or sends tokens: logging
 *   in is `claude auth login` run by the user in that folder.
 * - Main account: the folder Claude Code uses with no CLAUDE_CONFIG_DIR (~/.claude). It must be
 *   started WITHOUT the variable: setting it to ~/.claude explicitly would key a different
 *   Keychain entry and look logged out.
 * - Active account: which folder new sessions use (watch "New session", `claude-watch run`, and
 *   plain `claude` via `claude-watch shell-init`). Running sessions keep the account they started on.
 * - Usage: Claude Code hands its status line command `rate_limits` (5-hour and 7-day used % and
 *   reset times, documented). `claude-watch statusline` forwards those to the bridge, which keeps
 *   the latest reading per account in usage.json.
 *
 * Files in the bridge's state dir (0600, no secrets):
 *   accounts.json  { active, accounts: [{id,label,configDir}], statuslineNext } (CLI and bridge write)
 *   usage.json     { [accountId]: {fiveHour, sevenDay, updatedAt, limitedUntil}, alerted } (bridge only)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stateDir as defaultStateDir } from "./config.js";
import { writeSecretFile } from "./state.js";

export const MAIN_ID = "main";
export const MAX_ACCOUNTS = 12;
export const ALERT_LEVELS = [80, 95, 100] as const;

/** What a new account folder shares with the main one (links), so settings, hooks and session history are the same everywhere. */
export const SHARED_ENTRIES = [
  "settings.json",
  "CLAUDE.md",
  "projects",
  "commands",
  "agents",
  "skills",
  "plugins",
  "output-styles",
  "keybindings.json",
  "history.jsonl",
] as const;
/** Created in the main folder if missing, so the link exists from day one (resume across accounts needs projects/). */
const ENSURE_IN_MAIN = new Set(["projects", "settings.json"]);

export interface AccountRecord {
  id: string;
  label: string;
  /** null = the main account (no CLAUDE_CONFIG_DIR). */
  configDir: string | null;
  addedAt: number;
}

export interface AccountsFile {
  version: 1;
  active: string;
  accounts: AccountRecord[];
  /** The user's own status line command, run after ours (install-statusline saved it). */
  statuslineNext: string | null;
}

export interface UsageWindow {
  /** 0-100 */
  pct: number;
  /** epoch ms */
  resetsAt: number | null;
}

export interface UsageRecord {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  updatedAt: number;
  /** A session on this account was stopped by a usage limit; until this time (epoch ms). */
  limitedUntil: number | null;
}

export interface UsageFile {
  usage: Record<string, UsageRecord>;
  /** `${accountId}:${window}:${resetsAt}` -> highest alert level already sent. */
  alerted: Record<string, number>;
}

/** What the watch sees. */
export interface AccountView {
  id: string;
  label: string;
  email: string | null;
  active: boolean;
  loggedIn: boolean;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /** When the last reading came in (epoch ms), null if never. */
  updatedAt: number | null;
  /** At a limit right now. */
  limited: boolean;
  /** When the limit lifts, if known (epoch ms). */
  limitedUntil: number | null;
  /** Open sessions running on this account. */
  sessions: number;
}

export type WindowName = "five_hour" | "seven_day";

export interface UsageAlert {
  accountId: string;
  label: string;
  window: WindowName;
  level: number;
  pct: number;
  resetsAt: number | null;
  /** The other account with the most room left, if any. */
  suggest: { id: string; label: string } | null;
}

/** The main account's folder: ~/.claude (CLAUDE_WATCH_MAIN_DIR overrides it, for tests). */
export function defaultClaudeHome(): string {
  return process.env.CLAUDE_WATCH_MAIN_DIR || path.join(os.homedir(), ".claude");
}

export function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "account"
  );
}

export function validLabel(label: unknown): label is string {
  return typeof label === "string" && label.trim().length > 0 && label.trim().length <= 24 && !/[\u0000-\u001f\u007f]/.test(label);
}

/** Clamp a statusline window to a sane UsageWindow. resets_at is epoch seconds (docs); accept ms too. */
export function parseWindow(w: unknown): UsageWindow | null {
  if (!w || typeof w !== "object") return null;
  const o = w as Record<string, unknown>;
  const pct = typeof o.used_percentage === "number" ? o.used_percentage : typeof o.utilization === "number" ? o.utilization : NaN;
  if (!Number.isFinite(pct)) return null;
  let resetsAt: number | null = null;
  const r = o.resets_at;
  if (typeof r === "number" && Number.isFinite(r) && r > 0) resetsAt = Math.floor(r < 100_000_000_000 ? r * 1000 : r);
  else if (typeof r === "string" && r) {
    const t = Date.parse(r);
    if (Number.isFinite(t)) resetsAt = t;
  }
  return { pct: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)), resetsAt };
}

/** A window whose reset time has passed is back at 0. */
export function currentWindow(w: UsageWindow | null, now = Date.now()): UsageWindow | null {
  if (!w) return null;
  if (w.resetsAt !== null && w.resetsAt <= now) return { pct: 0, resetsAt: null };
  return w;
}

/** "Claude usage limit reached|1766300000" and friends, from an error or notification text. */
export const LIMIT_RE = /usage limit|rate limit|hit your limit|limit reached|limit will reset|out of (?:extra )?usage/i;

export function limitResetFromText(text: string, now = Date.now()): number | null {
  const m = /\|(\d{10,13})\b/.exec(text);
  if (m) {
    const n = Number(m[1]);
    const ms = n < 100_000_000_000 ? n * 1000 : n;
    if (ms > now) return ms;
  }
  return null;
}

export class AccountStore {
  private file: AccountsFile;
  private usageFile: UsageFile;
  private mtime = 0;

  constructor(
    private dir = defaultStateDir(),
    private mainDir = defaultClaudeHome(),
  ) {
    this.file = this.readFile();
    this.usageFile = this.readUsage();
  }

  get accountsPath(): string {
    return path.join(this.dir, "accounts.json");
  }

  get usagePath(): string {
    return path.join(this.dir, "usage.json");
  }

  /** The main account's own folder (where its settings and projects live). */
  get mainHome(): string {
    return this.mainDir;
  }

  private readFile(): AccountsFile {
    const fresh: AccountsFile = { version: 1, active: MAIN_ID, accounts: [], statuslineNext: null };
    let raw: any;
    try {
      const st = fs.statSync(this.accountsPath);
      this.mtime = st.mtimeMs;
      raw = JSON.parse(fs.readFileSync(this.accountsPath, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return withMain(fresh);
      throw new Error(`Cannot read ${this.accountsPath}: ${(e as Error).message}. Fix or delete it.`);
    }
    const accounts: AccountRecord[] = Array.isArray(raw?.accounts)
      ? raw.accounts
          .filter((a: any) => a && typeof a.id === "string" && /^[a-z0-9-]{1,24}$/.test(a.id) && validLabel(a.label))
          .map((a: any) => ({
            id: a.id,
            label: String(a.label).trim(),
            configDir: a.id === MAIN_ID ? null : typeof a.configDir === "string" && path.isAbsolute(a.configDir) ? a.configDir : null,
            addedAt: Number.isFinite(a.addedAt) ? a.addedAt : 0,
          }))
          .filter((a: AccountRecord) => a.id === MAIN_ID || a.configDir)
      : [];
    const f: AccountsFile = {
      version: 1,
      active: typeof raw?.active === "string" ? raw.active : MAIN_ID,
      accounts,
      statuslineNext: typeof raw?.statuslineNext === "string" && raw.statuslineNext.trim() ? raw.statuslineNext : null,
    };
    const out = withMain(f);
    if (!out.accounts.some((a) => a.id === out.active)) out.active = MAIN_ID;
    return out;
  }

  private readUsage(): UsageFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.usagePath, "utf8"));
      const usage: Record<string, UsageRecord> = {};
      for (const [k, v] of Object.entries<any>(raw?.usage ?? {})) {
        if (!v || typeof v !== "object") continue;
        usage[k] = {
          fiveHour: v.fiveHour && Number.isFinite(v.fiveHour.pct) ? { pct: v.fiveHour.pct, resetsAt: v.fiveHour.resetsAt ?? null } : null,
          sevenDay: v.sevenDay && Number.isFinite(v.sevenDay.pct) ? { pct: v.sevenDay.pct, resetsAt: v.sevenDay.resetsAt ?? null } : null,
          updatedAt: Number(v.updatedAt) || 0,
          limitedUntil: Number.isFinite(v.limitedUntil) ? v.limitedUntil : null,
        };
      }
      const alerted: Record<string, number> = {};
      for (const [k, v] of Object.entries<any>(raw?.alerted ?? {})) if (typeof v === "number") alerted[k] = v;
      return { usage, alerted };
    } catch {
      return { usage: {}, alerted: {} };
    }
  }

  /** Pick up edits another process (the CLI) made. Returns true if anything changed. */
  reloadIfChanged(): boolean {
    let m = 0;
    try {
      m = fs.statSync(this.accountsPath).mtimeMs;
    } catch {
      m = 0;
    }
    if (m === this.mtime) return false;
    const before = JSON.stringify(this.file);
    this.file = this.readFile();
    return JSON.stringify(this.file) !== before;
  }

  private save(): void {
    writeSecretFile(this.accountsPath, JSON.stringify(this.file, null, 2) + "\n");
    try {
      this.mtime = fs.statSync(this.accountsPath).mtimeMs;
    } catch {
      /* ignore */
    }
  }

  saveUsage(): void {
    // Drop alert keys for windows that reset more than a day ago.
    const cutoff = Date.now() - 86_400_000;
    for (const k of Object.keys(this.usageFile.alerted)) {
      const t = Number(k.split(":").pop());
      if (Number.isFinite(t) && t > 0 && t < cutoff) delete this.usageFile.alerted[k];
    }
    writeSecretFile(this.usagePath, JSON.stringify(this.usageFile) + "\n");
  }

  list(): AccountRecord[] {
    return this.file.accounts.map((a) => ({ ...a }));
  }

  get activeId(): string {
    return this.file.active;
  }

  get active(): AccountRecord {
    return this.get(this.file.active) ?? this.file.accounts[0];
  }

  get statuslineNext(): string | null {
    return this.file.statuslineNext;
  }

  setStatuslineNext(cmd: string | null): void {
    this.reloadIfChanged();
    this.file.statuslineNext = cmd && cmd.trim() ? cmd : null;
    this.save();
  }

  get(id: string): AccountRecord | undefined {
    return this.file.accounts.find((a) => a.id === id);
  }

  /** By id or label (case-insensitive). */
  find(key: string): AccountRecord | undefined {
    const k = key.trim().toLowerCase();
    return this.file.accounts.find((a) => a.id === k || a.label.toLowerCase() === k);
  }

  /** The folder Claude Code reads for this account. */
  homeOf(a: AccountRecord): string {
    return a.configDir ?? this.mainDir;
  }

  /** Account for a CLAUDE_CONFIG_DIR value as a Claude Code process saw it ("" or unset = main). */
  forConfigDir(dir: unknown): AccountRecord | undefined {
    if (typeof dir !== "string" || !dir.trim()) return this.get(MAIN_ID);
    const want = normalize(expandHome(dir.trim()));
    return this.file.accounts.find((a) => a.configDir && normalize(a.configDir) === want);
  }

  /** Environment for starting `claude` on this account (from a base env). */
  envFor(a: AccountRecord, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env = { ...base };
    if (a.configDir) env.CLAUDE_CONFIG_DIR = a.configDir;
    else delete env.CLAUDE_CONFIG_DIR;
    return env;
  }

  /** `env` arguments that start a command on this account (for tmux, whose server env we don't control). */
  envArgs(a: AccountRecord): string[] {
    return a.configDir ? ["env", `CLAUDE_CONFIG_DIR=${a.configDir}`] : ["env", "-u", "CLAUDE_CONFIG_DIR"];
  }

  /** Email Claude Code saved for the account's login (not a secret), or null. */
  email(a: AccountRecord): string | null {
    const file = a.configDir ? path.join(a.configDir, ".claude.json") : path.join(path.dirname(this.mainDir), ".claude.json");
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8"));
      const e = v?.oauthAccount?.emailAddress;
      return typeof e === "string" && e.length < 200 ? e : null;
    } catch {
      return null;
    }
  }

  setActive(id: string): AccountRecord {
    this.reloadIfChanged();
    const a = this.get(id);
    if (!a) throw new Error("No such account");
    this.file.active = a.id;
    this.save();
    return a;
  }

  rename(id: string, label: string): AccountRecord {
    this.reloadIfChanged();
    const a = this.file.accounts.find((x) => x.id === id);
    if (!a) throw new Error("No such account");
    if (!validLabel(label)) throw new Error("Names are 1 to 24 characters");
    if (this.file.accounts.some((x) => x.id !== id && x.label.toLowerCase() === label.trim().toLowerCase())) throw new Error("Another account has that name");
    a.label = label.trim();
    this.save();
    return { ...a };
  }

  /**
   * Register an account folder (created if missing) and link the shared entries from the main folder.
   * Never replaces anything already in the folder; reports what it couldn't link.
   */
  add(label: string, dir?: string): { account: AccountRecord; linked: string[]; skipped: string[] } {
    this.reloadIfChanged();
    if (!validLabel(label)) throw new Error("Names are 1 to 24 characters");
    if (this.file.accounts.length >= MAX_ACCOUNTS) throw new Error(`At most ${MAX_ACCOUNTS} accounts`);
    if (this.find(label)) throw new Error(`There is already an account called "${label.trim()}"`);
    let id = slug(label);
    if (id === MAIN_ID) id = "main-2";
    for (let n = 2; this.get(id); n++) id = `${slug(label).slice(0, 20)}-${n}`;
    const configDir = normalize(expandHome(dir?.trim() || path.join(os.homedir(), `.claude-${id}`)));
    if (normalize(configDir) === normalize(this.mainDir)) throw new Error("That is the main account's folder");
    if (this.file.accounts.some((a) => a.configDir && normalize(a.configDir) === configDir)) throw new Error("Another account already uses that folder");
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const { linked, skipped } = linkShared(this.mainDir, configDir);
    const account: AccountRecord = { id, label: label.trim(), configDir, addedAt: Date.now() };
    this.file.accounts.push(account);
    this.save();
    return { account: { ...account }, linked, skipped };
  }

  /** Forget an account (its folder and login stay; log out there first if you want). */
  remove(id: string): AccountRecord {
    this.reloadIfChanged();
    if (id === MAIN_ID) throw new Error("The main account can't be removed");
    const a = this.get(id);
    if (!a) throw new Error("No such account");
    this.file.accounts = this.file.accounts.filter((x) => x.id !== id);
    if (this.file.active === id) this.file.active = MAIN_ID;
    this.save();
    delete this.usageFile.usage[id];
    this.saveUsage();
    return a;
  }

  /** Does this account's folder hold a login? (File fallback, or on macOS a Keychain item we only check exists.) */
  loggedIn(a: AccountRecord): boolean {
    if (fs.existsSync(path.join(this.homeOf(a), ".credentials.json"))) return true;
    // Claude Code writes oauthAccount into its config file at login; good enough as a hint on macOS
    // (we never read the Keychain).
    return this.email(a) !== null;
  }

  usage(id: string): UsageRecord | undefined {
    return this.usageFile.usage[id];
  }

  /**
   * Record a status-line reading. Returns the alerts it crosses for the first time (80/95/100 per window
   * and reset period), and whether the stored reading changed.
   */
  recordUsage(id: string, fiveHour: UsageWindow | null, sevenDay: UsageWindow | null, now = Date.now()): { changed: boolean; alerts: UsageAlert[] } {
    const a = this.get(id);
    if (!a) return { changed: false, alerts: [] };
    const prev = this.usageFile.usage[id];
    const next: UsageRecord = {
      fiveHour: fiveHour ?? currentWindow(prev?.fiveHour ?? null, now),
      sevenDay: sevenDay ?? currentWindow(prev?.sevenDay ?? null, now),
      updatedAt: now,
      limitedUntil: prev?.limitedUntil && prev.limitedUntil > now ? prev.limitedUntil : null,
    };
    // A fresh reading under 100% means the account works again.
    if (next.limitedUntil && fiveHour && fiveHour.pct < 100 && (!sevenDay || sevenDay.pct < 100)) next.limitedUntil = null;
    const changed =
      !prev ||
      JSON.stringify([prev.fiveHour, prev.sevenDay, prev.limitedUntil]) !== JSON.stringify([next.fiveHour, next.sevenDay, next.limitedUntil]);
    this.usageFile.usage[id] = next;
    const alerts: UsageAlert[] = [];
    for (const [name, w] of [
      ["five_hour", fiveHour],
      ["seven_day", sevenDay],
    ] as const) {
      if (!w) continue;
      const level = [...ALERT_LEVELS].reverse().find((l) => w.pct >= l);
      if (!level) continue;
      const key = `${id}:${name}:${w.resetsAt ?? 0}`;
      if ((this.usageFile.alerted[key] ?? 0) >= level) continue;
      this.usageFile.alerted[key] = level;
      alerts.push({ accountId: id, label: a.label, window: name, level, pct: w.pct, resetsAt: w.resetsAt, suggest: this.roomiest(id, now) });
    }
    return { changed, alerts };
  }

  /** A session on this account hit a usage limit. */
  markLimited(id: string, until: number | null, now = Date.now()): boolean {
    const a = this.get(id);
    if (!a) return false;
    const u = this.usageFile.usage[id] ?? { fiveHour: null, sevenDay: null, updatedAt: 0, limitedUntil: null };
    // Unknown reset: use the 5-hour window's reset if we know it, else an hour as a placeholder.
    const fh = currentWindow(u.fiveHour, now);
    const t = until ?? (fh?.resetsAt && fh.resetsAt > now ? fh.resetsAt : now + 3600_000);
    if (u.limitedUntil && Math.abs(u.limitedUntil - t) < 60_000) return false;
    u.limitedUntil = t;
    this.usageFile.usage[id] = u;
    return true;
  }

  /** How full an account is: the fuller of its two windows, 100 while limited, null if never seen. */
  load(id: string, now = Date.now()): number | null {
    const u = this.usageFile.usage[id];
    if (!u) return null;
    if (u.limitedUntil && u.limitedUntil > now) return 100;
    const vals = [currentWindow(u.fiveHour, now)?.pct, currentWindow(u.sevenDay, now)?.pct].filter((x): x is number => typeof x === "number");
    return vals.length ? Math.max(...vals) : null;
  }

  /** The other account with the most room (known readings first). */
  roomiest(exceptId: string, now = Date.now()): { id: string; label: string } | null {
    const cands = this.file.accounts
      .filter((a) => a.id !== exceptId)
      .map((a) => ({ a, load: this.load(a.id, now) }))
      .filter((c) => c.load === null || c.load < 95)
      .sort((x, y) => (x.load ?? 50) - (y.load ?? 50));
    return cands.length ? { id: cands[0].a.id, label: cands[0].a.label } : null;
  }

  view(sessionsByAccount: Map<string, number> = new Map(), now = Date.now()): AccountView[] {
    return this.file.accounts.map((a) => {
      const u = this.usageFile.usage[a.id];
      const fh = currentWindow(u?.fiveHour ?? null, now);
      const sd = currentWindow(u?.sevenDay ?? null, now);
      const limUntil = u?.limitedUntil && u.limitedUntil > now ? u.limitedUntil : null;
      const atLimit = (w: UsageWindow | null) => !!w && w.pct >= 100;
      const limited = limUntil !== null || atLimit(fh) || atLimit(sd);
      const until = limUntil ?? [fh, sd].filter((w) => atLimit(w) && w!.resetsAt).map((w) => w!.resetsAt!).sort((x, y) => y - x)[0] ?? null;
      return {
        id: a.id,
        label: a.label,
        email: this.email(a),
        active: a.id === this.file.active,
        loggedIn: this.loggedIn(a),
        fiveHour: fh,
        sevenDay: sd,
        updatedAt: u?.updatedAt || null,
        limited,
        limitedUntil: limited ? until : null,
        sessions: sessionsByAccount.get(a.id) ?? 0,
      };
    });
  }
}

function withMain(f: AccountsFile): AccountsFile {
  if (!f.accounts.some((a) => a.id === MAIN_ID)) f.accounts.unshift({ id: MAIN_ID, label: "Main", configDir: null, addedAt: 0 });
  else f.accounts.sort((x, y) => (x.id === MAIN_ID ? -1 : y.id === MAIN_ID ? 1 : 0));
  return f;
}

function normalize(p: string): string {
  const r = path.resolve(p);
  try {
    return fs.realpathSync(r);
  } catch {
    return r.replace(/\/+$/, "");
  }
}

/** Link SHARED_ENTRIES from main into dir. Existing entries in dir are left alone (reported as skipped). */
export function linkShared(mainDir: string, dir: string): { linked: string[]; skipped: string[] } {
  const linked: string[] = [];
  const skipped: string[] = [];
  fs.mkdirSync(mainDir, { recursive: true, mode: 0o700 });
  for (const name of SHARED_ENTRIES) {
    const src = path.join(mainDir, name);
    const dst = path.join(dir, name);
    if (!fs.existsSync(src) && ENSURE_IN_MAIN.has(name)) {
      if (name === "projects") fs.mkdirSync(src, { recursive: true, mode: 0o700 });
      else fs.writeFileSync(src, "{}\n", { mode: 0o600, flag: "wx" });
    }
    if (!fs.existsSync(src)) continue;
    let exists = false;
    try {
      fs.lstatSync(dst);
      exists = true;
    } catch {
      /* free */
    }
    if (exists) {
      let same = false;
      try {
        same = fs.realpathSync(dst) === fs.realpathSync(src);
      } catch {
        /* dangling */
      }
      if (!same) skipped.push(name);
      continue;
    }
    fs.symlinkSync(src, dst);
    linked.push(name);
  }
  return { linked, skipped };
}

/** zsh/bash function so plain `claude` in a new terminal starts on the active account. */
export function shellInit(cliBase = "claude-watch"): string {
  return [
    "# Claude Watch: plain `claude` starts on the account you picked (claude-watch accounts use <name>).",
    "claude() {",
    '  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then command claude "$@"; return; fi',
    "  local __cw_dir",
    `  __cw_dir="$(${cliBase} accounts dir 2>/dev/null)"`,
    '  if [ -n "$__cw_dir" ]; then CLAUDE_CONFIG_DIR="$__cw_dir" command claude "$@"; else command claude "$@"; fi',
    "}",
    "",
  ].join("\n");
}
