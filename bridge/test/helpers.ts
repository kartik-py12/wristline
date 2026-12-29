import { InsightService } from "../src/insight.js";
import { TerminalApp } from "../src/terminal.js";
import { BackgroundAgents } from "../src/agents.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bridge, type BridgeOptions } from "../src/bridge.js";
import { request } from "../src/control.js";
import { readControlToken, statePath } from "../src/state.js";
import type { AppDefinition } from "../src/hub/apps.js";
import type { WatchCreds } from "./fake-watch.js";
import { setQuiet } from "../src/log.js";

setQuiet(process.env.CLAUDE_WATCH_TEST_VERBOSE !== "1");

// Tests must never find (and use) a real Deepgram key in this Mac's Keychain.
process.env.CLAUDE_WATCH_KEYCHAIN_ITEM = "claude-watch-deepgram-test-none";
process.env.CLAUDE_WATCH_TERMINAL = "0";
process.env.CLAUDE_WATCH_AGENTS = "0";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIXTURES = path.join(ROOT, "test", "fixtures");
export const CLI = path.join(ROOT, "dist", "src", "cli.js");
export const SESSION_ID = "0b6f0d2e-5a7c-4c1e-9d55-2f3a8c1e7b90";

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cw-${prefix}-`));
}

/** A fake ~/.claude with the fixture transcript under projects/. Returns {claudeDir, transcript}. */
export function makeClaudeDir(withTranscript = true): { claudeDir: string; transcript: string } {
  const claudeDir = tmpDir("claude");
  const proj = path.join(claudeDir, "projects", "-Users-k-code-demo-api");
  fs.mkdirSync(proj, { recursive: true });
  const transcript = path.join(proj, `${SESSION_ID}.jsonl`);
  if (withTranscript) fs.copyFileSync(path.join(FIXTURES, "transcript.jsonl"), transcript);
  return { claudeDir, transcript };
}

export function hookFixture(event: string, transcript: string, extra: Record<string, unknown> = {}): Record<string, any> {
  const raw = fs.readFileSync(path.join(FIXTURES, `hook-${event}.json`), "utf8").replace("__TRANSCRIPT__", transcript);
  return { ...JSON.parse(raw), ...extra };
}

export interface TestBridge {
  bridge: Bridge;
  stateDir: string;
  claudeDir: string;
  transcript: string;
  url: string;
  ctl: (method: "GET" | "POST", p: string, body?: unknown, timeoutMs?: number) => Promise<any>;
}

export async function startBridge(opts: Partial<BridgeOptions> & { withTranscript?: boolean } = {}): Promise<TestBridge> {
  const stateDir = opts.stateDir ?? tmpDir("state");
  const { claudeDir, transcript } = makeClaudeDir(opts.withTranscript ?? false);
  const bridge = new Bridge({
    wsHost: "127.0.0.1",
    wsPort: 0,
    hookPort: 0,
    stateDir,
    claudeDir,
    name: "Test Mac",
    mdns: false,
    sdk: false,
    coalesceMs: 20,
    tailIntervalMs: 50,
    // Never spawn a real `claude` from tests.
    insights: new InsightService(async () => '{"summary":"Did things.","replies":["Run the tests"]}', false),
    // Never script the real Terminal.app from tests (the test's own tty may be a real tab).
    terminal: new TerminalApp(async () => ({ code: 1, stdout: "", stderr: "disabled in tests" }), false),
    // Never list or attach to the real Claude Code background sessions from tests.
    agents: new BackgroundAgents(async () => ({ code: 1, stdout: "", stderr: "disabled in tests" }), "claude", "tmux", false),
    ...opts,
  });
  await bridge.start();
  const token = readControlToken(stateDir);
  return {
    bridge,
    stateDir,
    claudeDir,
    transcript,
    url: `ws://127.0.0.1:${bridge.wsPort}/v1`,
    ctl: (method, p, body, timeoutMs) => request(method, p, body, { port: bridge.hookPort, token, timeoutMs }),
  };
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000, label = "condition"): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ hub: devices of several apps

export const BRIDGE_ID = "abcd1234";

export const EXAMPLE_APP: AppDefinition = {
  id: "example",
  proto: [1, 1],
  inbound: ["example.*"],
  outbound: ["example.*"],
  scopes: { "example.read": ["example.ping", "example.pong"], "example.write": ["example.write*"] },
  defaultScopes: ["example.read"],
  routes: { default: ["lan"], optIn: ["relay"] },
};

export function seedState(dir: string, devices: Array<Record<string, unknown>>): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath(dir), JSON.stringify({ bridgeId: BRIDGE_ID, devices }), { mode: 0o600 });
}

export function newDevice(extra: Record<string, unknown> = {}): { record: Record<string, unknown>; creds: WatchCreds } {
  const deviceId = crypto.randomUUID();
  const deviceSecret = crypto.randomBytes(32).toString("base64");
  return {
    record: { deviceId, deviceName: "dev", deviceSecret, pairedAt: Date.now(), lastSeenAt: null, ...extra },
    creds: { deviceId, deviceSecret, bridgeId: BRIDGE_ID, name: "Test Mac" },
  };
}

