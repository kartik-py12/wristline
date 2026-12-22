/**
 * Prompt delivery into tmux panes, and the `claude-watch run` wrapper.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { run, type Runner } from "./exec.js";
import { AccountStore } from "./accounts.js";

const PANE_RE = /^%\d+$/;

/** A pane plus the server socket it lives on ($TMUX's first field), so non-default servers work too. */
export interface PaneRef {
  pane: string;
  socket?: string | null;
}

export function validSocket(s: unknown): s is string {
  return typeof s === "string" && s.startsWith("/") && s.length < 512 && !/[\u0000\n]/.test(s);
}

export class Tmux {
  constructor(private runner: Runner = run, private bin = process.env.CLAUDE_WATCH_TMUX || "tmux") {}

  private tmux(ref: PaneRef, args: string[]) {
    const pre = ref.socket && validSocket(ref.socket) ? ["-S", ref.socket] : [];
    return this.runner(this.bin, [...pre, ...args]);
  }

  async available(): Promise<boolean> {
    return (await this.runner(this.bin, ["-V"])).code === 0;
  }

  async paneAlive(ref: PaneRef): Promise<boolean> {
    if (!PANE_RE.test(ref.pane)) return false;
    const r = await this.tmux(ref, ["display-message", "-p", "-t", ref.pane, "#{pane_id}"]);
    return r.code === 0 && r.stdout.trim() === ref.pane;
  }

  /** Type text literally, then press Enter as a separate key event. */
  async sendPrompt(ref: PaneRef, text: string): Promise<void> {
    if (!PANE_RE.test(ref.pane)) throw new Error("bad tmux pane id");
    // Newlines would submit early inside the TUI; control chars could trigger shortcuts.
    const clean = text.replace(/[\r\n]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!clean) throw new Error("empty prompt");
    let r = await this.tmux(ref, ["send-keys", "-t", ref.pane, "-l", "--", clean]);
    if (r.code !== 0) throw new Error(`tmux send-keys failed: ${r.stderr.trim()}`);
    await new Promise((res) => setTimeout(res, 150));
    r = await this.tmux(ref, ["send-keys", "-t", ref.pane, "Enter"]);
    if (r.code !== 0) throw new Error(`tmux send-keys failed: ${r.stderr.trim()}`);
  }

  /** Panes of the default tmux server: pane id -> pid of the pane's first process. */
  async listPanes(): Promise<Array<{ pane: string; pid: number }>> {
    const r = await this.runner(this.bin, ["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"]);
    if (r.code !== 0) return [];
    return r.stdout
      .split("\n")
      .map((l) => l.trim().split(" "))
      .filter(([p, n]) => PANE_RE.test(p ?? "") && /^\d+$/.test(n ?? ""))
      .map(([p, n]) => ({ pane: p, pid: Number(n) }));
  }

  async sendEscape(ref: PaneRef): Promise<void> {
    if (!PANE_RE.test(ref.pane)) throw new Error("bad tmux pane id");
    const r = await this.tmux(ref, ["send-keys", "-t", ref.pane, "Escape"]);
    if (r.code !== 0) throw new Error(`tmux send-keys failed: ${r.stderr.trim()}`);
  }
}

export function tmuxSessionName(cwd: string): string {
  const project = (path.basename(cwd) || "session").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 24) || "session";
  return `cw-${project}-${crypto.randomBytes(2).toString("hex")}`;
}

/** `claude-watch run [claude args...]`: start claude in a new tmux session and attach. Returns exit code. */
export async function runInTmux(claudeArgs: string[]): Promise<number> {
  const tmux = process.env.CLAUDE_WATCH_TMUX || "tmux";
  if ((await run(tmux, ["-V"])).code !== 0) {
    console.error("tmux is not installed. Install it with Homebrew:\n\n  brew install tmux\n\nthen run `claude-watch run` again.");
    return 1;
  }
  const cwd = process.cwd();
  const name = tmuxSessionName(cwd);
  const claudeBin = process.env.CLAUDE_WATCH_CLAUDE_BIN || "claude";
  // Start on the active account, unless the caller already picked a folder with CLAUDE_CONFIG_DIR.
  let envArgs: string[] = [];
  if (!process.env.CLAUDE_CONFIG_DIR) {
    try {
      const st = new AccountStore();
      envArgs = st.envArgs(st.active);
    } catch {
      /* no accounts file: plain claude */
    }
  }
  const cmd = [...envArgs, claudeBin, ...claudeArgs];
  if (process.env.TMUX) {
    // Already inside tmux: create detached, then switch this client to it.
    const r = await run(tmux, ["new-session", "-d", "-s", name, "-c", cwd, "--", ...cmd]);
    if (r.code !== 0) {
      console.error(`tmux new-session failed: ${r.stderr.trim()}`);
      return 1;
    }
    const s = await run(tmux, ["switch-client", "-t", name]);
    if (s.code !== 0) console.error(`Started tmux session ${name}; switch to it with: tmux switch-client -t ${name}`);
    else console.error(`Switched to tmux session ${name}`);
    return 0;
  }
  console.error(`Starting ${claudeBin} in tmux session ${name} (detach with Ctrl-b d, reattach with: tmux attach -t ${name})`);
  return await new Promise<number>((resolve) => {
    const child = spawn(tmux, ["new-session", "-s", name, "-c", cwd, "--", ...cmd], { stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 0));
    child.on("error", (e) => {
      console.error(`Could not start tmux: ${e.message}`);
      resolve(1);
    });
  });
}
