/**
 * Deepgram streaming STT proxy. The API key never leaves the Mac.
 */
import WebSocket from "ws";
import { run } from "./exec.js";
import { log } from "./log.js";

const DEFAULT_URL = "wss://api.deepgram.com/v1/listen";
const MAX_STREAM_MS = 3 * 60_000;
const MAX_BUFFERED_CHUNKS = 200;

let cachedKey: string | null | undefined;

/** DEEPGRAM_API_KEY env, else macOS Keychain item "claude-watch-deepgram". Never logged. */
export async function getDeepgramKey(): Promise<string | null> {
  if (process.env.DEEPGRAM_API_KEY) return process.env.DEEPGRAM_API_KEY.trim();
  if (cachedKey !== undefined) return cachedKey;
  if (process.platform !== "darwin") return (cachedKey = null);
  const item = process.env.CLAUDE_WATCH_KEYCHAIN_ITEM || "claude-watch-deepgram";
  const r = await run("security", ["find-generic-password", "-s", item, "-w"], { timeoutMs: 5000 });
  const key = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  if (key) cachedKey = key; // a missing key is looked up again next time, so adding one needs no restart
  return key;
}

export function clearKeyCache(): void {
  cachedKey = undefined;
}

export const NO_KEY_ERROR =
  "No Deepgram key on your Mac yet. Run `claude-watch status` there for how to add one.";

export interface SttCallbacks {
  result(text: string, isFinal: boolean): void;
  end(): void;
}

/**
 * One stt stream. Results are sent as a running transcript: `text` is everything heard so far
 * (finalized segments + current interim), so the watch can simply replace what it shows.
 * The last stt.result (isFinal:true) carries the full final text, then stt.end.
 */
export class SttStream {
  private ws: WebSocket | null = null;
  private queue: Buffer[] = [];
  private finals: string[] = [];
  private interim = "";
  private ended = false;
  private stopping = false;
  private killTimer: NodeJS.Timeout;

  constructor(private key: string, private cb: SttCallbacks, private language?: string) {
    this.killTimer = setTimeout(() => this.stop(), MAX_STREAM_MS);
    this.killTimer.unref?.();
  }

  /** Resolves once Deepgram accepted the socket; rejects with a readable error. */
  open(): Promise<void> {
    const base = process.env.CLAUDE_WATCH_DEEPGRAM_URL || DEFAULT_URL;
    const q = new URLSearchParams({
      model: "nova-3",
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      interim_results: "true",
      smart_format: "true",
    });
    if (this.language && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(this.language)) q.set("language", this.language);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base}?${q.toString()}`, { headers: { Authorization: `Token ${this.key}` }, handshakeTimeout: 8000 });
      this.ws = ws;
      let opened = false;
      ws.on("open", () => {
        opened = true;
        for (const c of this.queue) ws.send(c);
        this.queue = [];
        if (this.stopping) this.sendClose();
        resolve();
      });
      ws.on("unexpected-response", (_req, res) => {
        reject(new Error(res.statusCode === 401 || res.statusCode === 403 ? "Deepgram rejected the API key" : `Deepgram HTTP ${res.statusCode}`));
        ws.terminate();
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        this.onMessage(data.toString());
      });
      ws.on("error", (e) => {
        if (!opened) reject(new Error(`Cannot reach Deepgram: ${e.message}`));
        else log.warn("deepgram socket error", e.message);
      });
      ws.on("close", () => this.finish());
    });
  }

  private onMessage(raw: string): void {
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type !== "Results") return;
    const t = String(m.channel?.alternatives?.[0]?.transcript ?? "").trim();
    if (m.is_final) {
      if (t) this.finals.push(t);
      this.interim = "";
    } else {
      this.interim = t;
    }
    const text = this.currentText();
    if (text && !this.ended) this.cb.result(text, false);
  }

  private currentText(): string {
    return [...this.finals, this.interim].filter(Boolean).join(" ").trim();
  }

  audio(chunk: Buffer): void {
    if (this.ended || this.stopping) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(chunk);
    else if (this.queue.length < MAX_BUFFERED_CHUNKS) this.queue.push(chunk);
  }

  private sendClose(): void {
    try {
      this.ws?.send(JSON.stringify({ type: "CloseStream" }));
    } catch {
      /* ignore */
    }
  }

  /** Flush: Deepgram sends remaining results and closes; we then emit the final result and stt.end. */
  stop(): void {
    if (this.stopping || this.ended) return;
    this.stopping = true;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.sendClose();
    const t = setTimeout(() => {
      this.ws?.terminate();
      this.finish();
    }, 5000);
    t.unref?.();
  }

  /** Drop without results (watch disconnected). */
  abort(): void {
    this.ended = true;
    clearTimeout(this.killTimer);
    this.ws?.terminate();
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.killTimer);
    this.cb.result(this.currentText(), true);
    this.cb.end();
  }
}
