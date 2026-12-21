/**
 * Prompt delivery into a Claude Code session running in a plain macOS Terminal.app window
 * (no tmux): find the session's tty from its pid, then type into the Terminal tab with that tty
 * using AppleScript's `do script … in tab`, which types the text and presses Return.
 *
 * Needs no extra permission when the bridge itself runs inside Terminal (Terminal scripting
 * itself). Started elsewhere, macOS asks once to let it control Terminal.
 */
import { run, type Runner } from "./exec.js";

const SCRIPT = `
on run argv
  set targetTty to item 1 of argv
  set mode to item 2 of argv
  tell application "Terminal"
    repeat with w in windows
      -- Some windows (settings, inspectors) have no tabs; skip them.
      set theTabs to {}
      try
        set theTabs to tabs of w
      end try
      repeat with t in theTabs
        set tabTty to ""
        try
          set tabTty to tty of t
        end try
        if tabTty is targetTty then
          if mode is "probe" then return "found"
          if mode is "esc" then
            do script (ASCII character 27) in t
          else
            do script (item 3 of argv) in t
          end if
          return "typed"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run`;

export class TerminalApp {
  private ttyCache = new Map<number, { tty: string | null; at: number }>();

  constructor(private runner: Runner = run, private enabled = process.platform === "darwin" && process.env.CLAUDE_WATCH_TERMINAL !== "0") {}

  /** /dev/ttysNNN of a process, or null (no tty, or not a real terminal). */
  async ttyOf(pid: number): Promise<string | null> {
    if (!this.enabled) return null;
    const c = this.ttyCache.get(pid);
    if (c && Date.now() - c.at < 60_000) return c.tty;
    const r = await this.runner("ps", ["-o", "tty=", "-p", String(pid)]);
    const t = r.stdout.trim();
    const tty = r.code === 0 && /^ttys\d+$/.test(t) ? `/dev/${t}` : null;
    this.ttyCache.set(pid, { tty, at: Date.now() });
    return tty;
  }

  /** Is there a Terminal.app tab on this tty? */
  async hasTab(tty: string): Promise<boolean> {
    if (!this.enabled) return false;
    return (await this.osa(tty, "probe")) === "found";
  }

  async type(tty: string, text: string): Promise<void> {
    const clean = text.replace(/[\r\n]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!clean) throw new Error("empty prompt");
    const r = await this.osa(tty, "type", clean);
    if (r !== "typed") throw new Error(r === "missing" ? "Terminal tab not found" : `Terminal didn't take it: ${r}`);
  }

  /** Esc (interrupt). Terminal also sends Return, which Claude Code ignores on an empty prompt. */
  async escape(tty: string): Promise<void> {
    const r = await this.osa(tty, "esc");
    if (r !== "typed") throw new Error(r === "missing" ? "Terminal tab not found" : `Terminal didn't take it: ${r}`);
  }

  private async osa(tty: string, mode: string, text = ""): Promise<string> {
    // Text goes in as an argument, never into the script source.
    const r = await this.runner("osascript", ["-e", SCRIPT, tty, mode, text], { timeoutMs: 8000 });
    return r.code === 0 ? r.stdout.trim() : (r.stderr.trim() || `osascript exited ${r.code}`);
  }
}
