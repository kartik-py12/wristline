/**
 * Persistent bridge state in ~/.claude-watch/state.json (mode 0600, dir 0700).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./config.js";
import { WRISTLINE_APP_ID, WRISTLINE_DEFAULT_SCOPES } from "./hub/apps.js";

export interface PairedDevice {
  deviceId: string;
  deviceName: string;
  deviceSecret: string; // base64, 32 bytes. Never log.
  pairedAt: number;
  lastSeenAt: number | null;
  /** The one app this device belongs to (hub/apps.ts). Watches paired before apps existed are "wristline". */
  app: string;
  /** What the device may do inside its app. Checked on every message both ways. */
  scopes: string[];
}

/**
 * Brings a stored device record up to date. Records from before the hub had apps become Wristline
 * watches with every Wristline scope, so old watches keep working unchanged. Returns null for a
 * record too broken to keep.
 */
export function normalizeDevice(raw: unknown): { device: PairedDevice; migrated: boolean } | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.deviceId !== "string" || typeof d.deviceSecret !== "string") return null;
  let migrated = false;
  let app = d.app;
  let scopes = d.scopes;
  if (typeof app !== "string" || !app) {
    app = WRISTLINE_APP_ID;
    migrated = true;
  }
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== "string")) {
    scopes = app === WRISTLINE_APP_ID ? [...WRISTLINE_DEFAULT_SCOPES] : [];
    migrated = true;
  }
  return {
    device: {
      ...(d as object),
      deviceId: d.deviceId,
      deviceName: typeof d.deviceName === "string" ? d.deviceName : "device",
      deviceSecret: d.deviceSecret,
      pairedAt: typeof d.pairedAt === "number" ? d.pairedAt : 0,
      lastSeenAt: typeof d.lastSeenAt === "number" ? d.lastSeenAt : null,
      app: app as string,
      scopes: [...new Set(scopes as string[])],
    },
    migrated,
  };
}

export interface BridgeState {
  bridgeId: string; // 8 hex
  devices: PairedDevice[];
  /** Optional relay for watches away from this Mac's network (docs/RELAY.md). */
  relayUrl?: string | null;
}

export function statePath(dir = stateDir()): string {
  return path.join(dir, "state.json");
}

export function tokenPath(dir = stateDir()): string {
  return path.join(dir, "control.token");
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

/** Atomic write with 0600. */
export function writeSecretFile(file: string, data: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function loadState(dir = stateDir()): BridgeState {
  const file = statePath(dir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BridgeState>;
    if (typeof raw.bridgeId === "string" && /^[0-9a-f]{8}$/.test(raw.bridgeId)) {
      let migrated = false;
      const devices: PairedDevice[] = [];
      for (const r of Array.isArray(raw.devices) ? raw.devices : []) {
        const n = normalizeDevice(r);
        if (!n) {
          migrated = true;
          continue;
        }
        migrated ||= n.migrated;
        devices.push(n.device);
      }
      const st: BridgeState = {
        ...(raw as object),
        bridgeId: raw.bridgeId,
        devices,
        relayUrl: typeof raw.relayUrl === "string" ? raw.relayUrl : null,
      };
      if (migrated) saveState(st, dir);
      // Re-assert permissions in case something loosened them.
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
      return st;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Cannot read ${file}: ${(e as Error).message}. Fix or delete it (you will need to re-pair).`);
    }
  }
  const st: BridgeState = { bridgeId: crypto.randomBytes(4).toString("hex"), devices: [] };
  saveState(st, dir);
  return st;
}

export function saveState(st: BridgeState, dir = stateDir()): void {
  writeSecretFile(statePath(dir), JSON.stringify(st, null, 2) + "\n");
}

/** Random token the CLI and hook client present to the localhost port. Rotated on every bridge start. */
export function createControlToken(dir = stateDir()): string {
  const tok = crypto.randomBytes(24).toString("hex");
  writeSecretFile(tokenPath(dir), tok + "\n");
  return tok;
}

export function readControlToken(dir = stateDir()): string | null {
  try {
    return fs.readFileSync(tokenPath(dir), "utf8").trim() || null;
  } catch {
    return null;
  }
}
