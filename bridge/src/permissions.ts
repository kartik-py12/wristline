/**
 * Pending permission requests, answered from the watch (or resolved by timeout / the terminal).
 */
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { describePermission } from "./text.js";

export type Decision = "allow" | "deny";
export type ResolvedDecision = Decision | "timeout";
export type ResolvedBy = "watch" | "terminal" | "timeout";

export interface PermissionRequestMsg {
  t: "permission.request";
  requestId: string;
  sessionId: string;
  sessionName: string;
  tool: string;
  summary: string;
  detail: string;
  expiresAt: number;
}

export interface PermissionOutcome {
  decision: ResolvedDecision | "cancelled";
  message?: string;
}

interface Pending {
  msg: PermissionRequestMsg;
  resolve: (o: PermissionOutcome) => void;
  timer: NodeJS.Timeout;
}

interface TerminalGuess {
  requestId: string;
  tool: string;
  timer: NodeJS.Timeout;
}

export class PermissionManager extends EventEmitter {
  private pendingById = new Map<string, Pending>();
  private terminalGuess = new Map<string, TerminalGuess>(); // by sessionId

  create(opts: { sessionId: string; sessionName: string; tool: string; input: Record<string, unknown>; timeoutMs: number }): {
    msg: PermissionRequestMsg;
    outcome: Promise<PermissionOutcome>;
  } {
    const { summary, detail } = describePermission(opts.tool, opts.input);
    const msg: PermissionRequestMsg = {
      t: "permission.request",
      requestId: crypto.randomUUID(),
      sessionId: opts.sessionId,
      sessionName: opts.sessionName,
      tool: opts.tool,
      summary,
      detail,
      expiresAt: Date.now() + opts.timeoutMs,
    };
    const outcome = new Promise<PermissionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingById.delete(msg.requestId)) return;
        resolve({ decision: "timeout" });
        this.emit("resolved", { requestId: msg.requestId, sessionId: msg.sessionId, decision: "timeout", by: "timeout" });
      }, opts.timeoutMs);
      timer.unref?.();
      this.pendingById.set(msg.requestId, { msg, resolve, timer });
    });
    this.emit("request", msg);
    return { msg, outcome };
  }

  get(requestId: string): PermissionRequestMsg | undefined {
    return this.pendingById.get(requestId)?.msg;
  }

  list(): PermissionRequestMsg[] {
    return [...this.pendingById.values()].map((p) => p.msg);
  }

  /** Answer from the watch. Returns false if unknown or already resolved. */
  respond(requestId: string, decision: Decision, message?: string): boolean {
    const p = this.pendingById.get(requestId);
    if (!p) return false;
    this.pendingById.delete(requestId);
    clearTimeout(p.timer);
    p.resolve({ decision, message });
    this.emit("resolved", { requestId, sessionId: p.msg.sessionId, decision, by: "watch" });
    return true;
  }

  /**
   * The hook process went away before an answer (the user answered in the terminal, or Claude Code
   * cancelled it). The outcome is inferred from the session's next hook event.
   */
  terminalTookOver(requestId: string): void {
    const p = this.pendingById.get(requestId);
    if (!p) return;
    this.pendingById.delete(requestId);
    clearTimeout(p.timer);
    p.resolve({ decision: "cancelled" });
    const sid = p.msg.sessionId;
    const prev = this.terminalGuess.get(sid);
    if (prev) this.finishGuess(sid, "deny");
    const timer = setTimeout(() => this.finishGuess(sid, "deny"), 30_000);
    timer.unref?.();
    this.terminalGuess.set(sid, { requestId, tool: p.msg.tool, timer });
  }

  /** Feed every hook event here so a terminal-resolved request can be reported as allow/deny. */
  observeHook(sessionId: string, event: string, toolName?: string): void {
    const g = this.terminalGuess.get(sessionId);
    if (!g) return;
    if ((event === "PostToolUse" || event === "PostToolUseFailure") && toolName === g.tool) this.finishGuess(sessionId, "allow");
    else if (event !== "PermissionRequest" && event !== "Notification") this.finishGuess(sessionId, "deny");
  }

  private finishGuess(sessionId: string, decision: Decision): void {
    const g = this.terminalGuess.get(sessionId);
    if (!g) return;
    clearTimeout(g.timer);
    this.terminalGuess.delete(sessionId);
    this.emit("resolved", { requestId: g.requestId, sessionId, decision, by: "terminal" });
  }

  close(): void {
    for (const p of this.pendingById.values()) {
      clearTimeout(p.timer);
      p.resolve({ decision: "cancelled" });
    }
    this.pendingById.clear();
    for (const g of this.terminalGuess.values()) clearTimeout(g.timer);
    this.terminalGuess.clear();
  }
}
