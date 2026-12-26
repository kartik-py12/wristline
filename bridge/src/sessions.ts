/**
 * In-memory session registry: the Session and Event shapes from PROTOCOL.md section 4.
 */
import { EventEmitter } from "node:events";
import path from "node:path";

export type SessionStatus = "working" | "needs_permission" | "waiting_input" | "idle" | "ended";
export type TodoStatus = "completed" | "in_progress" | "pending";
export interface Todo {
  content: string;
  status: TodoStatus;
}

export interface Session {
  id: string;
  name: string;
  cwd: string;
  branch: string | null;
  status: SessionStatus;
  startedAt: number;
  lastActivityAt: number;
  activity: string;
  lastMessage: string;
  todos: Todo[];
  pendingPermissionId: string | null;
  controllable: { tmux: boolean; sdk: boolean; terminal: boolean; agent: boolean };
  model: string | null;
  /** A Claude Code process still has this session open (so idle means "paused", not "done"). */
  open: boolean;
  /** Id of the Claude account it runs on (accounts.ts), null until a hook says. */
  account: string | null;
  /** The last turn was stopped by a usage limit. */
  limited: boolean;
}

export type EventKind =
  | "user_prompt"
  | "assistant_text"
  | "tool_use"
  | "tool_result"
  | "permission"
  | "todos"
  | "status"
  | "notification"
  | "stop"
  | "error";

export interface WatchEvent {
  ts: number;
  kind: EventKind;
  text: string;
  tool?: string;
  ok?: boolean;
}

/** Per-session bookkeeping the watch never sees. */
export interface SessionRecord {
  session: Session;
  events: WatchEvent[];
  transcriptPath: string | null;
  tmuxPane: string | null;
  tmuxSocket: string | null;
  tmuxAlive: boolean;
  hookSeen: boolean;
  customName: boolean;
  /** Task-tool todo list keyed by task id, in insertion order. */
  taskTodos: Map<string, Todo>;
  nextTaskNum: number;
  toolNames: Map<string, string>;
  toolInputs: Map<string, Record<string, unknown>>;
  sdkRunning: boolean;
  /** Pid of a running Claude Code process that has this session open (not one the bridge started). */
  livePid: number | null;
  /** tty of that process when it runs in a Terminal.app tab (prompts can be typed there). */
  terminalTty: string | null;
  /** Short id when this is a Claude Code background session (`claude attach <id>`). */
  agentId: string | null;
}

const MAX_EVENTS = 200;
export const SNAPSHOT_EVENTS = 50;

export class SessionStore extends EventEmitter {
  private recs = new Map<string, SessionRecord>();
  private pending = new Map<string, NodeJS.Timeout>();
  sdkAvailable = false;

  constructor(private coalesceMs = 150, private maxEvents = MAX_EVENTS) {
    super();
  }

  get(id: string): SessionRecord | undefined {
    return this.recs.get(id);
  }

  all(): SessionRecord[] {
    return [...this.recs.values()];
  }

  list(): Session[] {
    return this.all()
      .map((r) => r.session)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  /** Get or create a record. New records start idle. */
  ensure(id: string, init: { cwd?: string; ts?: number } = {}): SessionRecord {
    let rec = this.recs.get(id);
    if (rec) {
      if (init.cwd && !rec.session.cwd) this.setCwd(rec, init.cwd);
      return rec;
    }
    const now = Math.floor(init.ts ?? Date.now()); // epoch ms must be integers (the watch parses them as Long)
    rec = {
      session: {
        id,
        name: init.cwd ? path.basename(init.cwd) : id.slice(0, 8),
        cwd: init.cwd ?? "",
        branch: null,
        status: "idle",
        startedAt: now,
        lastActivityAt: now,
        activity: "",
        lastMessage: "",
        todos: [],
        pendingPermissionId: null,
        controllable: { tmux: false, sdk: false, terminal: false, agent: false },
        model: null,
        open: false,
        account: null,
        limited: false,
      },
      events: [],
      transcriptPath: null,
      tmuxPane: null,
      tmuxSocket: null,
      tmuxAlive: false,
      hookSeen: false,
      customName: false,
      taskTodos: new Map(),
      nextTaskNum: 1,
      toolNames: new Map(),
      toolInputs: new Map(),
      sdkRunning: false,
      livePid: null,
      terminalTty: null,
      agentId: null,
    };
    this.recs.set(id, rec);
    this.refreshControllable(rec);
    this.touch(id);
    return rec;
  }

  /**
   * The session's folder is where it started. Later transcript lines and hooks carry the folder of
   * the last command (`cd` inside Bash), which renamed sessions on the watch as Claude moved around.
   */
  setCwd(rec: SessionRecord, cwd: string): void {
    if (!cwd || rec.session.cwd) return;
    rec.session.cwd = cwd;
    if (!rec.customName) rec.session.name = path.basename(cwd) || cwd;
  }

  setName(rec: SessionRecord, name: string): void {
    const n = name.trim().slice(0, 60);
    if (!n) return;
    rec.customName = true;
    rec.session.name = n;
  }

  refreshControllable(rec: SessionRecord): void {
    const s = rec.session;
    const tmux = !!rec.tmuxPane && rec.tmuxAlive;
    s.controllable = {
      tmux,
      sdk: this.sdkAvailable && !rec.sdkRunning && !rec.livePid && (s.status === "idle" || s.status === "ended"),
      terminal: !tmux && !!rec.livePid && !!rec.terminalTty,
      agent: !tmux && !rec.terminalTty && !!rec.agentId,
    };
  }

  /** Apply a patch and schedule a coalesced session.updated. */
  patch(id: string, p: Partial<Session>): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    Object.assign(rec.session, p);
    this.refreshControllable(rec);
    this.touch(id);
  }

  /** Schedule session.updated for this session (coalesced). */
  touch(id: string): void {
    if (this.pending.has(id)) return;
    const t = setTimeout(() => {
      this.pending.delete(id);
      const rec = this.recs.get(id);
      if (rec) this.emit("updated", rec.session);
    }, this.coalesceMs);
    t.unref?.();
    this.pending.set(id, t);
  }

  addEvent(id: string, ev: WatchEvent, opts: { silent?: boolean } = {}): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    ev.text = ev.text.length > 500 ? ev.text.slice(0, 499) + "…" : ev.text;
    rec.events.push(ev);
    if (rec.events.length > this.maxEvents) rec.events.splice(0, rec.events.length - this.maxEvents);
    if (!opts.silent) this.emit("event", id, ev);
  }

  snapshotEvents(id: string): WatchEvent[] {
    const rec = this.recs.get(id);
    if (!rec) return [];
    return rec.events.slice(-SNAPSHOT_EVENTS);
  }

  remove(id: string): void {
    if (!this.recs.delete(id)) return;
    const t = this.pending.get(id);
    if (t) clearTimeout(t);
    this.pending.delete(id);
    this.emit("removed", id);
  }

  close(): void {
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }
}

export function todosFromTasks(rec: SessionRecord): Todo[] {
  return [...rec.taskTodos.values()].map((t) => ({ content: t.content, status: t.status }));
}

export function todoSummary(todos: Todo[]): string {
  if (!todos.length) return "Todo list cleared";
  const done = todos.filter((t) => t.status === "completed").length;
  const cur = todos.find((t) => t.status === "in_progress");
  return `${done}/${todos.length} done${cur ? ` · Now: ${cur.content}` : ""}`;
}

export function normTodoStatus(s: unknown): TodoStatus {
  return s === "completed" || s === "in_progress" ? s : "pending";
}
