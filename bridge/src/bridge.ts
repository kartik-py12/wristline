/**
 * The bridge: WebSocket server for watches, localhost HTTP for hooks and the CLI,
 * session tracking, prompt delivery, permissions and the Deepgram proxy.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { checkRelayUrl, RelayLink } from "./relay.js";
import {
  claudeDir as defaultClaudeDir,
  hookPort as defaultHookPort,
  PAIR_WINDOW_MS,
  MAX_WRONG_CODES,
  permissionTimeoutS,
  stateDir as defaultStateDir,
  WS_PATH,
  wsPort as defaultWsPort,
} from "./config.js";
import { WatchConnection, type ConnectionHost, type PairResult } from "./connection.js";
import { getDeepgramKey, MAX_TTS_CHARS, NO_KEY_ERROR, SttStream, TTS_SAMPLE_RATE, TtsStream, voiceFor } from "./deepgram.js";
import { findRecentTranscripts } from "./discovery.js";
import { gitBranch } from "./git.js";
import { run } from "./exec.js";
import { liveSessionInfo, liveSessions } from "./liveness.js";
import { log } from "./log.js";
import { advertise, macDisplayName, type Advertisement } from "./mdns.js";
import { PermissionManager, type PermissionOutcome } from "./permissions.js";
import { RateLimiter } from "./ratelimit.js";
import { loadSdkRunner, type SdkLoader, type SdkRunner } from "./sdk.js";
import { SessionStore, type Session, type SessionRecord, type WatchEvent } from "./sessions.js";
import { createControlToken, loadState, saveState, type BridgeState, type PairedDevice } from "./state.js";
import { clip, describeTool, plainText, shortModel } from "./text.js";
import { BackgroundAgents } from "./agents.js";
import { AccountStore, defaultClaudeHome } from "./accounts.js";
import { AccountsHub } from "./accountsHub.js";
import { TerminalApp } from "./terminal.js";
import { Tmux, validSocket, type PaneRef } from "./tmux.js";
import { InsightService, type Insight } from "./insight.js";
import { AppRegistry, WRISTLINE_APP_ID, type AppDefinition } from "./hub/apps.js";
import { checkRevokeToken, isStale } from "./hub/revoke.js";
import { implicitWristline, negotiate } from "./hub/negotiate.js";
import { lanAddresses, newQrSecret, pairingUri } from "./hub/qr.js";
import { CORE_INBOUND, CORE_OUTBOUND } from "./hub/apps.js";
import { loadAppsConfig, type WorkerConfig } from "./hub/appsConfig.js";
import { HUB_FEATURES, HUB_VERSION } from "./hub/negotiate.js";
import { RPC, RpcCallError } from "./hub/rpc.js";
import { DEFAULT_WORKER_TIMINGS, WorkerSupervisor, type WorkerTimings } from "./hub/worker.js";
import { appsDataRoot, loadPrivate, PrivateSessions, transcriptCwd } from "./hub/private.js";
import { loadHistory, TranscriptTailer } from "./transcript.js";

export interface BridgeOptions {
  wsHost?: string;
  wsPort?: number;
  hookPort?: number;
  stateDir?: string;
  claudeDir?: string;
  name?: string;
  permissionTimeoutS?: number;
  mdns?: boolean;
  sdk?: boolean;
  sdkLoader?: SdkLoader;
  discover?: boolean;
  tmux?: Tmux;
  coalesceMs?: number;
  tailIntervalMs?: number;
  insights?: InsightService;
  terminal?: TerminalApp;
  agents?: BackgroundAgents;
  accounts?: AccountStore;
  /** Extra in-process apps (besides the built-in Wristline app). Used by tests and embedders. */
  apps?: InProcessApp[];
  /** Start worker apps from apps.json (default true). */
  workers?: boolean;
  /** Supervisor timings (tests shorten them). */
  workerTimings?: Partial<WorkerTimings>;
}

/** An app whose messages are handled inside the hub process. */
export interface InProcessApp {
  definition: AppDefinition;
  /** A device of this app sent a message its scopes allow. Reply with conn.send (scope-checked too). */
  onMessage(conn: WatchConnection, msg: Record<string, any>): void;
}

interface PairWindow {
  expiresAt: number;
  wrong: number;
  pending: WatchConnection | null;
  timer: NodeJS.Timeout;
  /** The app and scopes the device paired in this window gets (`wristline pair --app <id>`). */
  app: string;
  scopes: string[];
  /** QR pairing: the 128-bit one-time secret shown in the QR code (PROTOCOL.md 2b). Never logged. */
  qrSecret: string | null;
  /**
   * Whether a code typed on the Mac may finish pairing. Always true without a QR code; in a QR window
   * only if the owner asked for both (`--code-too`), so phones don't fall back to the guessable code.
   */
  typedCode: boolean;
  /** Set when the window closed because a device paired (for `pair` polling the state). */
  paired?: { deviceId: string; deviceName: string; app: string };
}

const MAX_PREAUTH = 8;
const MAX_PREAUTH_PER_IP = 3;
const MAX_PROMPT = 4000;
const DISCOVER_MAX_AGE_MS = 72 * 3600_000; // the watch pages through older ones with "Load more"
const HISTORY_PAGE = 40;

type Json = Record<string, any>;

export class Bridge implements ConnectionHost {
  readonly store: SessionStore;
  readonly permissions = new PermissionManager();
  readonly tmux: Tmux;
  private tailer: TranscriptTailer;
  private state!: BridgeState;
  private token = "";
  private sdk!: SdkRunner;
  private conns = new Set<WatchConnection>();
  private stt = new Map<WatchConnection, Map<string, SttStream>>();
  private tts = new Map<WatchConnection, Map<string, TtsStream>>();
  private pair: PairWindow | null = null;
  private limiter = new RateLimiter();
  private http: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private ad: Advertisement | null = null;
  private relay: RelayLink | null = null;
  private timers: NodeJS.Timeout[] = [];
  private startedAt = Date.now();
  private lastStopTs = new Map<string, number>();
  readonly insights: InsightService;
  readonly terminal: TerminalApp;
  private probedTty = new Map<string, { ok: boolean; at: number }>();
  readonly agents: BackgroundAgents;
  readonly accounts: AccountsHub;
  readonly apps: AppRegistry;
  private appHandlers = new Map<string, InProcessApp>();
  /** Worker apps (separate processes) by app id. */
  readonly workers = new Map<string, WorkerSupervisor>();
  /** Sessions that must never show on the watch (private config dirs, marked folders). */
  private privateSessions!: PrivateSessions;
  /** Discovered transcripts already judged private, so discovery doesn't re-read them every minute. */
  private privateSkipped = new Set<string>();
  private history = new Map<string, { size: number; events: WatchEvent[] }>();
  private insightTimers = new Map<string, NodeJS.Timeout>();
  private removedAt = new Map<string, number>();
  name = "Mac";
  wsPort = 0;
  hookPort = 0;

  constructor(private opts: BridgeOptions = {}) {
    this.store = new SessionStore(opts.coalesceMs ?? 150);
    this.tailer = new TranscriptTailer(this.store, opts.tailIntervalMs ?? 500);
    this.tmux = opts.tmux ?? new Tmux();
    this.insights = opts.insights ?? new InsightService();
    this.terminal = opts.terminal ?? new TerminalApp();
    this.agents = opts.agents ?? new BackgroundAgents();
    this.apps = new AppRegistry();
    for (const a of opts.apps ?? []) {
      this.apps.register(a.definition);
      this.appHandlers.set(a.definition.id, a);
    }
    this.accounts = new AccountsHub({
      store: this.store,
      accounts: opts.accounts ?? new AccountStore(opts.stateDir ?? defaultStateDir(), opts.claudeDir ?? defaultClaudeHome()),
      broadcast: (m) => this.broadcastWristline(m),
      refreshLive: () => this.refreshLive(),
      paneAlive: async (rec) => {
        const ref = paneRef(rec);
        return !!ref && (await this.tmux.paneAlive(ref));
      },
      typeInPane: async (rec) => {
        const ref = paneRef(rec);
        if (!ref) throw new Error("not in tmux");
        await this.tmux.sendPrompt(ref, "/exit");
      },
    });
  }

  get bridgeId(): string {
    return this.state.bridgeId;
  }

  private get stateDirPath(): string {
    return this.opts.stateDir ?? defaultStateDir();
  }

  private get claudeDirPath(): string {
    return this.opts.claudeDir ?? defaultClaudeDir();
  }

  private get permTimeoutMs(): number {
    return (this.opts.permissionTimeoutS ?? permissionTimeoutS()) * 1000;
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    this.privateSessions = new PrivateSessions(this.stateDirPath);
    this.state = loadState(this.stateDirPath);
    this.token = createControlToken(this.stateDirPath);
    this.name = this.opts.name ?? (await macDisplayName());
    this.sdk = await loadSdkRunner(this.opts.sdk !== false, this.opts.sdkLoader);
    this.store.sdkAvailable = this.sdk.available;

    this.store.on("updated", (s: Session) => {
      this.broadcastWristline({ t: "session.updated", session: s });
      this.maybeRefreshInsight(s.id);
    });
    this.store.on("event", (sessionId: string, event: WatchEvent) => {
      for (const c of this.wristlineConns()) if (c.subs.has(sessionId)) c.send({ t: "session.event", sessionId, event });
      this.accounts.onEvent(sessionId, event);
    });
    this.store.on("removed", (sessionId: string) => {
      this.tailer.untrack(sessionId);
      this.lastStopTs.delete(sessionId);
      this.removedAt.set(sessionId, Date.now());
      for (const c of this.conns) c.subs.delete(sessionId);
      this.broadcastWristline({ t: "session.removed", sessionId });
    });
    this.store.on("interrupted", (sessionId: string, ts: number) => {
      // Esc, or "No" in the terminal's permission dialog: no hook fires, only the transcript says so.
      this.lastStopTs.set(sessionId, Math.max(ts, Date.now()));
      this.permissions.observeHook(sessionId, "Interrupt");
    });
    this.permissions.on("request", (msg) => this.broadcastWristline(msg));
    this.permissions.on("resolved", (r: { requestId: string; sessionId: string; decision: string; by: string }) => {
      this.broadcastWristline({ t: "permission.resolved", requestId: r.requestId, decision: r.decision, by: r.by });
      if (r.by === "terminal") {
        const rec = this.store.get(r.sessionId);
        if (rec) this.store.addEvent(r.sessionId, { ts: Date.now(), kind: "permission", text: r.decision === "allow" ? "Allowed in terminal" : "Answered in terminal" });
      }
    });

    await this.listenHttp();
    await this.listenWs();
    this.tailer.start();

    if (this.opts.discover !== false) {
      await this.discover();
      this.every(60_000, () => void this.discover());
    }
    this.every(15_000, () => void this.sweep());
    this.every(2_000, () => this.accounts.tick());
    if (this.opts.mdns !== false) this.ad = await advertise(this.wsPort, this.state.bridgeId, this.name);
    this.startRelay();
    this.warnStaleDevices();
    if (this.opts.workers !== false) this.reloadWorkers();
    log.info(`Bridge ${this.state.bridgeId} "${this.name}" listening: watches on 0.0.0.0:${this.wsPort}${WS_PATH}, hooks on 127.0.0.1:${this.hookPort}`);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
    this.accounts.close();
    this.relay?.stop();
    this.relay = null;
    this.ad?.stop();
    this.closePairWindow("bridge stopping");
    for (const c of [...this.conns]) c.close(1001, "bridge stopping");
    this.permissions.close();
    await this.agents.close();
    this.tailer.stop();
    this.store.close();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    await new Promise<void>((r) => {
      if (!this.http) return r();
      this.http.closeAllConnections?.();
      this.http.close(() => r());
    });
  }

  private every(ms: number, fn: () => void): void {
    const t = setInterval(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  // ---------------------------------------------------------------- WebSocket side

  private listenWs(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.opts.wsHost ?? "0.0.0.0",
        port: this.opts.wsPort ?? defaultWsPort(),
        path: WS_PATH,
        maxPayload: 512 * 1024,
        perMessageDeflate: false,
        verifyClient: (info, cb) => {
          const ip = info.req.socket.remoteAddress ?? "?";
          if (this.limiter.isBlocked(ip)) return cb(false, 429, "Too many failed attempts");
          const pre = [...this.conns].filter((c) => !c.isOpen);
          if (pre.length >= MAX_PREAUTH || pre.filter((c) => c.ip === ip).length >= MAX_PREAUTH_PER_IP) return cb(false, 503, "Busy");
          cb(true);
        },
      });
      wss.once("error", reject);
      wss.once("listening", () => {
        wss.off("error", reject);
        wss.on("error", (e) => log.error("WebSocket server error:", e.message));
        this.wsPort = (wss.address() as AddressInfo).port;
        resolve();
      });
      wss.on("connection", (ws, req) => {
        const ip = req.socket.remoteAddress ?? "?";
        const conn = new WatchConnection(ws, ip, this);
        this.conns.add(conn);
      });
      this.wss = wss;
    });
  }

  // ---------------------------------------------------------------- relay (docs/RELAY.md)

  private startRelay(): void {
    this.relay?.stop();
    this.relay = null;
    const url = this.state.relayUrl;
    if (!url) return;
    const bad = checkRelayUrl(url);
    if (bad) {
      log.warn(`Relay ${url} ignored: ${bad}`);
      return;
    }
    this.relay = new RelayLink({
      url,
      devices: () => this.state.devices,
      onSocket: (ws, label) => this.acceptRelayed(ws, label),
    });
    this.relay.start();
  }

  /** A watch that reached us through the relay: same handshake and frames, but no pairing. */
  acceptRelayed(ws: WebSocket, label: string): void {
    if (this.limiter.isBlocked(label)) {
      ws.close(1008, "Too many failed attempts");
      return;
    }
    const conn = new WatchConnection(ws, label, this, false);
    this.conns.add(conn);
  }

  /** Sets or clears the relay, restarts the link and tells connected watches. */
  setRelay(url: unknown): { ok: boolean; error?: string; relay: Json } {
    const next = typeof url === "string" && url.trim() ? url.trim().replace(/\/+$/, "") : null;
    if (next) {
      const bad = checkRelayUrl(next);
      if (bad) return { ok: false, error: bad, relay: this.relayStatus() };
    }
    this.state.relayUrl = next;
    saveState(this.state, this.stateDirPath);
    this.startRelay();
    this.broadcastCore({ t: "relay", url: next });
    return { ok: true, relay: this.relayStatus() };
  }

  relayStatus(): Json {
    if (!this.relay) return { url: this.state.relayUrl ?? null, state: "off" };
    return { url: this.relay.url, state: this.relay.state, error: this.relay.lastError, onlineSince: this.relay.onlineSince };
  }

  findDevice(deviceId: string): PairedDevice | undefined {
    return this.state.devices.find((d) => d.deviceId === deviceId);
  }

  pairingOpen(): boolean {
    return !!this.pair && Date.now() < this.pair.expiresAt;
  }

  claimPairSlot(conn: WatchConnection): boolean {
    if (!this.pair || this.pair.pending) return false;
    this.pair.pending = conn;
    log.info(`Pairing: "${conn.deviceName}" connected from ${conn.ip}; waiting for the code to be typed on the Mac`);
    return true;
  }

  releasePairSlot(conn: WatchConnection): void {
    if (this.pair?.pending === conn) this.pair.pending = null;
  }

  registerDevice(dev: PairedDevice): void {
    this.state.devices.push(dev);
    saveState(this.state, this.stateDirPath);
    this.relay?.updateKeys();
    this.workers.get(dev.app)?.notify("app.devicePaired", this.deviceInfo(dev));
    log.info(`Paired "${dev.deviceName}" (${dev.deviceId})`);
  }

  touchDevice(deviceId: string): void {
    const d = this.findDevice(deviceId);
    if (!d) return;
    d.lastSeenAt = Date.now();
    try {
      saveState(this.state, this.stateDirPath);
    } catch (e) {
      log.warn("could not save state:", (e as Error).message);
    }
  }

  revokeDevice(deviceId: string, token: Buffer): "revoked" | "bad_token" {
    const dev = this.findDevice(deviceId);
    if (!dev) return "revoked";
    if (!checkRevokeToken(dev, token)) return "bad_token";
    this.removeDevice(deviceId, "revoked by the device with its revoke token");
    return "revoked";
  }

  /** The app and scopes chosen on the Mac for this window. Plain `wristline pair`: Wristline, every scope. */
  pairGrant(): { app: string; scopes: string[] } {
    const w = this.pair;
    if (w) return { app: w.app, scopes: [...w.scopes] };
    return { app: WRISTLINE_APP_ID, scopes: this.apps.defaultScopes(WRISTLINE_APP_ID)! };
  }

  /** QR pairing: the hub knows the secret, so it checks the confirm itself (no typing on the Mac). */
  pairConfirmArrived(conn: WatchConnection): void {
    const w = this.pair;
    if (!w?.qrSecret || w.pending !== conn) return;
    void conn.tryPairingSecret(Buffer.from(w.qrSecret, "ascii"), w.typedCode).then((r) => {
      if (r === "ok") {
        log.info(`Paired "${conn.deviceName}" with the QR code`);
        this.finishPairing(conn);
      } else if (r === "bad_code" && w.typedCode) {
        log.info(`"${conn.deviceName}" didn't use this window's QR code; waiting for a typed code instead`);
      } else if (r === "bad_code") {
        // QR-only window: the connection was failed with bad_code. Count it like a wrong typed code.
        log.info(`"${conn.deviceName}" didn't use this window's QR code; refused (this window takes only the QR code)`);
        if (this.pair === w) this.countWrongAttempt(w, conn);
      }
    });
  }

  /** The one outbound choke point: a message leaves only if the device's app and scopes cover its type. */
  mayDeliver(conn: WatchConnection, msg: Record<string, unknown>): boolean {
    if (conn.device && !CORE_OUTBOUND.has(String(msg.t)) && !this.apps.routeAllowed(conn.device.app, conn.route)) return false;
    const g = this.apps.checkOutbound(conn.device, String(msg.t));
    if (!g.ok) log.debug(`not sent to ${conn.label()}: ${String(msg.t)} (${g.code})`);
    return g.ok;
  }

  /** Open Wristline connections whose devices may answer Claude Code permission prompts. */
  private permissionAnswerers(): WatchConnection[] {
    return this.wristlineConns().filter((c) => this.apps.checkOutbound(c.device, "permission.request").ok && this.apps.checkInbound(c.device, "permission.respond").ok);
  }

  handshakeFailed(ip: string): void {
    this.limiter.fail(ip);
  }

  authenticated(conn: WatchConnection): void {
    log.info(`Watch connected: ${conn.label()}`);
    // Wristline watches that never send hub.hello speak Wristline protocol 1 (PROTOCOL.md 4c).
    if (conn.device?.app === WRISTLINE_APP_ID) conn.negotiated = implicitWristline();
    // An app that is LAN-only (the default for apps other than Wristline) can't be used through the relay.
    if (conn.device && this.apps.get(conn.device.app) && !this.apps.routeAllowed(conn.device.app, conn.route)) {
      conn.send({ t: "error", code: "policy_lan_only", message: "This app only works on the Mac's own network. The owner can allow the relay with `wristline apps relay <id> on`." });
      conn.close(1008, "policy_lan_only");
      return;
    }
    // Tell the watch where to find us when it's away from this network (null clears it).
    conn.send({ t: "relay", url: this.state.relayUrl ?? null });
    if (conn.device?.app === WRISTLINE_APP_ID) for (const p of this.permissions.list()) conn.send(p as unknown as Json);
  }

  closed(conn: WatchConnection): void {
    this.conns.delete(conn);
    if (conn.negotiated && conn.device && conn.device.app !== WRISTLINE_APP_ID) {
      this.workers.get(conn.device.app)?.notify("app.disconnected", { conn: conn.connId, deviceId: conn.deviceId });
    }
    const streams = this.stt.get(conn);
    if (streams) for (const s of streams.values()) s.abort();
    this.stt.delete(conn);
    for (const s of this.tts.get(conn)?.values() ?? []) s.stop();
    this.tts.delete(conn);
    if (conn.deviceId) log.info(`Watch disconnected: ${conn.label()}`);
  }

  private openConns(): WatchConnection[] {
    return [...this.conns].filter((c) => c.isOpen);
  }

  /** Open connections of Wristline devices: the only audience for the hub's own Wristline traffic. */
  private wristlineConns(): WatchConnection[] {
    return this.openConns().filter((c) => c.device?.app === WRISTLINE_APP_ID);
  }

  /**
   * Core hub messages (the relay address) to every open connection; mayDeliver() still decides per device.
   * Never use this for Wristline traffic: an app's definition naming a type is not enough to receive it.
   */
  private broadcastCore(msg: Json): void {
    for (const c of this.openConns()) c.send(msg);
  }

  /** The hub's Wristline traffic (sessions, prompts, accounts): Wristline devices only, then the scope check. */
  private broadcastWristline(msg: Json): void {
    for (const c of this.wristlineConns()) c.send(msg);
  }

  message(conn: WatchConnection, m: Json): void {
    const id = typeof m.id === "string" ? m.id : undefined;
    // Scope check before anything else: a device only reaches its own app, and only what its scopes allow.
    const gate = this.apps.checkInbound(conn.device, m.t);
    if (!gate.ok) {
      if (gate.code === "forbidden") log.info(`Refused ${String(m.t).slice(0, 40)} from ${conn.label()}: not in its scopes`);
      conn.send({ t: "error", code: gate.code, message: gate.message, id });
      return;
    }
    if (m.t === "ping") {
      conn.send({ t: "pong", id });
      return;
    }
    if (m.t === "device.unpair") {
      // The user unpaired on the device: answer first, then forget it (which closes this socket).
      const devId = conn.deviceId!;
      conn.send({ t: "device.unpaired", id, ok: true });
      this.removeDevice(devId, "unpaired on the device", 1000);
      return;
    }
    if (m.t === "hub.hello") {
      this.hubHello(conn, m, id);
      return;
    }
    const app = conn.device!.app;
    if (!this.apps.routeAllowed(app, conn.route)) {
      conn.send({ t: "error", code: "policy_lan_only", message: "This app only works on the Mac's own network", id });
      return;
    }
    if (app !== WRISTLINE_APP_ID) {
      if (!conn.negotiated) {
        conn.send({ t: "error", code: "hello_required", message: "Send hub.hello first", id });
        return;
      }
      // Shared hub service: speech to text through the Mac's Deepgram key (the key never leaves the hub).
      if (m.t.startsWith("stt.") && this.apps.get(app)?.services?.includes("stt")) {
        this.sttMessage(conn, m, id);
        return;
      }
      if (m.t.startsWith("tts.") && this.apps.get(app)?.services?.includes("tts")) {
        this.ttsMessage(conn, m, id);
        return;
      }
      const h = this.appHandlers.get(app);
      if (h) {
        h.onMessage(conn, m);
        return;
      }
      const w = this.workers.get(app);
      if (w?.notify("app.message", { conn: conn.connId, deviceId: conn.deviceId, message: m })) return;
      conn.send({ t: "error", code: "app_unavailable", message: "This app is not running on the Mac", id });
      return;
    }
    this.wristlineMessage(conn, m, id);
  }

  /** Speech to text (Deepgram on the Mac), for Wristline and for apps that list the "stt" service. */
  private sttMessage(conn: WatchConnection, m: Json, id: string | undefined): void {
    switch (m.t) {
      case "stt.start":
        void this.sttStart(conn, m).then((r) => {
          log.info(`Watch voice: ${r.ok ? "Deepgram stream open" : `refused (${r.error})`}`);
          conn.send({ t: "ack", id, ...r });
        });
        return;
      case "stt.audio": {
        const s = typeof m.streamId === "string" ? this.stt.get(conn)?.get(m.streamId) : undefined;
        if (s && typeof m.data === "string" && m.data.length <= 256 * 1024) s.audio(Buffer.from(m.data, "base64"));
        return;
      }
      case "stt.stop": {
        const s = typeof m.streamId === "string" ? this.stt.get(conn)?.get(m.streamId) : undefined;
        if (s) s.stop();
        else if (typeof m.streamId === "string") conn.send({ t: "stt.end", streamId: m.streamId });
        return;
      }
    }
  }

  /** Text to speech (Deepgram on the Mac) for apps that list the "tts" service. */
  private ttsMessage(conn: WatchConnection, m: Json, id: string | undefined): void {
    if (m.t === "tts.start") {
      void this.ttsStart(conn, m).then((r) => {
        log.info(`Speech out: ${r.ok ? "stream open" : `refused (${r.error})`}`);
        conn.send({ t: "ack", id, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
        if (r.stream) void r.stream.pump();
      });
    } else if (m.t === "tts.stop" && typeof m.streamId === "string") {
      this.tts.get(conn)?.get(m.streamId)?.stop();
      this.tts.get(conn)?.delete(m.streamId);
    }
  }

  private async ttsStart(conn: WatchConnection, m: Json): Promise<{ ok: boolean; error?: string; stream?: TtsStream }> {
    const streamId = m.streamId;
    if (typeof streamId !== "string" || !streamId || streamId.length > 64) return { ok: false, error: "streamId required" };
    const text = typeof m.text === "string" ? m.text.trim() : "";
    if (!text) return { ok: false, error: "text required" };
    if (text.length > MAX_TTS_CHARS) return { ok: false, error: `text is longer than ${MAX_TTS_CHARS} characters` };
    const key = await getDeepgramKey();
    if (!key) return { ok: false, error: NO_KEY_ERROR };
    if (!this.conns.has(conn)) return { ok: false, error: "disconnected" };
    let streams = this.tts.get(conn);
    if (!streams) this.tts.set(conn, (streams = new Map()));
    // One voice at a time: a new text replaces the one being spoken.
    for (const s of streams.values()) s.stop();
    streams.clear();
    let seq = 0;
    const s = new TtsStream(key, text, voiceFor(m.voice), {
      audio: (chunk) => conn.send({ t: "tts.audio", streamId, seq: seq++, sampleRate: TTS_SAMPLE_RATE, data: chunk.toString("base64") }),
      end: (error) => {
        if (streams!.get(streamId) === s) streams!.delete(streamId);
        conn.send({ t: "tts.end", streamId, ...(error ? { error } : {}) });
      },
    });
    streams.set(streamId, s);
    try {
      await s.open();
      return { ok: true, stream: s };
    } catch (e) {
      if (streams.get(streamId) === s) streams.delete(streamId);
      s.stop();
      return { ok: false, error: (e as Error).message };
    }
  }

  /** hub.hello: agree on the app protocol version and features (PROTOCOL.md 4c). */
  private hubHello(conn: WatchConnection, m: Json, id: string | undefined): void {
    const dev = conn.device!;
    if (conn.negotiated && conn.negotiated.client) {
      conn.send({ t: "error", code: "bad_request", message: "hub.hello was already sent on this connection", id });
      return;
    }
    const def = this.apps.get(dev.app);
    if (!def) {
      conn.send({ t: "error", code: "unknown_app", message: "This device's app is not running on this Mac", id });
      return;
    }
    const r = negotiate(def, dev.scopes, this.apps.routes(dev.app), m);
    if (!r.ok) {
      conn.send({ t: "error", code: r.code, message: r.message, id, ...(r.detail ?? {}) });
      if (r.forget) this.removeDevice(dev.deviceId, "its credential was presented for another app");
      else if (r.close) conn.close(1008, r.code);
      return;
    }
    // A client that says nothing about itself still counts as negotiated.
    conn.negotiated = { ...r.negotiated, client: r.negotiated.client ?? { name: "", version: "" } };
    conn.send({ ...r.welcome, id });
    if (dev.app !== WRISTLINE_APP_ID) this.workers.get(dev.app)?.notify("app.connected", this.connInfo(conn));
  }

  /** The built-in Wristline app: messages from watches (already scope-checked). */
  private wristlineMessage(conn: WatchConnection, m: Json, id: string | undefined): void {
    switch (m.t) {
      case "sessions.list":
        conn.send({ t: "sessions", id, sessions: this.store.list() });
        return;
      case "session.subscribe": {
        const rec = typeof m.sessionId === "string" ? this.store.get(m.sessionId) : undefined;
        if (!rec) {
          conn.send({ t: "error", code: "unknown_session", message: "No such session", id });
          return;
        }
        conn.subs.add(rec.session.id);
        conn.send({ t: "session.snapshot", id, session: rec.session, events: this.store.snapshotEvents(rec.session.id) });
        void this.tailer.poke(rec.session.id);
        // Have a summary and suggested replies ready by the time the user looks for them.
        const have = this.insights.cached(rec.session.id);
        if (have) conn.send(insightMsg(rec.session.id, have, !this.insights.fresh(rec)));
        void this.pushInsight(rec.session.id);
        return;
      }
      case "session.insight": {
        const rec = typeof m.sessionId === "string" ? this.store.get(m.sessionId) : undefined;
        if (!rec) {
          conn.send({ t: "error", code: "unknown_session", message: "No such session", id });
          return;
        }
        const have = this.insights.cached(rec.session.id);
        const fresh = this.insights.fresh(rec);
        conn.send({ ...insightMsg(rec.session.id, have, !fresh && this.insights.enabled), id });
        if (!fresh) void this.pushInsight(rec.session.id);
        return;
      }
      case "projects.list":
        conn.send({ t: "projects", id, projects: this.recentProjects() });
        return;
      case "session.create":
        void this.createSession(m).then((r) => conn.send({ t: "ack", id, ...r }));
        return;
      case "session.history":
        void this.historyPage(m).then((r) => conn.send({ t: "session.history", id, ...r }));
        return;
      case "accounts.list":
        conn.send({ t: "accounts", id, ...this.accounts.view() });
        return;
      case "account.switch":
        void this.accounts.switchTo(m.accountId, m.move).then((r) => {
          const label = typeof m.accountId === "string" ? this.accounts.store.get(m.accountId)?.label : undefined;
          log.info(`Watch switch -> ${label ?? "?"}: ${r.ok ? `done${r.moved.length ? `, moved ${r.moved.filter((x) => x.ok).length}/${r.moved.length}` : ""}` : `refused (${r.error})`}`);
          conn.send({ t: "ack", id, ok: r.ok, ...(r.error ? { error: r.error } : {}), moved: r.moved });
        });
        return;
      case "session.unsubscribe":
        if (typeof m.sessionId === "string") conn.subs.delete(m.sessionId);
        return;
      case "prompt.send":
        void this.sendPrompt(m.sessionId, m.text).then((r) => {
          // What the watch did, never what it said.
          log.info(`Watch prompt -> "${this.store.get(String(m.sessionId))?.session.name ?? "?"}": ${r.ok ? `sent via ${r.via}` : `refused (${r.error})`}`);
          conn.send({ t: "ack", id, ...r });
        });
        return;
      case "session.interrupt":
        void this.interrupt(m.sessionId).then((r) => {
          log.info(`Watch stop -> "${this.store.get(String(m.sessionId))?.session.name ?? "?"}": ${r.ok ? `sent via ${r.via}` : `refused (${r.error})`}`);
          conn.send({ t: "ack", id, ...r });
        });
        return;
      case "permission.respond": {
        const decision = m.decision === "allow" ? "allow" : m.decision === "deny" ? "deny" : null;
        if (!decision || typeof m.requestId !== "string") {
          conn.send({ t: "ack", id, ok: false, error: "decision must be allow or deny" });
          return;
        }
        const ok = this.permissions.respond(m.requestId, decision, typeof m.message === "string" ? m.message.slice(0, 500) : undefined);
        log.info(`Watch ${decision} for a permission request: ${ok ? "applied" : "too late"}`);
        conn.send({ t: "ack", id, ok, ...(ok ? {} : { error: "This request was already answered or expired" }) });
        return;
      }
      case "stt.start":
      case "stt.audio":
      case "stt.stop":
        this.sttMessage(conn, m, id);
        return;
      default:
        conn.send({ t: "error", code: "unknown_type", message: `Unknown message type ${String(m.t).slice(0, 40)}`, id });
    }
  }

  // ---------------------------------------------------------------- prompts

  async sendPrompt(sessionId: unknown, text: unknown): Promise<{ ok: boolean; via?: "tmux" | "sdk" | "terminal" | "agent"; error?: string }> {
    const rec = typeof sessionId === "string" ? this.store.get(sessionId) : undefined;
    if (!rec) return { ok: false, error: "Unknown session" };
    if (typeof text !== "string" || !text.trim()) return { ok: false, error: "Empty prompt" };
    if (text.length > MAX_PROMPT) return { ok: false, error: `Prompt too long (max ${MAX_PROMPT} chars)` };
    const ref = paneRef(rec);
    if (ref && (await this.tmux.paneAlive(ref))) {
      if (rec.session.status === "needs_permission") {
        // Typing (and Enter) into a pending terminal permission dialog could answer it.
        return { ok: false, via: "tmux", error: "Session is waiting for a permission answer; answer that first" };
      }
      try {
        await this.tmux.sendPrompt(ref, text);
        if (!rec.transcriptPath) this.store.addEvent(rec.session.id, { ts: Date.now(), kind: "user_prompt", text: clip(text, 500) });
        return { ok: true, via: "tmux" };
      } catch (e) {
        return { ok: false, via: "tmux", error: (e as Error).message };
      }
    }
    if (rec.tmuxPane) {
      rec.tmuxAlive = false;
      this.store.patch(rec.session.id, {});
    }
    if (!rec.terminalTty && rec.livePid) await this.refreshLive();
    if (rec.terminalTty && rec.livePid) {
      if (rec.session.status === "needs_permission") {
        return { ok: false, via: "terminal", error: "Session is waiting for a permission answer; answer that first" };
      }
      try {
        await this.terminal.type(rec.terminalTty, text);
        if (!rec.transcriptPath) this.store.addEvent(rec.session.id, { ts: Date.now(), kind: "user_prompt", text: clip(text, 500) });
        return { ok: true, via: "terminal" };
      } catch (e) {
        rec.terminalTty = null;
        this.probedTty.clear();
        this.store.patch(rec.session.id, {});
        return { ok: false, via: "terminal", error: (e as Error).message };
      }
    }
    if (!rec.agentId && rec.livePid) await this.refreshLive();
    if (rec.agentId) {
      if (rec.session.status === "needs_permission") {
        return { ok: false, via: "agent", error: "Session is waiting for a permission answer; answer that first" };
      }
      const agent = await this.agents.find(rec.session.id);
      if (agent) {
        try {
          await this.agents.send(agent, text);
          return { ok: true, via: "agent" };
        } catch (e) {
          return { ok: false, via: "agent", error: (e as Error).message };
        }
      }
    }
    const st = rec.session.status;
    if (this.sdk.available && (st === "idle" || st === "ended") && !rec.sdkRunning) {
      await this.refreshLive();
      if (rec.livePid)
        return {
          ok: false,
          error: "Session is still open in a terminal outside tmux; a headless run would fork the conversation. Close it there, or start sessions with `wristline run`.",
        };
      this.runSdk(rec, text);
      return { ok: true, via: "sdk" };
    }
    if (!this.sdk.available) return { ok: false, error: "Session is not in tmux (start it with `wristline run`) and SDK delivery is unavailable" };
    if (rec.sdkRunning) return { ok: false, via: "sdk", error: "A headless run is already in progress for this session" };
    if (rec.livePid)
      return { ok: false, error: "This session is open in a terminal the bridge can't type into (only Terminal.app and tmux are supported). Start it with `wristline run`." };
    return { ok: false, error: "Session is open in a terminal outside tmux; it can't be typed into. Start sessions with `wristline run`, or wait until it is idle." };
  }

  private runSdk(rec: SessionRecord, text: string): void {
    const id = rec.session.id;
    rec.sdkRunning = true;
    this.store.patch(id, { status: "working", activity: "Running headless (from watch)", lastActivityAt: Date.now() });
    if (!rec.transcriptPath) this.store.addEvent(id, { ts: Date.now(), kind: "user_prompt", text: clip(text, 500) });
    this.sdk.send({
      sessionId: id,
      cwd: rec.session.cwd,
      text,
      env: this.accounts.activeEnv(),
      ask: (tool, input, signal) => this.askWatch(id, tool, input, signal),
      onDone: (err) => {
        rec.sdkRunning = false;
        if (err) this.store.addEvent(id, { ts: Date.now(), kind: "error", text: clip(`Headless run failed: ${err.message}`, 500) });
        void this.tailer.poke(id);
        this.store.patch(id, { status: "idle", activity: err ? "Headless run failed" : "Idle", lastActivityAt: Date.now() });
      },
    });
  }

  /** canUseTool for SDK runs: ask the watch, deny on timeout or when no watch is connected. */
  private async askWatch(sessionId: string, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ allow: boolean; message?: string }> {
    if (!this.permissionAnswerers().length) return { allow: false, message: "No watch connected to approve this" };
    const rec = this.store.get(sessionId);
    const { msg, outcome } = this.permissions.create({ sessionId, sessionName: rec?.session.name ?? sessionId, tool, input, timeoutMs: this.permTimeoutMs });
    this.markPermissionPending(sessionId, msg.requestId, msg.summary);
    const onAbort = () => this.permissions.terminalTookOver(msg.requestId);
    signal.addEventListener?.("abort", onAbort, { once: true });
    const o = await outcome;
    signal.removeEventListener?.("abort", onAbort);
    this.markPermissionDone(sessionId, o, describeTool(tool, input));
    return o.decision === "allow" ? { allow: true } : { allow: false, message: o.message || (o.decision === "timeout" ? "No answer from watch" : "Denied from Wristline") };
  }

  private markPermissionPending(sessionId: string, requestId: string, summary: string): void {
    this.store.patch(sessionId, { status: "needs_permission", pendingPermissionId: requestId, activity: clip(`Needs OK: ${summary}`, 60), lastActivityAt: Date.now() });
    this.store.addEvent(sessionId, { ts: Date.now(), kind: "permission", text: `Asks: ${summary}` });
  }

  private markPermissionDone(sessionId: string, o: PermissionOutcome, doing: string): void {
    const rec = this.store.get(sessionId);
    if (!rec) return;
    const text =
      o.decision === "allow" ? "Allowed from watch" : o.decision === "deny" ? "Denied from watch" : o.decision === "timeout" ? "No answer from watch; asking in terminal" : "Answered in terminal";
    if (o.decision !== "cancelled") this.store.addEvent(sessionId, { ts: Date.now(), kind: "permission", text });
    const patch: Partial<Session> = { pendingPermissionId: null, lastActivityAt: Date.now() };
    if (o.decision === "timeout") patch.activity = "Waiting for permission in terminal";
    else {
      if (rec.session.status === "needs_permission") patch.status = "working";
      if (o.decision === "allow") patch.activity = clip(doing, 60);
      else if (o.decision === "deny") patch.activity = clip(`Denied: ${doing}`, 60);
    }
    this.store.patch(sessionId, patch);
  }

  async interrupt(sessionId: unknown): Promise<{ ok: boolean; via?: "tmux" | "terminal" | "agent"; error?: string }> {
    const rec = typeof sessionId === "string" ? this.store.get(sessionId) : undefined;
    if (!rec) return { ok: false, error: "Unknown session" };
    const ref = paneRef(rec);
    if (!ref || !(await this.tmux.paneAlive(ref))) {
      if (rec.terminalTty && rec.livePid) {
        try {
          await this.terminal.escape(rec.terminalTty);
          return { ok: true, via: "terminal" };
        } catch (e) {
          return { ok: false, via: "terminal", error: (e as Error).message };
        }
      }
      const agent = rec.agentId ? await this.agents.find(rec.session.id) : undefined;
      if (agent) {
        try {
          await this.agents.escape(agent);
          return { ok: true, via: "agent" };
        } catch (e) {
          return { ok: false, via: "agent", error: (e as Error).message };
        }
      }
      return { ok: false, error: "This session can't be stopped from the watch (not in tmux or Terminal.app)" };
    }
    try {
      await this.tmux.sendEscape(ref);
      return { ok: true, via: "tmux" };
    } catch (e) {
      return { ok: false, via: "tmux", error: (e as Error).message };
    }
  }

  // ---------------------------------------------------------------- new sessions

  /** Folders sessions ran in, most recent first: the choices for "New session" on the watch. */
  recentProjects(): Array<{ path: string; name: string; lastUsed: number }> {
    const seen = new Map<string, number>();
    // Background sessions' folders count too (their cwd is where they were started).
    for (const a of this.agents.cachedList()) if (a.cwd) seen.set(a.cwd, Math.max(seen.get(a.cwd) ?? 0, 1));
    for (const r of this.store.all()) {
      const p = r.session.cwd;
      if (!p || p.includes("claude-watch-insight") || p.startsWith("/private/tmp") || p.startsWith("/tmp")) continue;
      seen.set(p, Math.max(seen.get(p) ?? 0, r.session.lastActivityAt));
    }
    return [...seen.entries()]
      .filter(([p]) => fs.existsSync(p))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([p, t]) => ({ path: p, name: p.split("/").filter(Boolean).pop() ?? p, lastUsed: t }));
  }

  /** Start a Claude Code background session in a folder the watch picked, with a first prompt. */
  private async createSession(m: Json): Promise<{ ok: boolean; via?: "agent"; sessionId?: string; error?: string }> {
    const cwd = typeof m.cwd === "string" ? m.cwd : "";
    const prompt = typeof m.prompt === "string" ? m.prompt.trim() : "";
    if (!prompt) return { ok: false, error: "Say what the new session should do" };
    if (prompt.length > MAX_PROMPT) return { ok: false, error: `Prompt too long (max ${MAX_PROMPT} chars)` };
    // Only folders the bridge has seen sessions in: the watch can't start Claude anywhere else.
    if (!this.recentProjects().some((p) => p.path === cwd)) return { ok: false, error: "Pick one of the folders the watch listed" };
    if (!this.agents.enabled) return { ok: false, error: "Background sessions are turned off on this Mac" };
    try {
      const r = await this.agents.create(cwd, prompt, this.accounts.activeEnv());
      log.info(`Started background session ${r.id} in ${cwd} from the watch`);
      if (r.sessionId) {
        const rec = this.store.ensure(r.sessionId, { cwd });
        rec.agentId = r.id;
        this.store.patch(r.sessionId, { status: "working", activity: "Starting…", lastActivityAt: Date.now(), account: this.accounts.store.activeId });
      }
      return { ok: true, via: "agent", ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  // ---------------------------------------------------------------- insight and history

  /** Generate (if needed) and send the session's insight to every watch subscribed to it. */
  private async pushInsight(sessionId: string): Promise<void> {
    const rec = this.store.get(sessionId);
    if (!rec || !this.insights.enabled) return;
    const ins = await this.insights.ensure(rec);
    const msg = ins ? insightMsg(sessionId, ins, false) : { t: "session.insight", sessionId, summary: this.insights.cached(sessionId)?.summary ?? "", replies: this.insights.cached(sessionId)?.replies ?? [], pending: false, failed: true };
    for (const c of this.wristlineConns()) if (c.subs.has(sessionId)) c.send(msg);
  }

  /** When a watched session settles (turn over, asks for approval), refresh its insight. */
  private maybeRefreshInsight(sessionId: string): void {
    const rec = this.store.get(sessionId);
    if (!rec || !this.insights.enabled || this.insights.fresh(rec)) return;
    if (rec.session.status === "working") return; // wait until the turn settles
    if (!this.wristlineConns().some((c) => c.subs.has(sessionId))) return;
    clearTimeout(this.insightTimers.get(sessionId));
    const t = setTimeout(() => {
      this.insightTimers.delete(sessionId);
      void this.pushInsight(sessionId);
    }, 2_500);
    t.unref?.();
    this.insightTimers.set(sessionId, t);
  }

  /** Older events for scroll-back: everything at or before `before` (epoch ms), newest page. */
  private async historyPage(m: Json): Promise<Json> {
    const rec = typeof m.sessionId === "string" ? this.store.get(m.sessionId) : undefined;
    if (!rec) return { sessionId: m.sessionId, events: [], more: false, error: "unknown_session" };
    const before = typeof m.before === "number" ? m.before : Number.MAX_SAFE_INTEGER;
    const limit = Math.min(Math.max(typeof m.limit === "number" ? Math.floor(m.limit) : HISTORY_PAGE, 1), 100);
    let all: WatchEvent[] = rec.events;
    if (rec.transcriptPath) {
      try {
        const { size } = await fs.promises.stat(rec.transcriptPath);
        let h = this.history.get(rec.session.id);
        if (!h || h.size !== size) {
          h = { size, events: await loadHistory(rec.transcriptPath, rec.session.id) };
          this.history.set(rec.session.id, h);
          if (this.history.size > 4) this.history.delete(this.history.keys().next().value!);
        }
        all = h.events;
      } catch (e) {
        log.debug("history load failed", (e as Error).message);
      }
    }
    // Inclusive of `before`: events sharing a timestamp would otherwise be lost; the watch de-duplicates.
    let end = all.length;
    while (end > 0 && all[end - 1].ts > before) end--;
    const start = Math.max(0, end - limit);
    return { sessionId: rec.session.id, events: all.slice(start, end), more: start > 0 };
  }

  // ---------------------------------------------------------------- speech to text

  private async sttStart(conn: WatchConnection, m: Json): Promise<{ ok: boolean; error?: string }> {
    const streamId = m.streamId;
    if (typeof streamId !== "string" || !streamId || streamId.length > 64) return { ok: false, error: "streamId required" };
    if ((m.sampleRate ?? 16000) !== 16000 || (m.encoding ?? "linear16") !== "linear16" || (m.channels ?? 1) !== 1)
      return { ok: false, error: "Only 16 kHz mono linear16 audio is supported" };
    let streams = this.stt.get(conn);
    if (!streams) this.stt.set(conn, (streams = new Map()));
    if (streams.has(streamId)) return { ok: false, error: "streamId already in use" };
    if (streams.size >= 2) return { ok: false, error: "Too many open speech streams" };
    const key = await getDeepgramKey();
    if (!key) return { ok: false, error: NO_KEY_ERROR };
    const s = new SttStream(
      key,
      {
        result: (text, isFinal) => conn.send({ t: "stt.result", streamId, text, isFinal }),
        end: () => {
          streams!.delete(streamId);
          conn.send({ t: "stt.end", streamId });
        },
      },
      typeof m.language === "string" ? m.language : undefined,
    );
    streams.set(streamId, s);
    try {
      await s.open();
      return { ok: true };
    } catch (e) {
      streams.delete(streamId);
      s.abort();
      return { ok: false, error: (e as Error).message };
    }
  }

  // ---------------------------------------------------------------- hooks

  /** Apply a hook payload. Returns the hook's decision for PermissionRequest (null = no decision). */
  private handleHook(p: Json, onClientGone: (fn: () => void) => void): Promise<{ decision?: "allow" | "deny"; message?: string }> | null {
    const ev = String(p.hook_event_name ?? p._event ?? "");
    const sid = p.session_id;
    if (typeof sid !== "string" || !sid || sid.length > 200) return null;
    // Private sessions are ignored entirely (the hook client normally doesn't even send them).
    const why = this.privateSessions.reason({ cwd: p.cwd, configDir: p._config_dir, transcriptPath: p.transcript_path });
    if (why) {
      this.forgetPrivate(sid, why);
      return null;
    }
    const now = Date.now();
    const hookTs = typeof p._ts === "number" ? p._ts : now;
    const rec = this.store.ensure(sid, { cwd: typeof p.cwd === "string" ? p.cwd : undefined });
    rec.hookSeen = true;
    this.accounts.onHook(rec, { ...p, _event: ev });
    if (typeof p.cwd === "string" && p.cwd) this.store.setCwd(rec, p.cwd);
    if (typeof p.session_title === "string" && p.session_title.trim()) this.store.setName(rec, p.session_title);
    if (typeof p._tmux_pane === "string" && /^%\d+$/.test(p._tmux_pane)) {
      rec.tmuxPane = p._tmux_pane;
      rec.tmuxSocket = validSocket(p._tmux_socket) ? p._tmux_socket : null;
      rec.tmuxAlive = true; // the hook just ran inside it
    }
    if (typeof p.transcript_path === "string" && p.transcript_path.endsWith(".jsonl") && !this.tailer.isTracking(sid)) {
      void this.tailer.track(sid, p.transcript_path);
    }
    const toolName = typeof p.tool_name === "string" ? p.tool_name : undefined;
    this.permissions.observeHook(sid, ev, toolName);
    const noTranscript = !rec.transcriptPath;
    const add = (e: Omit<WatchEvent, "ts">) => this.store.addEvent(sid, { ts: now, ...e });
    const stale = hookTs < (this.lastStopTs.get(sid) ?? 0); // async hook delivered after the turn ended
    const patch: Partial<Session> = { lastActivityAt: now };
    const s = rec.session;

    switch (ev) {
      case "SessionStart": {
        const m = shortModel(p.model);
        if (m) patch.model = m;
        patch.status = "waiting_input";
        patch.activity = "Ready";
        add({ kind: "status", text: p.source === "resume" ? "Session resumed" : p.source === "compact" ? "Context compacted" : "Session started" });
        if (s.cwd) void gitBranch(s.cwd).then((b) => b && b !== s.branch && this.store.patch(sid, { branch: b }));
        break;
      }
      case "UserPromptSubmit":
        // A background-task notification injected by Claude Code is not a turn the user started;
        // if Claude acts on it, PreToolUse/Stop will move the status.
        if (typeof p.prompt === "string" && p.prompt.trimStart().startsWith("<task-notification>")) break;
        this.lastStopTs.delete(sid);
        patch.status = "working";
        patch.activity = "Thinking…";
        if (noTranscript && typeof p.prompt === "string") add({ kind: "user_prompt", text: clip(p.prompt, 500) });
        break;
      case "PreToolUse":
        if (!stale) {
          if (!s.pendingPermissionId) patch.status = "working";
          // Async: can arrive after the PermissionRequest hook has set "Needs OK: …"; keep that.
          if (toolName && !s.pendingPermissionId) patch.activity = describeTool(toolName, p.tool_input);
        }
        if (noTranscript && toolName) add({ kind: "tool_use", tool: toolName, text: describeTool(toolName, p.tool_input, 300) });
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        if (!stale && !s.pendingPermissionId) patch.status = "working";
        if (noTranscript && toolName)
          add({ kind: "tool_result", tool: toolName, ok: ev === "PostToolUse", text: clip(typeof p.tool_response === "string" ? p.tool_response : ev === "PostToolUse" ? "Done" : String(p.error ?? "Failed"), 300) });
        break;
      case "Notification": {
        const type = String(p.notification_type ?? "");
        if (type === "permission_prompt" && !s.pendingPermissionId) {
          patch.status = "needs_permission";
          patch.activity = "Waiting for permission in terminal";
        } else if (type === "idle_prompt") {
          patch.status = "waiting_input";
          patch.activity = "Waiting for you";
        }
        add({ kind: "notification", text: clip(p.message ?? p.title ?? "Notification", 500) });
        break;
      }
      case "Stop":
      case "SubagentStop":
        if (ev === "SubagentStop") break;
        this.lastStopTs.set(sid, hookTs);
        patch.status = "waiting_input";
        patch.activity = "Waiting for you";
        if (typeof p.last_assistant_message === "string" && p.last_assistant_message.trim()) patch.lastMessage = clip(plainText(p.last_assistant_message), 280);
        // Claude Code flushes the final assistant line a moment after the Stop hook; wait for it so
        // the feed shows Claude's last message before "Finished".
        void this.waitForText(sid, typeof p.last_assistant_message === "string" ? p.last_assistant_message : "").then(() =>
          add({ kind: "stop", text: "Finished; waiting for you" }),
        );
        break;
      case "StopFailure":
        this.lastStopTs.set(sid, hookTs);
        patch.status = "waiting_input";
        patch.activity = "Stopped by an error";
        add({ kind: "error", text: clip(p.error ?? p.message ?? "The turn ended with an API error", 500) });
        break;
      case "Interrupt":
        this.lastStopTs.set(sid, hookTs);
        patch.status = "waiting_input";
        patch.activity = "Interrupted";
        add({ kind: "status", text: "Interrupted" });
        break;
      case "SessionEnd":
        patch.status = "ended";
        patch.activity = "Ended";
        patch.pendingPermissionId = null;
        add({ kind: "status", text: `Session ended${p.reason ? ` (${clip(p.reason, 40)})` : ""}` });
        break;
      case "PermissionRequest":
        this.store.patch(sid, patch);
        return this.hookPermission(rec, p, onClientGone);
      default:
        break;
    }
    if (p._sdk) {
      // Hooks from a headless run the bridge started: runSdk/onDone own status and activity.
      delete patch.status;
      delete patch.activity;
    }
    this.store.patch(sid, patch);
    void this.tailer.poke(sid);
    return null;
  }

  /** Poke the transcript until an assistant_text starting like `text` has arrived (max ~3 s). */
  private async waitForText(sid: string, text: string): Promise<void> {
    const want = clip(plainText(text.trim()), 500).slice(0, 80);
    const seen = () => !want || !!this.store.get(sid)?.events.slice(-20).some((e) => e.kind === "assistant_text" && e.text.slice(0, 80) === want);
    for (let i = 0; i < 20 && !seen(); i++) {
      await this.tailer.poke(sid);
      if (seen()) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private async hookPermission(rec: SessionRecord, p: Json, onClientGone: (fn: () => void) => void): Promise<{ decision?: "allow" | "deny"; message?: string }> {
    const sid = rec.session.id;
    const tool = typeof p.tool_name === "string" ? p.tool_name : "tool";
    const input = p.tool_input && typeof p.tool_input === "object" ? p.tool_input : {};
    if (!this.permissionAnswerers().length) {
      // No watch that may answer: let Claude Code show its normal terminal prompt right away.
      this.store.patch(sid, { status: "needs_permission", activity: clip(`Needs OK in terminal: ${describeTool(tool, input)}`, 60) });
      return {};
    }
    const { msg, outcome } = this.permissions.create({ sessionId: sid, sessionName: rec.session.name, tool, input, timeoutMs: this.permTimeoutMs });
    this.markPermissionPending(sid, msg.requestId, msg.summary);
    onClientGone(() => this.permissions.terminalTookOver(msg.requestId));
    const o = await outcome;
    this.markPermissionDone(sid, o, describeTool(tool, input));
    if (o.decision === "allow") return { decision: "allow" };
    if (o.decision === "deny") return { decision: "deny", message: o.message || "Denied from Wristline" };
    return {};
  }

  // ---------------------------------------------------------------- discovery and upkeep

  async discover(): Promise<void> {
    const found = await findRecentTranscripts(this.claudeDirPath, DISCOVER_MAX_AGE_MS);
    for (const f of found.slice(0, 100)) {
      const gone = this.removedAt.get(f.sessionId);
      if (gone !== undefined && f.mtimeMs <= gone) continue; // forgotten and not written since
      if (this.privateSkipped.has(f.sessionId)) continue;
      if (!this.store.get(f.sessionId) && this.privateSessions.isPrivate({ transcriptPath: f.file, cwd: await transcriptCwd(f.file) })) {
        this.privateSkipped.add(f.sessionId);
        continue;
      }
      if (this.store.get(f.sessionId)) {
        if (!this.tailer.isTracking(f.sessionId)) void this.tailer.track(f.sessionId, f.file);
        continue;
      }
      const rec = this.store.ensure(f.sessionId, { ts: f.mtimeMs });
      rec.session.status = "idle";
      rec.session.activity = "Idle";
      await this.tailer.track(f.sessionId, f.file);
      if (!rec.session.branch && rec.session.cwd) {
        const b = await gitBranch(rec.session.cwd);
        if (b) rec.session.branch = b;
      }
      this.store.patch(f.sessionId, { status: "idle", activity: "Idle" });
    }
    // Sessions that are open but haven't written a transcript yet (nothing typed so far) only show up
    // in Claude Code's pid files; without this they'd vanish from the watch after a bridge restart.
    for (const [sid, live] of await liveSessionInfo(this.claudeDirPath)) {
      if (this.store.get(sid) || this.removedAt.has(sid) || !live.cwd) continue;
      if (this.privateSkipped.has(sid) || this.privateSessions.isPrivate({ cwd: live.cwd })) continue;
      if (live.cwd.includes("claude-watch-insight") || (live.kind && live.kind !== "interactive" && live.kind !== "bg")) continue; // our own helper runs
      const rec = this.store.ensure(sid, { cwd: live.cwd, ts: live.startedAt });
      rec.session.status = "waiting_input";
      rec.session.activity = "Ready";
      const b = await gitBranch(live.cwd);
      if (b) rec.session.branch = b;
      this.store.patch(sid, {});
    }
    await this.refreshLive();
  }

  /** Mark sessions that a running Claude Code process (other than our own SDK runs) has open. */
  private async refreshLive(): Promise<void> {
    const live = await liveSessions(this.claudeDirPath);
    const agents = new Map((await this.agents.list()).map((a) => [a.sessionId, a]));
    for (const rec of this.store.all()) {
      const a = agents.get(rec.session.id);
      const id = a ? a.id : null;
      if (id !== rec.agentId) {
        rec.agentId = id;
        this.store.patch(rec.session.id, {});
      }
      // Background sessions have real names ("pm2 ngrok setup"); folder names say little.
      if (a?.name && !rec.customName) {
        this.store.setName(rec, a.name);
        rec.customName = false; // a later /rename (custom-title) still wins
        this.store.patch(rec.session.id, {});
      }
    }
    let panes: Array<{ pane: string; pid: number }> | null = null;
    for (const rec of this.store.all()) {
      const pid = rec.sdkRunning ? null : (live.get(rec.session.id) ?? null);
      // Known only from a pid file (no transcript, no hook) and the process is gone: nothing to show.
      if (!pid && rec.livePid && !rec.transcriptPath && !rec.hookSeen) {
        this.store.remove(rec.session.id);
        continue;
      }
      let changed = pid !== rec.livePid || rec.session.open !== !!pid;
      rec.livePid = pid;
      rec.session.open = !!pid;
      // Plain Terminal.app tab: prompts can be typed there.
      let tty: string | null = null;
      if (pid && !rec.tmuxPane) {
        const t = await this.terminal.ttyOf(pid);
        if (t) {
          // A failed probe (Terminal busy, slow) is retried after a minute instead of sticking forever.
          const p = this.probedTty.get(t);
          if (!p || (!p.ok && Date.now() - p.at > 60_000)) this.probedTty.set(t, { ok: await this.terminal.hasTab(t), at: Date.now() });
          if (this.probedTty.get(t)!.ok) tty = t;
        }
      }
      if (tty !== rec.terminalTty) {
        rec.terminalTty = tty;
        changed = true;
      }
      if (pid && !rec.tmuxPane) {
        // The pane comes from hook payloads and is lost when the bridge restarts. Find it again:
        // the pane's own process is claude (`wristline run`) or a shell above it.
        panes ??= await this.tmux.listPanes();
        const chain = await ancestors(pid, 3);
        const hit = panes.find((p) => chain.includes(p.pid));
        if (hit) {
          rec.tmuxPane = hit.pane;
          rec.tmuxSocket = null; // default server
          rec.tmuxAlive = true;
          changed = true;
          log.debug(`session ${rec.session.id} found in tmux pane ${hit.pane}`);
        }
      }
      if (changed) this.store.patch(rec.session.id, {});
    }
  }

  async sweep(): Promise<void> {
    await this.refreshLive();
    const now = Date.now();
    for (const rec of this.store.all()) {
      const s = rec.session;
      const age = now - s.lastActivityAt;
      if (s.status === "ended" && age > 2 * 3600_000) {
        this.store.remove(s.id);
        continue;
      }
      if (s.status !== "ended" && age > DISCOVER_MAX_AGE_MS) {
        this.store.remove(s.id);
        continue;
      }
      if (rec.sdkRunning || s.pendingPermissionId) continue;
      if ((s.status === "waiting_input" || s.status === "working" || s.status === "needs_permission") && age > 30 * 60_000) {
        this.store.patch(s.id, { status: "idle", activity: "Idle" });
      } else if (s.status === "working" && !rec.hookSeen && age > 5 * 60_000) {
        this.store.patch(s.id, { status: "idle", activity: "Idle" });
      }
      const ref = paneRef(rec);
      if (ref) {
        const alive = await this.tmux.paneAlive(ref);
        if (alive !== rec.tmuxAlive) {
          rec.tmuxAlive = alive;
          this.store.patch(s.id, {});
        }
      }
      if (s.status !== "ended" && s.cwd) {
        const b = await gitBranch(s.cwd);
        if (b && b !== s.branch) this.store.patch(s.id, { branch: b });
      }
    }
  }

  // ---------------------------------------------------------------- private sessions (PROTOCOL.md 5a)

  /** Drops a session that turned out to be private, wherever it was seen. */
  private forgetPrivate(sid: string, why: string): void {
    const first = !this.privateSkipped.has(sid);
    this.privateSkipped.add(sid);
    if (this.store.get(sid)) this.store.remove(sid);
    if (first) log.info(`Ignoring a private session (${why})`);
  }

  /** Re-reads private.json and removes sessions it now covers. */
  reloadPrivate(): Json {
    const cfg = this.privateSessions.reload();
    this.privateSkipped.clear();
    let removed = 0;
    for (const rec of [...this.store.all()]) {
      const why = this.privateSessions.reason({ cwd: rec.session.cwd, transcriptPath: rec.transcriptPath });
      if (why) {
        this.forgetPrivate(rec.session.id, why);
        removed++;
      }
    }
    return { ok: true, ...cfg, builtIn: [appsDataRoot(this.stateDirPath)], removed };
  }

  // ---------------------------------------------------------------- worker apps (docs/HUB-WORKER-API.md)

  /** (Re)reads apps.json: starts new or re-enabled workers, stops removed or disabled ones. */
  reloadWorkers(): { ok: boolean; errors: string[] } {
    const { apps, errors } = loadAppsConfig(this.stateDirPath);
    for (const e of errors) log.warn(e);
    const want = new Map(apps.filter((a) => a.enabled).map((a) => [a.id, a]));
    for (const [id, w] of this.workers) {
      if (!want.has(id)) {
        void w.stop();
        this.workers.delete(id);
        this.apps.unregister(id);
      }
    }
    for (const cfg of want.values()) {
      if (this.appHandlers.has(cfg.id)) {
        errors.push(`${cfg.id}: an in-process app already uses this id`);
        continue;
      }
      const cur = this.workers.get(cfg.id);
      if (cur) {
        const changed = JSON.stringify({ ...cur.cfg, relay: false }) !== JSON.stringify({ ...cfg, relay: false });
        cur.cfg = cfg;
        this.applyRelayOptIn(cfg);
        if (changed) void cur.restart();
        continue;
      }
      const w = new WorkerSupervisor(cfg, this.workerHost, { ...DEFAULT_WORKER_TIMINGS, ...this.opts.workerTimings }, appsDataRoot(this.stateDirPath));
      this.workers.set(cfg.id, w);
      w.start();
    }
    return { ok: errors.length === 0, errors };
  }

  private applyRelayOptIn(cfg: WorkerConfig): void {
    if (!this.apps.get(cfg.id)) return;
    this.apps.setOptIn(cfg.id, "relay", cfg.relay);
    // Connections that came through the relay and are no longer allowed are closed.
    if (!this.apps.routeAllowed(cfg.id, "relay")) {
      for (const c of this.openConns()) if (c.device?.app === cfg.id && c.route === "relay") c.close(1008, "policy_lan_only");
    }
    for (const c of this.openConns()) if (c.device?.app === cfg.id && c.route === "lan") c.send({ t: "relay", url: this.state.relayUrl ?? null });
  }

  private connInfo(c: WatchConnection): Json {
    return {
      conn: c.connId,
      deviceId: c.deviceId,
      deviceName: c.deviceName,
      scopes: c.device?.scopes ?? [],
      proto: c.negotiated?.proto ?? null,
      features: c.negotiated?.features ?? [],
      client: c.negotiated?.client ?? null,
      route: c.route,
    };
  }

  private deviceInfo(d: PairedDevice): Json {
    const online = this.openConns().filter((c) => c.deviceId === d.deviceId).map((c) => c.connId);
    return { deviceId: d.deviceId, deviceName: d.deviceName, scopes: d.scopes, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt, conns: online };
  }

  /** Everything a worker may ask of the hub, each call already pinned to the worker's own app. */
  private readonly workerHost = {
    hub: () => ({ version: HUB_VERSION, features: [...HUB_FEATURES] }),
    registerApp: (def: AppDefinition): string | null => {
      if (this.appHandlers.has(def.id)) return "an in-process app already uses this id";
      try {
        this.apps.register(def);
      } catch (e) {
        return (e as Error).message;
      }
      const cfg = this.workers.get(def.id)?.cfg;
      if (cfg) this.apps.setOptIn(def.id, "relay", cfg.relay);
      return null;
    },
    workerDown: (appId: string) => log.info(`Worker ${appId} is down; its devices get app_unavailable until it is back`),
    workerUp: (appId: string) => {
      const w = this.workers.get(appId);
      for (const c of this.openConns()) if (c.device?.app === appId && c.negotiated) w?.notify("app.connected", this.connInfo(c));
    },
    relayOptedIn: (appId: string) => this.apps.relayAllowed(appId),
    devices: (appId: string) => this.state.devices.filter((d) => d.app === appId).map((d) => this.deviceInfo(d)),
    send: (appId: string, p: Record<string, unknown>) => this.workerSend(appId, p),
    close: (appId: string, p: Record<string, unknown>) => {
      let closed = 0;
      for (const c of this.workerTargets(appId, p)) {
        c.close(typeof p.code === "number" && p.code >= 4000 && p.code < 5000 ? p.code : 1000, "closed by app");
        closed++;
      }
      return { closed };
    },
  };

  /** Connections of [appId] a worker call addresses: one `conn`, every conn of one `deviceId`, or `broadcast`. */
  private workerTargets(appId: string, p: Record<string, unknown>): WatchConnection[] {
    const mine = this.openConns().filter((c) => c.device?.app === appId && c.negotiated);
    if (typeof p.conn === "string") {
      const c = mine.find((x) => x.connId === p.conn);
      if (!c) throw new RpcCallError(RPC.NOT_CONNECTED, "No such connection of this app");
      return [c];
    }
    if (typeof p.deviceId === "string") {
      if (!this.state.devices.some((d) => d.deviceId === p.deviceId && d.app === appId)) throw new RpcCallError(RPC.FORBIDDEN, "Not a device of this app");
      return mine.filter((c) => c.deviceId === p.deviceId);
    }
    if (p.broadcast === true) return mine;
    throw new RpcCallError(RPC.INVALID_PARAMS, "Give conn, deviceId or broadcast: true");
  }

  /** Types a worker may never send: they belong to the hub core. */
  private static readonly WORKER_FORBIDDEN = new Set(["paired", "relay", "hub.welcome", "device.unpaired", "pong", "revoked"]);

  private workerSend(appId: string, p: Record<string, unknown>): { delivered: number } {
    const m = p.message as Json;
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.t !== "string") throw new RpcCallError(RPC.INVALID_PARAMS, "message must be an object with a string t");
    if (Bridge.WORKER_FORBIDDEN.has(m.t)) throw new RpcCallError(RPC.FORBIDDEN, `${m.t} is reserved for the hub`);
    if (Buffer.byteLength(JSON.stringify(m)) > 512 * 1024 - 1024) throw new RpcCallError(RPC.INVALID_PARAMS, "message too large (max about 511 KB)");
    const targets = this.workerTargets(appId, p);
    let delivered = 0;
    for (const c of targets) {
      const g = this.apps.checkOutbound(c.device, m.t);
      if (!g.ok) {
        if (typeof p.conn === "string") throw new RpcCallError(RPC.FORBIDDEN, g.message);
        continue;
      }
      if (!this.mayDeliver(c, m)) continue;
      c.send(m);
      delivered++;
    }
    return { delivered };
  }

  /** `wristline apps` */
  appsStatus(): Json[] {
    const out: Json[] = [];
    for (const a of this.apps.list()) {
      const w = this.workers.get(a.id);
      out.push({
        id: a.id,
        kind: a.id === WRISTLINE_APP_ID ? "built-in" : this.appHandlers.has(a.id) ? "in-process" : "worker",
        proto: a.proto,
        scopes: Object.keys(a.scopes),
        routes: this.apps.routes(a.id),
        devices: this.state.devices.filter((d) => d.app === a.id).length,
        connected: this.openConns().filter((c) => c.device?.app === a.id).length,
        ...(w ? { worker: w.status() } : {}),
      });
    }
    for (const [id, w] of this.workers) if (!this.apps.get(id)) out.push({ id, kind: "worker", worker: w.status(), devices: this.state.devices.filter((d) => d.app === id).length });
    return out;
  }

  async restartWorker(id: unknown): Promise<Json> {
    const w = typeof id === "string" ? this.workers.get(id) : undefined;
    if (!w) return { ok: false, message: "No such worker app" };
    await w.restart();
    return { ok: true, worker: w.status() };
  }

  // ---------------------------------------------------------------- pairing (driven by the CLI)

  /**
   * Opens the pairing window for [opts.app] (default Wristline). Devices of other apps pair with a
   * QR code by default; Wristline watches type a code unless [opts.qr] is set.
   */
  openPairWindow(opts: { app?: unknown; qr?: unknown; typedCode?: unknown } = {}): Json {
    const app = typeof opts.app === "string" && opts.app ? opts.app : WRISTLINE_APP_ID;
    const def = this.apps.get(app);
    if (!def) {
      const known = this.apps.list().map((a) => a.id).join(", ");
      return { ok: false, reason: "unknown_app", message: `No app "${app.slice(0, 40)}" is set up on this Mac. Known: ${known}` };
    }
    const w0 = this.pair;
    if (w0 && Date.now() < w0.expiresAt) {
      if (w0.app !== app) return { ok: false, reason: "busy", message: `A pairing window for ${w0.app} is already open. Close it first.` };
      return { ok: true, expiresAt: w0.expiresAt, alreadyOpen: true, app, scopes: w0.scopes, qr: w0.qrSecret ? this.qrUri(w0) : null, typedCode: w0.typedCode };
    }
    const useQr = opts.qr === undefined ? app !== WRISTLINE_APP_ID : opts.qr === true;
    const expiresAt = Date.now() + PAIR_WINDOW_MS;
    const timer = setTimeout(() => this.closePairWindow("expired"), PAIR_WINDOW_MS);
    timer.unref?.();
    const scopes = this.apps.defaultScopes(app)!;
    // A QR window takes only the 128-bit QR secret unless the owner asked for the typed code too.
    const typedCode = !useQr || opts.typedCode === true;
    this.pair = { expiresAt, wrong: 0, pending: null, timer, app, scopes, qrSecret: useQr ? newQrSecret() : null, typedCode };
    this.lastPaired = null;
    log.info(`Pairing window open for 5 minutes (${app}${useQr ? (typedCode ? ", QR code or typed code" : ", QR code only") : ""})`);
    return { ok: true, expiresAt, alreadyOpen: false, app, scopes, qr: useQr ? this.qrUri(this.pair) : null, typedCode };
  }

  private qrUri(w: PairWindow): string {
    return pairingUri({ bridgeId: this.state.bridgeId, addrs: lanAddresses(this.wsPort), secret: w.qrSecret!, expiresAt: w.expiresAt });
  }

  /** Who paired in the window that just closed (polled by `wristline pair` during QR pairing). */
  private lastPaired: { deviceId: string; deviceName: string; app: string } | null = null;

  private finishPairing(conn: WatchConnection): void {
    this.lastPaired = { deviceId: conn.deviceId!, deviceName: conn.deviceName, app: conn.device?.app ?? WRISTLINE_APP_ID };
    this.closePairWindow("paired");
  }

  closePairWindow(reason: string): void {
    const w = this.pair;
    if (!w) return;
    this.pair = null;
    clearTimeout(w.timer);
    w.pending?.pairWindowClosed();
    log.info(`Pairing window closed (${reason})`);
  }

  pairState(): Json {
    const w = this.pair;
    if (!w || Date.now() >= w.expiresAt) return { open: false, paired: this.lastPaired };
    return {
      open: true,
      app: w.app,
      qr: !!w.qrSecret,
      typedCode: w.typedCode,
      expiresAt: w.expiresAt,
      attemptsLeft: MAX_WRONG_CODES - w.wrong,
      waiting: w.pending ? { deviceName: w.pending.deviceName, ip: w.pending.ip } : null,
    };
  }

  async pairAttempt(code: unknown): Promise<Json> {
    const w = this.pair;
    if (!w || Date.now() >= w.expiresAt) return { ok: false, reason: "not_pairing", message: "The pairing window is closed. Run `wristline pair` again." };
    const digits = typeof code === "string" ? code.replace(/[\s-]/g, "") : "";
    if (!/^\d{8}$/.test(digits)) return { ok: false, reason: "format", message: "The code is 8 digits." };
    if (!w.typedCode)
      return {
        ok: false,
        reason: "qr_only",
        message: `This pairing window takes only the QR code. To allow a typed code too, run \`wristline pair --app ${w.app} --code-too\`.`,
      };
    if (!w.pending) return { ok: false, reason: "no_watch", message: "No watch is waiting yet. Open Wristline, pick this Mac, then type the code it shows." };
    const conn = w.pending;
    const r: PairResult = await conn.tryPairingCode(digits);
    if (r === "ok") {
      this.finishPairing(conn);
      return { ok: true, deviceId: conn.deviceId, deviceName: conn.deviceName, app: conn.device?.app };
    }
    if (r === "no_confirm" || r === "gone") {
      if (this.pair?.pending === conn) this.pair.pending = null;
      return { ok: false, reason: "no_watch", message: "The watch disconnected. Pick this Mac on the watch again." };
    }
    const left = this.countWrongAttempt(w, conn);
    if (left <= 0) return { ok: false, reason: "locked", attemptsLeft: 0, message: "Wrong code 3 times; pairing window closed. Run `wristline pair` again." };
    return { ok: false, reason: "bad_code", attemptsLeft: left, message: `Wrong code. The watch will show a new code; ${left} attempt${left === 1 ? "" : "s"} left.` };
  }

  /** A wrong typed code or QR confirm: frees the slot, and closes the window at MAX_WRONG_CODES. Returns attempts left. */
  private countWrongAttempt(w: PairWindow, conn: WatchConnection): number {
    w.wrong += 1;
    if (w.pending === conn) w.pending = null;
    const left = MAX_WRONG_CODES - w.wrong;
    if (left <= 0 && this.pair === w) this.closePairWindow("too many wrong codes");
    return left;
  }

  // ---------------------------------------------------------------- devices

  listDevices(): Json[] {
    const online = new Set(this.openConns().map((c) => c.deviceId));
    return this.state.devices.map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      app: d.app,
      scopes: d.scopes,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      stale: isStale(d),
      connected: online.has(d.deviceId),
    }));
  }

  /** `wristline unpair <id>` / `wristline devices revoke <id>` on the Mac. */
  unpair(deviceId: unknown): boolean {
    return typeof deviceId === "string" && this.removeDevice(deviceId, "removed on the Mac");
  }

  /** Forget a device everywhere: state file, relay host keys, open connections. */
  private removeDevice(deviceId: string, why: string, closeCode = 1008): boolean {
    const dev = this.findDevice(deviceId);
    if (!dev) return false;
    this.state.devices = this.state.devices.filter((d) => d.deviceId !== deviceId);
    saveState(this.state, this.stateDirPath);
    this.relay?.updateKeys();
    log.info(`Forgot "${dev.deviceName}" (${dev.app}, ${deviceId}): ${why}`);
    this.workers.get(dev.app)?.notify("app.deviceRemoved", { deviceId });
    for (const c of [...this.conns]) if (c.deviceId === deviceId) c.close(closeCode, "unpaired");
    return true;
  }

  private warnStaleDevices(): void {
    for (const d of this.state.devices) {
      if (!isStale(d)) continue;
      const days = Math.floor((Date.now() - (d.lastSeenAt ?? d.pairedAt)) / 86_400_000);
      log.warn(`"${d.deviceName}" (${d.app}) hasn't connected for ${days} days. If it's lost or gone: wristline devices revoke ${d.deviceId}`);
    }
  }

  async status(): Promise<Json> {
    return {
      bridgeId: this.state.bridgeId,
      name: this.name,
      wsPort: this.wsPort,
      hookPort: this.hookPort,
      uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
      sdk: this.sdk.available,
      deepgramKey: !!(await getDeepgramKey()),
      pairing: this.pairState(),
      watches: this.openConns().map((c) => ({
        deviceId: c.deviceId,
        deviceName: c.deviceName,
        app: c.device?.app ?? null,
        proto: c.negotiated?.proto ?? null,
        client: c.negotiated?.client ?? null,
        ip: c.ip,
        connectedAt: c.connectedAt,
      })),
      pendingPermissions: this.permissions.list().length,
      sessions: this.store.list(),
      accounts: this.accounts.view(),
      relay: this.relayStatus(),
    };
  }

  // ---------------------------------------------------------------- localhost HTTP

  private listenHttp(): Promise<void> {
    const server = http.createServer((req, res) => void this.onHttp(req, res));
    server.requestTimeout = 0; // permission hooks hold requests open
    server.headersTimeout = 10_000;
    this.http = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      // Loopback only, always.
      server.listen(this.opts.hookPort ?? defaultHookPort(), "127.0.0.1", () => {
        server.off("error", reject);
        this.hookPort = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  private async onHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (code: number, body: Json) => {
      if (res.writableEnded) return;
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    // Browsers always send Origin on cross-site requests; tools and our CLI never do.
    if (req.headers.origin) return send(403, { error: "forbidden" });
    const tok = String(req.headers["x-claude-watch-token"] ?? "");
    const a = Buffer.from(tok);
    const b = Buffer.from(this.token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return send(401, { error: "bad token" });

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let body: Json = {};
    if (req.method === "POST") {
      try {
        body = await readJson(req, 8 * 1024 * 1024);
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
    }
    try {
      switch (`${req.method} ${url.pathname}`) {
        case "POST /hook": {
          const onGone = (fn: () => void) => {
            res.on("close", () => {
              if (!res.writableEnded) fn();
            });
          };
          const pending = this.handleHook(body, onGone);
          if (!pending) return send(200, {});
          return send(200, await pending);
        }
        case "POST /statusline":
          return send(200, this.accounts.onStatusline(body));
        case "GET /control/accounts":
          return send(200, this.accounts.view());
        case "POST /control/accounts/switch":
          return send(200, await this.accounts.switchTo(body.accountId, body.move));
        case "POST /control/accounts/changed":
          this.accounts.tick();
          return send(200, { ok: true });
        case "GET /control/status":
          return send(200, await this.status());
        case "POST /control/pair/open":
          return send(200, this.openPairWindow(body));
        case "GET /control/pair/state":
          return send(200, this.pairState());
        case "POST /control/pair/attempt":
          return send(200, await this.pairAttempt(body.code));
        case "POST /control/pair/close":
          this.closePairWindow("cancelled");
          return send(200, { ok: true });
        case "GET /control/private":
          return send(200, { ...loadPrivate(this.stateDirPath), builtIn: [appsDataRoot(this.stateDirPath)] });
        case "POST /control/private/reload":
          return send(200, this.reloadPrivate());
        case "GET /control/apps":
          return send(200, { apps: this.appsStatus() });
        case "POST /control/apps/reload":
          return send(200, this.reloadWorkers());
        case "POST /control/apps/restart":
          return send(200, await this.restartWorker(body.id));
        case "GET /control/devices":
          return send(200, { devices: this.listDevices() });
        case "GET /control/relay":
          return send(200, this.relayStatus());
        case "POST /control/relay":
          return send(200, this.setRelay(body.url));
        case "POST /control/unpair":
          return send(200, { ok: this.unpair(body.deviceId) });
        default:
          return send(404, { error: "not found" });
      }
    } catch (e) {
      log.error("request failed:", (e as Error).message);
      return send(500, { error: "internal error" });
    }
  }
}

function readJson(req: http.IncomingMessage, limit: number): Promise<Json> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!n) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" ? v : {});
      } catch {
        reject(new Error("bad json"));
      }
    });
    req.on("error", reject);
  });
}

/** pid and up to `depth` parent pids. */
async function ancestors(pid: number, depth: number): Promise<number[]> {
  const out = [pid];
  let cur = pid;
  for (let i = 0; i < depth; i++) {
    const r = await run("ps", ["-o", "ppid=", "-p", String(cur)]);
    const pp = Number(r.stdout.trim());
    if (r.code !== 0 || !Number.isInteger(pp) || pp <= 1) break;
    out.push(pp);
    cur = pp;
  }
  return out;
}

function insightMsg(sessionId: string, ins: Insight | undefined, pending: boolean): Json {
  return { t: "session.insight", sessionId, summary: ins?.summary ?? "", replies: ins?.replies ?? [], pending };
}

function paneRef(rec: SessionRecord): PaneRef | null {
  return rec.tmuxPane ? { pane: rec.tmuxPane, socket: rec.tmuxSocket } : null;
}
