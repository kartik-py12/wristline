/**
 * Supervises one worker app process (docs/HUB-WORKER-API.md): spawn, `hub.register` within 10 s,
 * health checks, restart with backoff, and a clean shutdown. JSON-RPC 2.0 over the worker's
 * stdin/stdout, one JSON object per line; stderr lines go to the hub log.
 *
 * Not a security boundary: the worker runs as the same macOS user. It is crash isolation, its own
 * release cadence, and a narrow interface the hub checks (scopes, routes, sizes) on every call.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../log.js";
import { validateAppDefinition, type AppDefinition } from "./apps.js";
import type { WorkerConfig } from "./appsConfig.js";
import { RPC, RpcCallError, RpcPeer } from "./rpc.js";

export type WorkerState = "stopped" | "starting" | "running" | "backoff" | "error";

/** What the hub gives a worker. Every call is already tied to this worker's own app id. */
export interface WorkerHost {
  hub(): { version: number; features: string[] };
  /** The worker registered: add or replace its app definition. Returns a reason to refuse, or null. */
  registerApp(def: AppDefinition): string | null;
  /** The worker's process is gone (or restarting): devices get app_unavailable meanwhile. */
  workerDown(appId: string): void;
  /** The worker is registered: tell it about devices already connected. */
  workerUp(appId: string): void;
  relayOptedIn(appId: string): boolean;
  devices(appId: string): Record<string, unknown>[];
  send(appId: string, params: Record<string, unknown>): { delivered: number };
  close(appId: string, params: Record<string, unknown>): { closed: number };
}

export interface WorkerTimings {
  registerTimeoutMs: number;
  healthEveryMs: number;
  healthTimeoutMs: number;
  healthMisses: number;
  backoffMinMs: number;
  backoffMaxMs: number;
  crashWindowMs: number;
  maxCrashes: number;
  shutdownGraceMs: number;
}

export const DEFAULT_WORKER_TIMINGS: WorkerTimings = {
  registerTimeoutMs: 10_000,
  healthEveryMs: 15_000,
  healthTimeoutMs: 5_000,
  healthMisses: 3,
  backoffMinMs: 1_000,
  backoffMaxMs: 60_000,
  crashWindowMs: 10 * 60_000,
  maxCrashes: 5,
  shutdownGraceMs: 5_000,
};

/** Environment a worker gets: only what it needs, never the hub's own secrets or Claude settings. */
export function workerEnv(cfg: WorkerConfig, base: NodeJS.ProcessEnv = process.env, dataDir?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TZ"]) if (base[k]) env[k] = base[k]!;
  Object.assign(env, cfg.env ?? {});
  env.WRISTLINE_APP_ID = cfg.id;
  env.WRISTLINE_WORKER = "1";
  // The app's own data folder. Claude Code sessions with their config or working dir in here are
  // private: never shown on the watch, and Wristline's hooks ignore them (PROTOCOL.md 5a).
  if (dataDir) env.WRISTLINE_APP_DATA = dataDir;
  // Any claude a worker runs is internal: Wristline must never show it as a session (PROTOCOL.md 5).
  env.CLAUDE_WATCH_INTERNAL = "1";
  return env;
}

export class WorkerSupervisor {
  state: WorkerState = "stopped";
  pid: number | null = null;
  lastError: string | null = null;
  startedAt: number | null = null;
  registeredAt: number | null = null;
  restarts = 0;
  private child: ChildProcess | null = null;
  private peer: RpcPeer | null = null;
  private registered = false;
  private stopping = false;
  private crashes: number[] = [];
  private retry: NodeJS.Timeout | null = null;
  private registerTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private misses = 0;
  private exited: Promise<void> = Promise.resolve();

  constructor(
    public cfg: WorkerConfig,
    private host: WorkerHost,
    private t: WorkerTimings = DEFAULT_WORKER_TIMINGS,
    /** Parent of the per-app data folders (~/.claude-watch/apps); each worker gets <root>/<id>. */
    private appsRoot?: string,
  ) {}

  get id(): string {
    return this.cfg.id;
  }

  get running(): boolean {
    return this.state === "running" && this.registered;
  }

  start(): void {
    if (this.child || this.state === "running" || this.state === "starting") return;
    this.stopping = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.spawnNow();
  }

  /** Owner asked for a restart (`wristline apps restart`): also clears the error state. */
  async restart(): Promise<void> {
    await this.stop();
    this.crashes = [];
    this.lastError = null;
    this.start();
  }

  /** Asks the worker to shut down, then SIGTERM, then SIGKILL. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const child = this.child;
    if (!child) {
      this.state = "stopped";
      return;
    }
    if (this.registered && this.peer) await this.peer.request("app.shutdown", {}, this.t.shutdownGraceMs).catch(() => undefined);
    const gone = this.exited;
    const wait = (ms: number) => Promise.race([gone.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref?.())]);
    if (!(await wait(this.t.shutdownGraceMs))) {
      child.kill("SIGTERM");
      if (!(await wait(2_000))) {
        child.kill("SIGKILL");
        await wait(2_000);
      }
    }
    this.state = "stopped";
  }

  /** Sends a notification to the worker if it is registered. */
  notify(method: string, params: Record<string, unknown>): boolean {
    if (!this.running || !this.peer) return false;
    this.peer.notify(method, params);
    return true;
  }

  status(): Record<string, unknown> {
    return {
      id: this.id,
      state: this.state,
      pid: this.pid,
      restarts: this.restarts,
      lastError: this.lastError,
      startedAt: this.startedAt,
      registeredAt: this.registeredAt,
      relay: this.cfg.relay,
      enabled: this.cfg.enabled,
    };
  }

  private spawnNow(): void {
    this.state = "starting";
    this.registered = false;
    this.misses = 0;
    this.startedAt = Date.now();
    let child: ChildProcess;
    let dataDir: string | undefined;
    if (this.appsRoot) {
      dataDir = path.join(this.appsRoot, this.id);
      try {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dataDir, 0o700);
      } catch (e) {
        log.warn(`Worker ${this.id}: can't create ${dataDir}: ${(e as Error).message}`);
      }
    }
    try {
      child = spawn(this.cfg.command, this.cfg.args, {
        cwd: this.cfg.cwd ?? (this.cfg.args[0] && path.isAbsolute(this.cfg.args[0]) ? path.dirname(this.cfg.args[0]) : os.homedir()),
        env: workerEnv(this.cfg, process.env, dataDir),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      this.onExit(`could not start: ${(e as Error).message}`);
      return;
    }
    this.child = child;
    this.pid = child.pid ?? null;
    let resolveExit!: () => void;
    this.exited = new Promise<void>((r) => (resolveExit = r));
    let errored: string | null = null;
    child.on("error", (e) => {
      errored = `could not start: ${e.message}`;
    });
    child.on("exit", (code, signal) => {
      resolveExit();
      this.onExit(errored ?? (signal ? `exited on ${signal}` : `exited with code ${code}`));
    });
    let errBuf = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (d: string) => {
      errBuf += d;
      let nl: number;
      while ((nl = errBuf.indexOf("\n")) >= 0) {
        const line = errBuf.slice(0, nl).trimEnd();
        errBuf = errBuf.slice(nl + 1);
        if (line) log.info(`[${this.id}] ${line.slice(0, 500)}`);
      }
      if (errBuf.length > 4096) errBuf = errBuf.slice(-4096);
    });
    this.peer = new RpcPeer(
      child.stdout!,
      child.stdin!,
      (method, params, isRequest) => this.onCall(method, params, isRequest),
      (why) => log.warn(`[${this.id}] protocol error: ${why}`),
    );
    this.registerTimer = setTimeout(() => {
      if (!this.registered) {
        this.lastError = "did not register within 10 s";
        log.warn(`Worker ${this.id} did not call hub.register in time; stopping it`);
        child.kill("SIGKILL");
      }
    }, this.t.registerTimeoutMs);
    this.registerTimer.unref?.();
    log.info(`Worker ${this.id} started (pid ${this.pid})`);
  }

  private onCall(method: string, params: any, isRequest: boolean): unknown {
    if (method === "hub.register") return this.onRegister(params);
    if (!this.registered) throw new RpcCallError(RPC.NOT_REGISTERED, "Call hub.register first");
    const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
    switch (method) {
      case "hub.send":
        return this.host.send(this.id, p);
      case "hub.close":
        return this.host.close(this.id, p);
      case "hub.devices":
        return { devices: this.host.devices(this.id) };
      case "hub.log": {
        const level = p.level === "warn" || p.level === "error" ? p.level : "info";
        log[level](`[${this.id}] ${String(p.message ?? "").slice(0, 500)}`);
        return isRequest ? { ok: true } : undefined;
      }
      default:
        throw new RpcCallError(RPC.METHOD_NOT_FOUND, `Unknown method ${String(method).slice(0, 40)}`);
    }
  }

  private onRegister(params: any): unknown {
    if (this.registered) throw new RpcCallError(RPC.INVALID_REQUEST, "Already registered");
    const def = this.toDefinition(params);
    const bad = typeof def === "string" ? def : this.host.registerApp(def);
    if (bad) {
      this.lastError = `register refused: ${bad}`;
      log.warn(`Worker ${this.id}: ${this.lastError}`);
      setTimeout(() => this.child?.kill("SIGKILL"), 100).unref?.();
      throw new RpcCallError(RPC.INVALID_PARAMS, bad);
    }
    this.registered = true;
    this.registeredAt = Date.now();
    this.state = "running";
    this.lastError = null;
    if (this.registerTimer) clearTimeout(this.registerTimer);
    this.registerTimer = null;
    this.healthTimer = setInterval(() => void this.checkHealth(), this.t.healthEveryMs);
    this.healthTimer.unref?.();
    log.info(`Worker ${this.id} registered (protocol ${(def as AppDefinition).proto.join("-")})`);
    // Tell it about connected devices once it has had the answer.
    setImmediate(() => this.host.workerUp(this.id));
    return { hub: this.host.hub(), app: this.id, relay: this.host.relayOptedIn(this.id), devices: this.host.devices(this.id) };
  }

  /** Builds the app definition from hub.register params. Worker apps are LAN-only unless the owner opts in. */
  private toDefinition(p: any): AppDefinition | string {
    if (!p || typeof p !== "object") return "params must be an object";
    if (p.app !== this.id) return `this worker was added as "${this.id}" but registered as "${String(p.app).slice(0, 32)}"`;
    const wantsRelay = Array.isArray(p.routes?.default) && p.routes.default.includes("relay");
    const optIn = Array.isArray(p.routes?.optIn) ? p.routes.optIn : [];
    const def: AppDefinition = {
      id: p.app,
      proto: p.proto,
      inbound: p.inbound,
      outbound: p.outbound,
      scopes: p.scopes,
      defaultScopes: p.defaultScopes,
      routes: { default: ["lan"], optIn: wantsRelay || optIn.includes("relay") ? ["relay"] : [] },
      services: p.services,
      features: p.features,
    };
    return validateAppDefinition(def) ?? def;
  }

  private async checkHealth(): Promise<void> {
    if (!this.running || !this.peer) return;
    try {
      const r = await this.peer.request<{ ok?: boolean }>("app.health", {}, this.t.healthTimeoutMs);
      if (r && r.ok === false) throw new Error("worker reports not ok");
      this.misses = 0;
    } catch (e) {
      this.misses += 1;
      log.warn(`Worker ${this.id} health check failed (${this.misses}/${this.t.healthMisses}): ${(e as Error).message}`);
      if (this.misses >= this.t.healthMisses) {
        this.lastError = "stopped answering health checks";
        this.child?.kill("SIGKILL");
      }
    }
  }

  private onExit(why: string): void {
    const wasRegistered = this.registered;
    this.child = null;
    this.pid = null;
    this.registered = false;
    this.peer?.close();
    this.peer = null;
    if (this.registerTimer) clearTimeout(this.registerTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.registerTimer = this.healthTimer = null;
    if (wasRegistered) this.host.workerDown(this.id);
    if (this.stopping) {
      this.state = "stopped";
      log.info(`Worker ${this.id} stopped`);
      return;
    }
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < this.t.crashWindowMs);
    this.crashes.push(now);
    this.lastError = this.lastError && !this.lastError.startsWith("exited") ? `${this.lastError}; ${why}` : why;
    if (this.crashes.length >= this.t.maxCrashes) {
      this.state = "error";
      log.error(`Worker ${this.id} crashed ${this.crashes.length} times in 10 minutes; not restarting. Fix it, then: wristline apps restart ${this.id}`);
      return;
    }
    const delay = Math.min(this.t.backoffMaxMs, this.t.backoffMinMs * 2 ** (this.crashes.length - 1));
    this.state = "backoff";
    log.warn(`Worker ${this.id} ${why}; restarting in ${Math.round(delay / 1000)} s`);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.restarts += 1;
      this.spawnNow();
    }, delay);
    this.retry.unref?.();
  }
}
