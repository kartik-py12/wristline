import os from "node:os";
import path from "node:path";

/** Protocol constants (PROTOCOL.md). */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_WS_PORT = 47821;
export const DEFAULT_HOOK_PORT = 47822;
export const WS_PATH = "/v1";
export const MDNS_TYPE = "claudewatch"; // _claudewatch._tcp

export const PAIR_WINDOW_MS = 5 * 60_000;
export const MAX_WRONG_CODES = 3;
export const KEEPALIVE_SILENCE_MS = 60_000;
export const DEFAULT_PERMISSION_TIMEOUT_S = 120;

export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Where the bridge keeps its own state (bridgeId, paired devices, control token). */
export function stateDir(): string {
  return process.env.CLAUDE_WATCH_HOME || path.join(os.homedir(), ".claude-watch");
}

/** Claude Code's config dir (honours CLAUDE_CONFIG_DIR like Claude Code does). */
export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export function wsPort(): number {
  return envInt("CLAUDE_WATCH_PORT", DEFAULT_WS_PORT);
}

export function hookPort(): number {
  return envInt("CLAUDE_WATCH_HOOK_PORT", DEFAULT_HOOK_PORT);
}

export function permissionTimeoutS(): number {
  return envInt("CLAUDE_WATCH_PERMISSION_TIMEOUT", DEFAULT_PERMISSION_TIMEOUT_S);
}
