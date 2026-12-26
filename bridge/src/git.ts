import fs from "node:fs";
import { run } from "./exec.js";

const cache = new Map<string, { branch: string | null; at: number }>();
const TTL_MS = 30_000;

/** Current git branch for a directory, cached for 30 s. null if not a repo / detached. */
export async function gitBranch(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.branch;
  let branch: string | null = null;
  if (fs.existsSync(cwd)) {
    const r = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 2000 });
    const b = r.stdout.trim();
    if (r.code === 0 && b && b !== "HEAD") branch = b;
  }
  cache.set(cwd, { branch, at: Date.now() });
  return branch;
}
