/**
 * Worker apps the owner added to this hub: ~/.claude-watch/apps.json (mode 0600).
 *
 *   {"apps":[{"id":"echo","command":"/usr/local/bin/node","args":["/path/to/worker.mjs"],"relay":false,"enabled":true}]}
 *
 * Only the owner edits it (`wristline apps add|remove|relay`). The hub starts each enabled entry as
 * a supervised worker process (docs/HUB-WORKER-API.md).
 */
import fs from "node:fs";
import path from "node:path";
import { writeSecretFile } from "../state.js";
import { WRISTLINE_APP_ID } from "./apps.js";

export interface WorkerConfig {
  /** Must match the id the worker registers with. */
  id: string;
  /** Executable to run (absolute path, or a name found on PATH). */
  command: string;
  args: string[];
  /** Working directory (default: the directory of the first argument, or the state dir). */
  cwd?: string;
  /** Extra environment variables for the worker. The hub passes a minimal environment otherwise. */
  env?: Record<string, string>;
  /** Owner opted this app into the relay (apps are LAN-only by default). */
  relay: boolean;
  enabled: boolean;
}

export function appsConfigPath(dir: string): string {
  return path.join(dir, "apps.json");
}

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;

/** Returns null if [c] is a valid entry, otherwise a reason. */
export function validateWorkerConfig(c: unknown): string | null {
  if (!c || typeof c !== "object") return "entry must be an object";
  const w = c as Partial<WorkerConfig>;
  if (typeof w.id !== "string" || !ID_RE.test(w.id)) return "id must be 2-32 chars: a-z, 0-9, -";
  if (w.id === WRISTLINE_APP_ID) return "wristline is built in";
  if (typeof w.command !== "string" || !w.command || w.command.length > 1024 || /[\u0000\n]/.test(w.command)) return "command must be a path";
  if (!Array.isArray(w.args) || w.args.length > 32 || w.args.some((a) => typeof a !== "string" || a.length > 4096)) return "args must be up to 32 strings";
  if (w.cwd !== undefined && (typeof w.cwd !== "string" || !path.isAbsolute(w.cwd))) return "cwd must be an absolute path";
  if (w.env !== undefined && (typeof w.env !== "object" || Array.isArray(w.env) || Object.entries(w.env).some(([k, v]) => !/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== "string")))
    return "env must map NAMES to strings";
  if (typeof w.relay !== "boolean" || typeof w.enabled !== "boolean") return "relay and enabled must be true or false";
  return null;
}

/** Reads apps.json. Broken entries are skipped (and reported), a missing file is an empty list. */
export function loadAppsConfig(dir: string): { apps: WorkerConfig[]; errors: string[] } {
  const file = appsConfigPath(dir);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { apps: [], errors: [] };
    return { apps: [], errors: [`Cannot read ${file}: ${(e as Error).message}`] };
  }
  const list = raw && typeof raw === "object" && Array.isArray((raw as { apps?: unknown }).apps) ? (raw as { apps: unknown[] }).apps : [];
  const apps: WorkerConfig[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const e of list) {
    const bad = validateWorkerConfig(e);
    const id = (e as { id?: unknown })?.id;
    if (bad) errors.push(`apps.json: ${typeof id === "string" ? id.slice(0, 32) : "entry"}: ${bad}`);
    else if (seen.has((e as WorkerConfig).id)) errors.push(`apps.json: ${(e as WorkerConfig).id} is listed twice`);
    else {
      seen.add((e as WorkerConfig).id);
      apps.push(e as WorkerConfig);
    }
  }
  return { apps, errors };
}

export function saveAppsConfig(dir: string, apps: WorkerConfig[]): void {
  writeSecretFile(appsConfigPath(dir), JSON.stringify({ apps }, null, 2) + "\n");
}

/** `wristline apps add <id> <file> [args...]`: a .js/.mjs/.cjs file runs with this Node; anything else runs as is. */
export function workerConfigFor(id: string, file: string, extraArgs: string[], nodePath = process.execPath): WorkerConfig {
  const abs = path.resolve(file);
  const isJs = /\.(m|c)?js$/.test(abs);
  return {
    id,
    command: isJs ? nodePath : abs,
    args: isJs ? [abs, ...extraArgs] : extraArgs,
    cwd: path.dirname(abs),
    relay: false,
    enabled: true,
  };
}
