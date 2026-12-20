/**
 * Which Claude Code sessions are open in a running process right now.
 * Claude Code writes ~/.claude/sessions/<pid>.json ({pid, sessionId, cwd, kind, ...}) for every running
 * CLI process (interactive and background). Not a documented API: if the folder is missing, nothing is live.
 */
import fs from "node:fs";
import path from "node:path";

export async function liveSessions(claudeDir: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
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
      out.set(o.sessionId, pid);
    } catch (e) {
      // EPERM means it exists but belongs to someone else: still live.
      if ((e as NodeJS.ErrnoException).code === "EPERM") {
        /* can't read pid/session reliably here; skip */
      }
    }
  }
  return out;
}
