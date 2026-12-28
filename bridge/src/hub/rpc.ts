/**
 * JSON-RPC 2.0 over newline-delimited JSON (one object per line), used between the hub and its
 * worker processes over the worker's stdin/stdout (docs/HUB-WORKER-API.md).
 */
import type { Readable, Writable } from "node:stream";

/** Longest line either side accepts (a device message is at most 512 KB, plus the envelope). */
export const MAX_LINE_BYTES = 1024 * 1024;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcCallError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** JSON-RPC error codes. -32xxx are the spec's; -320xx are ours. */
export const RPC = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  NOT_REGISTERED: -32001,
  FORBIDDEN: -32002,
  NOT_CONNECTED: -32003,
  TIMEOUT: -32004,
} as const;

type Handler = (params: any) => unknown | Promise<unknown>;

export class RpcPeer {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buf = "";
  private closed = false;

  constructor(
    private input: Readable,
    private output: Writable,
    /** Called for every request or notification from the other side. Throw RpcCallError to answer an error. */
    private handle: (method: string, params: any, isRequest: boolean) => unknown | Promise<unknown>,
    private onProtocolError: (why: string) => void = () => undefined,
  ) {
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => this.onData(String(chunk)));
    input.on("end", () => this.close());
    input.on("error", () => this.close());
    output.on?.("error", () => this.close());
  }

  /** Sends a request and resolves with its result (rejects with RpcCallError or a timeout). */
  request<T = any>(method: string, params?: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new RpcCallError(RPC.NOT_CONNECTED, "closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcCallError(RPC.TIMEOUT, `${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RpcCallError(RPC.NOT_CONNECTED, "closed"));
    }
    this.pending.clear();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private write(obj: unknown): void {
    if (this.closed) return;
    try {
      this.output.write(JSON.stringify(obj) + "\n");
    } catch {
      this.close();
    }
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buf += chunk;
    if (this.buf.length > MAX_LINE_BYTES && !this.buf.includes("\n")) {
      this.onProtocolError("line too long");
      this.buf = "";
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      if (line.length > MAX_LINE_BYTES) {
        this.onProtocolError("line too long");
        continue;
      }
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        this.onProtocolError("bad JSON");
        this.write({ jsonrpc: "2.0", id: null, error: { code: RPC.PARSE, message: "Parse error" } });
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any): void {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      this.onProtocolError("not JSON-RPC 2.0");
      return;
    }
    // A response to one of our requests.
    if (typeof msg.method !== "string") {
      const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcCallError(Number(msg.error.code) || RPC.INTERNAL, String(msg.error.message ?? "error"), msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    Promise.resolve()
      .then(() => this.handle(msg.method, msg.params ?? {}, isRequest))
      .then(
        (result) => {
          if (isRequest) this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
        },
        (e: unknown) => {
          if (!isRequest) return;
          const err: RpcError =
            e instanceof RpcCallError ? { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } : { code: RPC.INTERNAL, message: "Internal error" };
          this.write({ jsonrpc: "2.0", id: msg.id, error: err });
        },
      );
  }
}

export type { Handler };
