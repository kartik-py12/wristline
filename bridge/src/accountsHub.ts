/**
 * The bridge's side of accounts: what the watch sees (accounts list with usage), switching, moving
 * idle sessions to another account, usage readings from the status line, and limit alerts.
 *
 * Nothing here switches by itself: a switch or a move only happens when the user asks for it
 * (from the watch or the CLI).
 */
import fs from "node:fs";
import path from "node:path";
import {
  AccountStore,
  LIMIT_RE,
  limitResetFromText,
  parseWindow,
  type AccountRecord,
  type AccountView,
  type UsageAlert,
} from "./accounts.js";
import { run, type Runner } from "./exec.js";
import { log } from "./log.js";
import type { SessionRecord, SessionStore, WatchEvent } from "./sessions.js";
import { tmuxSessionName } from "./tmux.js";

type Json = Record<string, any>;

export interface MoveResult {
  sessionId: string;
  ok: boolean;
  error?: string;
}

export interface HubDeps {
  store: SessionStore;
  accounts: AccountStore;
  broadcast: (msg: Json) => void;
  /** Refresh which sessions a live Claude Code process still has open (rec.livePid). */
  refreshLive: () => Promise<void>;
  /** Is this session's tmux pane alive? */
  paneAlive: (rec: SessionRecord) => Promise<boolean>;
  /** Type text into the session's tmux pane. */
  typeInPane: (rec: SessionRecord, text: string) => Promise<void>;
  runner?: Runner;
  tmuxBin?: string;
  claudeBin?: string;
  /** How long to wait for a session to close after /exit (ms). */
  exitWaitMs?: number;
}

/** Continue a session that a limit stopped, once it's on the new account. */
export const CONTINUE_PROMPT = "Continue where you left off.";

/** Claude Code's own wording when a turn stops at a usage limit (kept narrow: assistant text quoting "rate limit" in code must not match). */
const LIMIT_TEXT_RE = /^(?:Claude AI usage limit reached|You(?:'|’)ve (?:hit|reached) your (?:usage |session |weekly )?limit|(?:5-hour|Weekly|Session|Opus) limit reached|Usage limit reached)/i;

export class AccountsHub {
  private lastJson = "";
  private pendingBroadcast: NodeJS.Timeout | null = null;
  private runner: Runner;
  private tmuxBin: string;
  private claudeBin: string;

  constructor(private d: HubDeps) {
    this.runner = d.runner ?? run;
    this.tmuxBin = d.tmuxBin ?? (process.env.CLAUDE_WATCH_TMUX || "tmux");
    this.claudeBin = d.claudeBin ?? (process.env.CLAUDE_WATCH_CLAUDE_BIN || "claude");
  }

  get store(): AccountStore {
    return this.d.accounts;
  }

  /** Environment for any new Claude Code process the bridge starts: the active account. */
  activeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return this.d.accounts.envFor(this.d.accounts.active, base);
  }

  view(): { accounts: AccountView[]; activeId: string } {
    const counts = new Map<string, number>();
    for (const r of this.d.store.all()) {
      const s = r.session;
      if (!s.account || s.status === "ended") continue;
      counts.set(s.account, (counts.get(s.account) ?? 0) + 1);
    }
    return { accounts: this.d.accounts.view(counts), activeId: this.d.accounts.activeId };
  }

  /** Broadcast accounts.updated if anything the watch sees changed (coalesced). */
  changed(now = false): void {
    if (now) return this.flush();
    if (this.pendingBroadcast) return;
    this.pendingBroadcast = setTimeout(() => this.flush(), 300);
    this.pendingBroadcast.unref?.();
  }

  private flush(): void {
    if (this.pendingBroadcast) clearTimeout(this.pendingBroadcast);
    this.pendingBroadcast = null;
    const v = this.view();
    const json = JSON.stringify(v);
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.d.broadcast({ t: "accounts.updated", ...v });
  }

  /** Every couple of seconds: CLI edits, windows that reset, limits that lifted. */
  tick(): void {
    this.d.accounts.reloadIfChanged();
    this.flush();
  }

  close(): void {
    if (this.pendingBroadcast) clearTimeout(this.pendingBroadcast);
    this.pendingBroadcast = null;
  }

  // ------------------------------------------------------------------ inputs

  /** A hook payload: which account folder the session runs under. */
  onHook(rec: SessionRecord, p: Json): void {
    if (!("_config_dir" in p)) return;
    const a = this.d.accounts.forConfigDir(p._config_dir);
    const id = a?.id ?? null;
    if (rec.session.account !== id) {
      this.d.store.patch(rec.session.id, { account: id });
      this.changed();
    }
    // A new prompt that went through means the limit is behind it.
    if (p._event === "UserPromptSubmit" && rec.session.limited) this.d.store.patch(rec.session.id, { limited: false });
  }

  /** Session events: notice turns stopped by a usage limit. */
  onEvent(sessionId: string, ev: WatchEvent): void {
    const text = ev.text ?? "";
    const isLimit = ev.kind === "error" || ev.kind === "notification" ? LIMIT_RE.test(text) : ev.kind === "assistant_text" && LIMIT_TEXT_RE.test(text.trim());
    if (!isLimit) return;
    const rec = this.d.store.get(sessionId);
    if (!rec) return;
    if (!rec.session.limited) this.d.store.patch(sessionId, { limited: true });
    const acct = rec.session.account ? this.d.accounts.get(rec.session.account) : undefined;
    if (!acct) return;
    if (this.d.accounts.markLimited(acct.id, limitResetFromText(text))) {
      this.d.accounts.saveUsage();
      const until = this.d.accounts.usage(acct.id)?.limitedUntil ?? null;
      this.alert({ accountId: acct.id, label: acct.label, window: "five_hour", level: 100, pct: 100, resetsAt: until, suggest: this.d.accounts.roomiest(acct.id) });
      this.changed(true);
    }
  }

  /** POST /statusline from `claude-watch statusline`. Returns what the status line prints. */
  onStatusline(body: Json): Json {
    this.d.accounts.reloadIfChanged();
    const a = this.d.accounts.forConfigDir(body?.config_dir);
    if (!a) return { label: null, next: this.d.accounts.statuslineNext };
    if (typeof body?.session_id === "string") {
      const rec = this.d.store.get(body.session_id);
      if (rec && rec.session.account !== a.id) this.d.store.patch(body.session_id, { account: a.id });
    }
    const rl = body?.rate_limits ?? {};
    const fh = parseWindow(rl.five_hour);
    const sd = parseWindow(rl.seven_day);
    if (fh || sd) {
      const { changed, alerts } = this.d.accounts.recordUsage(a.id, fh, sd);
      if (changed || alerts.length) this.d.accounts.saveUsage();
      for (const al of alerts) this.alert(al);
      if (changed) this.changed();
    }
    const u = this.d.accounts.usage(a.id);
    const v = this.d.accounts.view().find((x) => x.id === a.id);
    return { label: a.label, fiveHour: v?.fiveHour ?? u?.fiveHour ?? null, sevenDay: v?.sevenDay ?? u?.sevenDay ?? null, next: this.d.accounts.statuslineNext };
  }

  private alert(al: UsageAlert): void {
    log.info(`Usage: ${al.label} at ${Math.round(al.pct)}% of its ${al.window === "five_hour" ? "5-hour" : "weekly"} limit`);
    this.d.broadcast({ t: "account.alert", ...al });
  }

  // ------------------------------------------------------------------ switching

  /**
   * Make `accountId` the account new sessions use, and move the listed sessions onto it.
   * Only sessions that aren't mid-turn can move: each is resumed (same conversation, same id) in a new
   * tmux session on the new account. A tmux session waiting for input is closed with /exit first.
   */
  async switchTo(accountId: unknown, move: unknown): Promise<{ ok: boolean; error?: string; moved: MoveResult[] }> {
    if (typeof accountId !== "string") return { ok: false, error: "Pick an account", moved: [] };
    this.d.accounts.reloadIfChanged();
    const target = this.d.accounts.get(accountId);
    if (!target) return { ok: false, error: "No such account", moved: [] };
    const prev = this.d.accounts.activeId;
    this.d.accounts.setActive(target.id);
    if (prev !== target.id) log.info(`Active account: ${target.label}`);
    const ids = Array.isArray(move) ? move.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
    const moved: MoveResult[] = [];
    if (ids.length) await this.d.refreshLive();
    for (const sid of ids) moved.push(await this.moveSession(sid, target));
    this.changed(true);
    return { ok: true, moved };
  }

  /** Why this session can't move right now, or null if it can. */
  async moveBlocker(rec: SessionRecord, target: AccountRecord): Promise<string | null> {
    const s = rec.session;
    if (s.account === target.id && !s.limited) return "Already on that account";
    if (s.status === "working" || s.status === "needs_permission" || rec.sdkRunning) return "Busy right now; move it once it stops";
    const enc = rec.transcriptPath ? path.basename(path.dirname(rec.transcriptPath)) : null;
    if (!enc) return "Its history file isn't known yet";
    const there = path.join(this.d.accounts.homeOf(target), "projects", enc, `${s.id}.jsonl`);
    if (!fs.existsSync(there)) return "That account can't see this session's history (its projects folder isn't shared)";
    if (rec.agentId) return "Background sessions can't move yet; stop it first";
    const inTmux = !!rec.tmuxPane && (await this.d.paneAlive(rec));
    if (rec.livePid && !inTmux) return "Still open in a terminal; close it there first";
    return null;
  }

  private async moveSession(sid: string, target: AccountRecord): Promise<MoveResult> {
    const rec = this.d.store.get(sid);
    if (!rec) return { sessionId: sid, ok: false, error: "Unknown session" };
    const why = await this.moveBlocker(rec, target);
    if (why) return { sessionId: sid, ok: false, error: why };
    const s = rec.session;
    try {
      if (rec.tmuxPane && (await this.d.paneAlive(rec))) {
        // Close the old process so two never write one conversation.
        await this.d.typeInPane(rec, "/exit");
        const end = Date.now() + (this.d.exitWaitMs ?? 8000);
        while (Date.now() < end && (await this.d.paneAlive(rec)) && this.d.store.get(sid)?.session.status !== "ended") await sleep(200);
        await this.d.refreshLive();
        if (this.d.store.get(sid)?.session.status !== "ended" && rec.livePid) return { sessionId: sid, ok: false, error: "It didn't close after /exit; close it in its terminal first" };
      }
      const name = tmuxSessionName(s.cwd || "session");
      const args = ["new-session", "-d", "-s", name, ...(s.cwd ? ["-c", s.cwd] : []), "--", ...this.d.accounts.envArgs(target), this.claudeBin, "--resume", s.id];
      if (s.limited) args.push(CONTINUE_PROMPT);
      const r = await this.runner(this.tmuxBin, args);
      if (r.code !== 0) return { sessionId: sid, ok: false, error: `tmux couldn't start it: ${r.stderr.trim().slice(0, 120)}` };
      rec.tmuxPane = null;
      rec.tmuxAlive = false;
      this.d.store.patch(sid, { account: target.id, limited: false, status: s.limited ? "working" : "waiting_input", activity: `Moved to ${target.label}`, lastActivityAt: Date.now() });
      this.d.store.addEvent(sid, { ts: Date.now(), kind: "status", text: `Moved to ${target.label} (tmux session ${name})` });
      log.info(`Moved "${s.name}" to ${target.label} in tmux session ${name}`);
      return { sessionId: sid, ok: true };
    } catch (e) {
      return { sessionId: sid, ok: false, error: (e as Error).message };
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
