/**
 * DNS-SD advertisement of _claudewatch._tcp with TXT v=1, id=<bridgeId>, name=<Mac name>.
 * macOS: uses the built-in `dns-sd -R` (mDNSResponder owns port 5353 there).
 * Elsewhere: the optional bonjour-service package.
 */
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { run } from "./exec.js";
import { log } from "./log.js";

export async function macDisplayName(): Promise<string> {
  if (process.env.CLAUDE_WATCH_NAME) return process.env.CLAUDE_WATCH_NAME;
  if (process.platform === "darwin") {
    const r = await run("scutil", ["--get", "ComputerName"]);
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return os.hostname().replace(/\.local$/, "");
}

export interface Advertisement {
  stop(): void;
}

/**
 * The TXT record. It never names the apps on this hub (that would tell the whole Wi-Fi what runs
 * on the Mac); clients learn about apps only inside the encrypted channel (PROTOCOL.md 4c).
 */
export function txtRecord(bridgeId: string, name: string): { v: string; id: string; name: string } {
  return { v: "1", id: bridgeId, name };
}

export async function advertise(port: number, bridgeId: string, name: string): Promise<Advertisement> {
  const txt = txtRecord(bridgeId, name);
  const instance = `Wristline ${name}`.slice(0, 63);
  if (process.platform === "darwin") {
    let child: ChildProcess | null = spawn(
      "dns-sd",
      ["-R", instance, "_claudewatch._tcp", "local", String(port), `v=${txt.v}`, `id=${txt.id}`, `name=${txt.name}`],
      { stdio: "ignore" },
    );
    child.on("error", (e) => log.warn("mDNS (dns-sd) failed:", e.message, "— the watch can still connect by typing host:port"));
    child.on("exit", (code) => {
      if (child) log.warn(`dns-sd exited (${code}); mDNS advertisement stopped`);
      child = null;
    });
    log.info(`mDNS: advertising _claudewatch._tcp "${instance}" on port ${port}`);
    return {
      stop() {
        const c = child;
        child = null;
        c?.kill();
      },
    };
  }
  try {
    const mod: any = await import("bonjour-service");
    const Bonjour = mod.Bonjour ?? mod.default?.Bonjour ?? mod.default;
    const bonjour = new Bonjour(undefined, (err: Error) => log.warn("mDNS error:", err.message));
    const svc = bonjour.publish({ name: instance, type: "claudewatch", protocol: "tcp", port, txt });
    svc.on?.("error", (e: Error) => log.warn("mDNS publish error:", e.message));
    log.info(`mDNS: advertising _claudewatch._tcp "${instance}" on port ${port}`);
    return {
      stop() {
        try {
          bonjour.unpublishAll(() => bonjour.destroy());
        } catch {
          /* ignore */
        }
      },
    };
  } catch (e) {
    log.warn("mDNS not available (", (e as Error).message, ") — the watch can still connect by typing host:port");
    return { stop() {} };
  }
}
