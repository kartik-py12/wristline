/**
 * Client for the bridge's localhost port (used by the CLI and the hook command).
 */
import http from "node:http";
import { hookPort } from "./config.js";
import { readControlToken } from "./state.js";

export class BridgeDown extends Error {}

export function request(
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
  opts: { timeoutMs?: number; port?: number; token?: string | null } = {},
): Promise<any> {
  const token = opts.token !== undefined ? opts.token : readControlToken();
  if (!token) return Promise.reject(new BridgeDown("bridge is not running (no control token)"));
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port ?? hookPort(),
        method,
        path: pathname,
        headers: {
          "x-claude-watch-token": token,
          ...(data ? { "content-type": "application/json", "content-length": data.length } : {}),
        },
        timeout: opts.timeoutMs ?? 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode === 401) return reject(new BridgeDown("bridge rejected the control token (is another bridge running?)"));
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch {
            reject(new Error(`bad response from bridge (${res.statusCode})`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ECONNREFUSED" || e.code === "ECONNRESET") reject(new BridgeDown("bridge is not running"));
      else reject(e);
    });
    if (data) req.write(data);
    req.end();
  });
}
