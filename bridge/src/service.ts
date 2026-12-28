/**
 * `wristline service`: run the bridge as a macOS login item (a launchd agent), so the watch finds
 * the Mac without anyone typing `wristline start`. It replaces the hand-written plist that
 * docs/INSTALL.md used to describe.
 *
 * Everything that touches the system goes through [ServiceEnv], so tests can check the plist and
 * the launchctl calls without a Mac.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const SERVICE_LABEL = "dev.wristline.bridge";
/** The label the old hand-written plist in INSTALL.md used. `install` replaces it. */
export const LEGACY_LABEL = "local.claude-watch";

export interface ServiceEnv {
  home: string;
  uid: number;
  platform: NodeJS.Platform;
  /** PATH to give the agent: launchd starts with a bare PATH, but the bridge needs tmux and claude. */
  path: string;
  /** Absolute path of node and of the CLI script, as running now. */
  node: string;
  cli: string;
  launchctl(args: string[]): { code: number; out: string };
}

export function defaultServiceEnv(): ServiceEnv {
  return {
    home: os.homedir(),
    uid: process.getuid?.() ?? 0,
    platform: process.platform,
    path: process.env.PATH ?? "",
    node: process.execPath,
    cli: fs.realpathSync(process.argv[1]),
    launchctl(args) {
      const r = spawnSync("launchctl", args, { encoding: "utf8" });
      return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
    },
  };
}

export interface ServiceOptions {
  /** Wrap the bridge in `caffeinate -is` so the Mac doesn't idle-sleep while it runs. */
  keepAwake?: boolean;
  /** Extra arguments for `wristline start`, e.g. ["--no-sdk"]. */
  startArgs?: string[];
}

export function plistPath(env: Pick<ServiceEnv, "home">, label = SERVICE_LABEL): string {
  return path.join(env.home, "Library", "LaunchAgents", `${label}.plist`);
}

export function logPath(env: Pick<ServiceEnv, "home">): string {
  return path.join(env.home, "Library", "Logs", "wristline.log");
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Builds a PATH that has the usual tool folders even when the current shell's PATH is thin. */
export function agentPath(env: Pick<ServiceEnv, "path" | "home" | "node">): string {
  const wanted = [
    path.dirname(env.node),
    ...env.path.split(":"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(env.home, ".local", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const seen = new Set<string>();
  return wanted.filter((p) => p && path.isAbsolute(p) && !seen.has(p) && seen.add(p)).join(":");
}

export function buildPlist(env: Pick<ServiceEnv, "path" | "home" | "node" | "cli">, opts: ServiceOptions = {}): string {
  const program = [...(opts.keepAwake ? ["/usr/bin/caffeinate", "-is"] : []), env.node, env.cli, "start", ...(opts.startArgs ?? [])];
  const log = logPath(env);
  const args = program.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(agentPath(env))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

export type ServiceResult = { ok: boolean; lines: string[] };

function requireMac(env: ServiceEnv): ServiceResult | null {
  if (env.platform === "darwin") return null;
  return { ok: false, lines: ["`wristline service` sets up a macOS login item, so it only works on a Mac. Run `wristline start` instead."] };
}

/** Writes the plist and (re)loads it. Safe to run again: it replaces the old agent. */
export function installService(env: ServiceEnv, opts: ServiceOptions = {}): ServiceResult {
  const notMac = requireMac(env);
  if (notMac) return notMac;
  const lines: string[] = [];
  const domain = `gui/${env.uid}`;

  // Stop an agent from the old INSTALL.md steps, so two bridges don't fight over the ports.
  const legacy = plistPath(env, LEGACY_LABEL);
  if (fs.existsSync(legacy)) {
    env.launchctl(["bootout", `${domain}/${LEGACY_LABEL}`]);
    fs.renameSync(legacy, `${legacy}.disabled`);
    lines.push(`Stopped the old login item ${LEGACY_LABEL} (kept as ${path.basename(legacy)}.disabled).`);
  }

  const file = plistPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(logPath(env)), { recursive: true });
  env.launchctl(["bootout", `${domain}/${SERVICE_LABEL}`]); // ignore "not loaded"
  fs.writeFileSync(file, buildPlist(env, opts), { mode: 0o644 });
  const r = env.launchctl(["bootstrap", domain, file]);
  if (r.code !== 0) {
    return { ok: false, lines: [...lines, `launchctl could not load ${file}: ${r.out || `exit ${r.code}`}`] };
  }
  lines.push(
    "The bridge now starts by itself when you log in, and restarts if it stops.",
    `Log: ${logPath(env)}`,
    ...(opts.keepAwake ? ["It keeps the Mac from idle sleep while it runs (caffeinate)."] : []),
    "If the watch can't find this Mac on macOS 15 or later, allow `node` in System Settings > Privacy & Security > Local Network.",
  );
  return { ok: true, lines };
}

export function uninstallService(env: ServiceEnv): ServiceResult {
  const notMac = requireMac(env);
  if (notMac) return notMac;
  const file = plistPath(env);
  if (!fs.existsSync(file)) return { ok: true, lines: ["The bridge isn't set up as a login item. Nothing to remove."] };
  env.launchctl(["bootout", `gui/${env.uid}/${SERVICE_LABEL}`]);
  fs.rmSync(file);
  return { ok: true, lines: ["Removed the login item. Start the bridge by hand with `wristline start`."] };
}

export function serviceStatus(env: ServiceEnv): ServiceResult {
  const notMac = requireMac(env);
  if (notMac) return notMac;
  const file = plistPath(env);
  if (!fs.existsSync(file)) return { ok: false, lines: ["Not set up. Run `wristline service install` to start the bridge at login."] };
  const r = env.launchctl(["print", `gui/${env.uid}/${SERVICE_LABEL}`]);
  if (r.code !== 0) return { ok: false, lines: [`Set up (${file}) but not loaded. Run \`wristline service install\` again.`] };
  const state = /state = (\w+)/.exec(r.out)?.[1] ?? "unknown";
  const pid = /pid = (\d+)/.exec(r.out)?.[1];
  return { ok: state === "running", lines: [`Login item: ${state}${pid ? ` (pid ${pid})` : ""}`, `Log: ${logPath(env)}`] };
}

export function restartService(env: ServiceEnv): ServiceResult {
  const notMac = requireMac(env);
  if (notMac) return notMac;
  if (!fs.existsSync(plistPath(env))) return { ok: false, lines: ["Not set up. Run `wristline service install` first."] };
  const r = env.launchctl(["kickstart", "-k", `gui/${env.uid}/${SERVICE_LABEL}`]);
  return r.code === 0 ? { ok: true, lines: ["Restarted the bridge."] } : { ok: false, lines: [`launchctl kickstart failed: ${r.out || `exit ${r.code}`}`] };
}
