/**
 * Which Claude Code sessions are open in a running process right now.
 * Claude Code writes ~/.claude/sessions/<pid>.json ({pid, sessionId, cwd, kind, ...}) for every running
 * CLI process (interactive and background). Not a documented API: if the folder is missing, nothing is live.
 */
import fs from "node:fs";
import path from "node:path";

export interface LiveSession {
  pid: number;
  cwd: string;
  startedAt: number;
  kind: string;
}

export async function liveSessions(claudeDir: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const [id, s] of await liveSessionInfo(claudeDir)) out.set(id, s.pid);
  return out;
}

/** Running Claude Code sessions with what their pid file says about them. */
export async function liveSessionInfo(claudeDir: string): Promise<Map<string, LiveSession>> {
  const out = new Map<string, LiveSession>();
  const dir = path.join(claudeDir, "sessions");
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const o = JSON.parse(await fs.promises.readFile(path.join(dir, n), "utf8"));
      const pid = Number(o?.pid);
      if (typeof o?.sessionId !== "string" || !Number.isInteger(pid) || pid <= 0) continue;
      process.kill(pid, 0); // throws if the process is gone
      out.set(o.sessionId, {
        pid,
        cwd: typeof o.cwd === "string" ? o.cwd : "",
        startedAt: Number.isFinite(o.startedAt) ? Math.floor(o.startedAt) : Date.now(),
        kind: typeof o.kind === "string" ? o.kind : "",
      });
    } catch (e) {
      // EPERM means it exists but belongs to someone else: still live.
      if ((e as NodeJS.ErrnoException).code === "EPERM") {
        /* can't read pid/session reliably here; skip */
      }
    }
  }
  return out;
}
