/**
 * Claude Code background sessions ("agents": `claude --bg`, the agent view's sessions). They run on
 * an internal pty with no terminal window, so neither tmux nor Terminal.app delivery reaches them.
 *
 * - list:   `claude agents --json` -> [{id, sessionId, name, cwd, kind, state, startedAt}]
 * - send:   attach in a hidden tmux session (`claude attach <id>`), type, Enter. Detaching (killing
 *           that tmux session) leaves the agent running; the pane is reused, then closed when unused.
 * - create: `claude --bg <prompt>` in the chosen folder; prints the new id.
 */
import { spawn } from "node:child_process";
import { log } from "./log.js";
import { run, type Runner } from "./exec.js";

export interface AgentInfo {
  id: string; // short id that attach/logs/stop take
  sessionId: string;
  name: string;
  cwd: string;
  state: string;
}

const LIST_TTL_MS = 10_000;
const ATTACH_IDLE_MS = 10 * 60_000;
const ATTACH_READY_MS = 4_000;

export class BackgroundAgents {
  private cache: { at: number; list: AgentInfo[] } | null = null;
  private attached = new Map<string, { name: string; timer: NodeJS.Timeout }>();

  constructor(
    private runner: Runner = run,
    private bin = process.env.CLAUDE_WATCH_CLAUDE_BIN || "claude",
    private tmuxBin = process.env.CLAUDE_WATCH_TMUX || "tmux",
    readonly enabled = process.env.CLAUDE_WATCH_AGENTS !== "0",
  ) {}

  async list(force = false): Promise<AgentInfo[]> {
    if (!this.enabled) return [];
    if (!force && this.cache && Date.now() - this.cache.at < LIST_TTL_MS) return this.cache.list;
    const r = await this.runner(this.bin, ["agents", "--json"], { timeoutMs: 10_000 });
    let list: AgentInfo[] = [];
    if (r.code === 0) {
      try {
        const arr = JSON.parse(r.stdout);
        if (Array.isArray(arr)) {
          list = arr
            .filter((a) => a && typeof a.sessionId === "string" && typeof a.id === "string" && a.kind === "background")
            .map((a) => ({ id: a.id, sessionId: a.sessionId, name: typeof a.name === "string" ? a.name : "", cwd: typeof a.cwd === "string" ? a.cwd : "", state: String(a.state ?? "") }));
        }
      } catch {
        log.debug("claude agents --json: unparseable");
      }
    }
    this.cache = { at: Date.now(), list };
    return list;
  }

  /** Last listed agents without running the CLI (may be empty or up to 10 s old). */
  cachedList(): AgentInfo[] {
    return this.cache?.list ?? [];
  }

  async find(sessionId: string): Promise<AgentInfo | undefined> {
    return (await this.list()).find((a) => a.sessionId === sessionId);
  }

  /** Type a prompt into a background session. */
  async send(agent: AgentInfo, text: string): Promise<void> {
    const clean = text.replace(/[\r\n]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!clean) throw new Error("empty prompt");
    const pane = await this.attach(agent);
    let r = await this.runner(this.tmuxBin, ["send-keys", "-t", pane, "-l", "--", clean]);
    if (r.code !== 0) throw new Error(`couldn't type into the agent: ${r.stderr.trim()}`);
    await new Promise((res) => setTimeout(res, 150));
    r = await this.runner(this.tmuxBin, ["send-keys", "-t", pane, "Enter"]);
    if (r.code !== 0) throw new Error(`couldn't type into the agent: ${r.stderr.trim()}`);
  }

  async escape(agent: AgentInfo): Promise<void> {
    const pane = await this.attach(agent);
    const r = await this.runner(this.tmuxBin, ["send-keys", "-t", pane, "Escape"]);
    if (r.code !== 0) throw new Error(`couldn't stop the agent: ${r.stderr.trim()}`);
  }

  /** Start a new background session in `cwd` with a first prompt. Returns its ids. */
  create(cwd: string, prompt: string, env: NodeJS.ProcessEnv = process.env): Promise<{ id: string; sessionId: string | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, ["--bg", prompt], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
      let out = "";
      let err = "";
      const t = setTimeout(() => child.kill(), 30_000);
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
      child.on("close", async (code) => {
        clearTimeout(t);
        const id = /claude attach ([0-9a-f]{6,})/.exec(out)?.[1] ?? /\b([0-9a-f]{8})\b/.exec(out)?.[1];
        if (code !== 0 || !id) return reject(new Error(`claude --bg failed: ${(err || out).trim().slice(0, 200)}`));
        const info = (await this.list(true)).find((a) => a.id === id);
        resolve({ id, sessionId: info?.sessionId ?? null });
      });
    });
  }

  private async attach(agent: AgentInfo): Promise<string> {
    const name = `cwattach-${agent.id.replace(/[^0-9a-f]/g, "")}`;
    const have = this.attached.get(agent.id);
    const alive = (await this.runner(this.tmuxBin, ["has-session", "-t", name])).code === 0;
    if (!alive) {
      const r = await this.runner(this.tmuxBin, ["new-session", "-d", "-s", name, "-x", "160", "-y", "45", "--", this.bin, "attach", agent.id]);
      if (r.code !== 0) throw new Error(`couldn't attach to the agent: ${r.stderr.trim() || "tmux failed"}`);
      await new Promise((res) => setTimeout(res, ATTACH_READY_MS)); // let the attach client draw its prompt
    }
    if (have) clearTimeout(have.timer);
    const timer = setTimeout(() => void this.detach(agent.id, name), ATTACH_IDLE_MS);
    timer.unref?.();
    this.attached.set(agent.id, { name, timer });
    return name;
  }

  private async detach(id: string, name: string): Promise<void> {
    this.attached.delete(id);
    await this.runner(this.tmuxBin, ["kill-session", "-t", name]); // the agent keeps running
  }

  async close(): Promise<void> {
    for (const [id, a] of [...this.attached]) {
      clearTimeout(a.timer);
      await this.detach(id, a.name);
    }
  }
}
