/**
 * Private Claude Code sessions: never shown on the watch, and Wristline's hooks do nothing for them
 * (PROTOCOL.md section 5a).
 *
 * A session is private if any of these holds:
 *   - its CLAUDE_CONFIG_DIR is listed in configDirs (or is under one),
 *   - its working directory is listed in dirs (or is under one),
 *   - its working directory, or a folder above it, contains a `.wristline-private` file,
 *   - its config dir or working directory is under ~/.claude-watch/apps/ (where worker apps keep
 *     their own data, docs/HUB-WORKER-API.md),
 *   - its transcript lives under a private config dir.
 *
 * Kept in ~/.claude-watch/private.json (0600): {"configDirs": [...], "dirs": [...]}.
 * The checks run in the hook client (so nothing is sent) and again in the bridge (defence in depth).
 */
import fs from "node:fs";
import path from "node:path";
import { writeSecretFile } from "../state.js";

export const PRIVATE_MARKER = ".wristline-private";

export interface PrivateConfig {
  configDirs: string[];
  dirs: string[];
}

export function privatePath(stateDir: string): string {
  return path.join(stateDir, "private.json");
}

/** Where worker apps keep their data; always private. */
export function appsDataRoot(stateDir: string): string {
  return path.join(stateDir, "apps");
}

const cleanList = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && path.isAbsolute(x) && x.length < 4096).map((x) => path.resolve(x)))] : [];

export function loadPrivate(stateDir: string): PrivateConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(privatePath(stateDir), "utf8"));
    return { configDirs: cleanList(raw?.configDirs), dirs: cleanList(raw?.dirs) };
  } catch {
    return { configDirs: [], dirs: [] };
  }
}

export function savePrivate(stateDir: string, cfg: PrivateConfig): void {
  writeSecretFile(privatePath(stateDir), JSON.stringify({ configDirs: cleanList(cfg.configDirs), dirs: cleanList(cfg.dirs) }, null, 2) + "\n");
}

/** Absolute, symlinks resolved where the path exists, lower-cased on macOS (case-insensitive file system). */
export function normPath(p: string, platform = process.platform): string {
  let out = path.resolve(p);
  try {
    out = fs.realpathSync.native(out);
  } catch {
    // Not there (yet): resolve the deepest existing parent so /tmp vs /private/tmp still match.
    const parts: string[] = [];
    let cur = out;
    for (;;) {
      const parent = path.dirname(cur);
      parts.unshift(path.basename(cur));
      if (parent === cur) break;
      cur = parent;
      try {
        out = path.join(fs.realpathSync.native(cur), ...parts);
        break;
      } catch {
        /* keep climbing */
      }
    }
  }
  return platform === "darwin" ? out.toLowerCase() : out;
}

/** True if [p] is [root] or inside it. Both already normalised. */
export function isUnder(p: string, root: string): boolean {
  if (p === root) return true;
  const r = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(r);
}

export interface SessionHints {
  cwd?: unknown;
  configDir?: unknown;
  transcriptPath?: unknown;
}

export class PrivateSessions {
  private configRoots: string[] = [];
  private dirRoots: string[] = [];
  private markerCache = new Map<string, { at: number; found: boolean }>();

  constructor(
    private stateDir: string,
    private platform = process.platform,
  ) {
    this.reload();
  }

  reload(): PrivateConfig {
    const cfg = loadPrivate(this.stateDir);
    const apps = normPath(appsDataRoot(this.stateDir), this.platform);
    this.configRoots = [apps, ...cfg.configDirs.map((d) => normPath(d, this.platform))];
    this.dirRoots = [apps, ...cfg.dirs.map((d) => normPath(d, this.platform))];
    this.markerCache.clear();
    return cfg;
  }

  /** Why the session is private, or null if it isn't. */
  reason(h: SessionHints): string | null {
    const str = (v: unknown) => (typeof v === "string" && v && path.isAbsolute(v) ? v : null);
    const cfg = str(h.configDir);
    if (cfg) {
      const n = normPath(cfg, this.platform);
      if (this.configRoots.some((r) => isUnder(n, r))) return "private config dir";
    }
    const tp = str(h.transcriptPath);
    if (tp) {
      const n = normPath(tp, this.platform);
      if (this.configRoots.some((r) => isUnder(n, r))) return "transcript in a private config dir";
    }
    const cwd = str(h.cwd);
    if (cwd) {
      const n = normPath(cwd, this.platform);
      if (this.dirRoots.some((r) => isUnder(n, r))) return "private folder";
      if (this.hasMarker(cwd)) return `${PRIVATE_MARKER} file`;
    }
    return null;
  }

  isPrivate(h: SessionHints): boolean {
    return this.reason(h) !== null;
  }

  /** Looks for .wristline-private in [dir] and every folder above it. Cached for 30 s per folder. */
  hasMarker(dir: string): boolean {
    const now = Date.now();
    const hit = this.markerCache.get(dir);
    if (hit && now - hit.at < 30_000) return hit.found;
    let found = false;
    let cur = path.resolve(dir);
    for (let i = 0; i < 64; i++) {
      try {
        if (fs.statSync(path.join(cur, PRIVATE_MARKER)).isFile()) {
          found = true;
          break;
        }
      } catch {
        /* not here */
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (this.markerCache.size > 2000) this.markerCache.clear();
    this.markerCache.set(dir, { at: now, found });
    return found;
  }
}

/** The session's working directory from the first lines of its transcript (null if none in the first 64 KB). */
export async function transcriptCwd(file: string): Promise<string | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes('"cwd"')) continue;
      try {
        const o = JSON.parse(line);
        if (typeof o?.cwd === "string" && o.cwd) return o.cwd;
      } catch {
        /* a cut-off last line */
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}
