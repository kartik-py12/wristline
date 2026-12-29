/**
 * `claude-watch hook <Event>`: run by Claude Code for each hook event.
 * Must never slow down or break Claude Code: always exits 0, quickly when the bridge is down.
 */
import { hookPort, stateDir } from "./config.js";
import { request } from "./control.js";
import { PrivateSessions } from "./hub/private.js";

function readStdin(maxBytes = 16 * 1024 * 1024): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    const chunks: Buffer[] = [];
    let n = 0;
    process.stdin.on("data", (c: Buffer) => {
      n += c.length;
      if (n <= maxBytes) chunks.push(c);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

export async function runHook(event: string): Promise<void> {
  // The bridge's own helper runs (session insights) must not show up as sessions.
  if (process.env.CLAUDE_WATCH_INTERNAL === "1") return;
  const ts = Date.now();
  const raw = await readStdin();
  let payload: Record<string, unknown> = {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object") payload = v;
  } catch {
    /* send what we have */
  }
  // Private sessions (own CLAUDE_CONFIG_DIR, marked folders): send nothing, so Claude Code behaves
  // as if Wristline weren't installed. PROTOCOL.md 5a.
  try {
    if (new PrivateSessions(stateDir()).isPrivate({ cwd: payload.cwd, configDir: process.env.CLAUDE_CONFIG_DIR, transcriptPath: payload.transcript_path })) return;
  } catch {
    /* can't tell: carry on as before */
  }
  payload._event = event;
  payload._ts = ts;
  if (process.env.TMUX_PANE) payload._tmux_pane = process.env.TMUX_PANE;
  if (process.env.TMUX) payload._tmux_socket = process.env.TMUX.split(",")[0];
  if (process.env.CLAUDE_WATCH_SDK === "1") payload._sdk = true;
  // Which account folder this Claude Code runs under ("" = the main one). A path, never a secret.
  payload._config_dir = process.env.CLAUDE_CONFIG_DIR ?? "";

  const isPermission = event === "PermissionRequest";
  // Inside a headless SDK run started by the bridge, the SDK's canUseTool asks the watch instead.
  if (isPermission && process.env.CLAUDE_WATCH_SDK === "1") return;

  // The bridge answers a permission request at its own timeout (default 120 s); this is only a backstop,
  // kept under the 600 s hook timeout that install-hooks sets.
  const timeoutMs = isPermission ? 590_000 : 1500;
  try {
    const res = await request("POST", "/hook", payload, { timeoutMs, port: hookPort() });
    if (isPermission && (res?.decision === "allow" || res?.decision === "deny")) {
      const decision: Record<string, unknown> = { behavior: res.decision };
      if (res.decision === "deny") decision.message = typeof res.message === "string" && res.message ? res.message : "Denied from Wristline";
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }) + "\n");
    }
  } catch {
    // Bridge down, timed out or no watch: print nothing so Claude Code carries on normally.
  }
}
