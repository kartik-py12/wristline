/**
 * Claude Code transcript (JSONL) mapping and tailing.
 *
 * The transcript format is not a documented API; this reads it defensively. Known line shapes:
 *   {type:"user", message:{role:"user", content: string | [{type:"text"},{type:"tool_result",tool_use_id,content,is_error}]},
 *    toolUseResult?, isMeta?, isSidechain?, timestamp, cwd, gitBranch, sessionId}
 *   {type:"assistant", message:{model, content:[{type:"text"},{type:"tool_use",id,name,input},{type:"thinking"}], stop_reason}, ...}
 *   {type:"custom-title", customTitle}, {type:"summary"}, {type:"system", ...}
 */
import fs from "node:fs";
import path from "node:path";
import { log } from "./log.js";
import {
  SessionStore,
  normTodoStatus,
  todoSummary,
  todosFromTasks,
  type SessionRecord,
  type WatchEvent,
} from "./sessions.js";
import { clip, describeTool, plainText, shortModel } from "./text.js";

const TODO_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList"]);

type J = Record<string, any>;

function flattenContent(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((x) => (x && typeof x === "object" ? (x.type === "text" ? String(x.text ?? "") : x.type === "image" ? "[image]" : "") : String(x)))
      .filter(Boolean)
      .join("\n");
  }
  if (c && typeof c === "object") return JSON.stringify(c);
  return "";
}

/** "+12 −3" from a Write/Edit toolUseResult (structuredPatch hunks, or the content of a new file). */
export function diffCounts(r: unknown): string {
  if (!r || typeof r !== "object") return "";
  const o = r as J;
  let add = 0;
  let del = 0;
  if (Array.isArray(o.structuredPatch) && o.structuredPatch.length) {
    for (const h of o.structuredPatch) {
      for (const l of Array.isArray(h?.lines) ? h.lines : []) {
        if (typeof l !== "string") continue;
        if (l.startsWith("+")) add++;
        else if (l.startsWith("-")) del++;
      }
    }
  } else if (o.type === "create" && typeof o.content === "string") {
    add = o.content ? o.content.replace(/\n$/, "").split("\n").length : 0;
  } else return "";
  return `+${add} \u2212${del}`;
}

function resultText(tool: string | undefined, content: unknown, input: Record<string, unknown> | undefined, ok: boolean, toolUseResult?: unknown): string {
  const text = flattenContent(content);
  if (ok && tool === "Read") {
    const n = text ? text.split("\n").length : 0;
    return `Read ${n} line${n === 1 ? "" : "s"}${input?.file_path ? ` of ${path.basename(String(input.file_path))}` : ""}`;
  }
  if (ok && (tool === "Edit" || tool === "MultiEdit" || tool === "Write") && input?.file_path) {
    const counts = diffCounts(toolUseResult);
    return `Updated ${path.basename(String(input.file_path))}${counts ? ` ${counts}` : ""}`;
  }
  return clip(text, 300) || (ok ? "Done" : "Failed");
}

function taskNotificationText(c: unknown): string | null {
  const t = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x === "object" && x.type === "text" ? String(x.text ?? "") : "")).join("") : "";
  return t.trimStart().startsWith("<task-notification>") ? t : null;
}

/** Turn a slash-command transcript wrapper into "/cmd args"; null if it is not one. */
function slashCommand(text: string): string | null {
  const m = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (!m) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return `${m[1].trim()}${args && args[1].trim() ? " " + args[1].trim() : ""}`;
}

function isNoiseUserText(t: string): boolean {
  return (
    t.startsWith("<local-command-stdout>") ||
    t.startsWith("<local-command-stderr>") ||
    t.startsWith("<command-message>") ||
    t.startsWith("<system-reminder>") ||
    t.startsWith("Caveat: The messages below")
  );
}

/**
 * Apply one transcript line to a session record.
 * live=false while replaying history: events are stored silently and status isn't driven.
 */
export function applyTranscriptLine(store: SessionStore, rec: SessionRecord, obj: J, live: boolean): void {
  if (!obj || typeof obj !== "object" || obj.isSidechain) return;
  const id = rec.session.id;
  const s = rec.session;
  const parsed = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
  const ts = Number.isFinite(parsed) ? parsed : Date.now();
  const silent = !live;
  const drive = live && !rec.hookSeen; // hooks own status when installed
  const emit = (ev: WatchEvent) => store.addEvent(id, ev, { silent });
  const patch: Record<string, unknown> = {};

  if (typeof obj.cwd === "string" && obj.cwd) store.setCwd(rec, obj.cwd);
  if (typeof obj.gitBranch === "string" && obj.gitBranch && obj.gitBranch !== "HEAD") patch.branch = obj.gitBranch;
  if (obj.type === "custom-title" && typeof obj.customTitle === "string") store.setName(rec, obj.customTitle);

  if (obj.type === "user" && obj.message && !obj.isMeta && (obj.origin?.kind === "task-notification" || taskNotificationText(obj.message.content))) {
    // A background task finished; Claude Code injects this as a user line. Not something the user typed.
    const raw = taskNotificationText(obj.message.content) ?? "";
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(raw)?.[1]?.trim();
    const status = /<status>([\s\S]*?)<\/status>/.exec(raw)?.[1]?.trim();
    emit({ ts, kind: "notification", text: clip(summary || `Background task ${status || "finished"}`, 500) });
  } else if (obj.type === "attachment" && obj.attachment?.type === "queued_command" && (obj.attachment.commandMode ?? "prompt") === "prompt" && typeof obj.attachment.prompt === "string") {
    // A prompt typed (or sent from the watch) while Claude was mid-turn: recorded only as an attachment.
    const raw = obj.attachment.prompt;
    if (!isNoiseUserText(raw) && !raw.startsWith("<task-notification>")) emit({ ts, kind: "user_prompt", text: clip(raw, 500) });
  } else if (obj.type === "user" && obj.message && !obj.isMeta) {
    const content = obj.message.content;
    const items: J[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const it of items) {
      if (!it || typeof it !== "object") continue;
      if (it.type === "text") {
        const raw = String(it.text ?? "");
        const cmd = slashCommand(raw);
        if (!cmd && isNoiseUserText(raw)) continue;
        if (raw.startsWith("[Request interrupted")) {
          emit({ ts, kind: "status", text: "Interrupted" });
          // No hook fires when the user presses Esc or answers "No" in the terminal, so the transcript
          // has to end the turn even when hooks are installed.
          if (live) {
            Object.assign(patch, { status: "waiting_input", activity: "Interrupted" });
            store.emit("interrupted", id, ts);
          }
          continue;
        }
        emit({ ts, kind: "user_prompt", text: clip(cmd ?? raw, 500) });
        if (drive) Object.assign(patch, { status: "working", activity: "Thinking…" });
      } else if (it.type === "image") {
        emit({ ts, kind: "user_prompt", text: "[image]" });
      } else if (it.type === "tool_result") {
        const tid = String(it.tool_use_id ?? "");
        const tool = rec.toolNames.get(tid);
        const input = rec.toolInputs.get(tid);
        const ok = !it.is_error;
        if (tool === "TaskCreate") {
          const realId = obj.toolUseResult?.task?.id ?? obj.tool_use_result?.task?.id;
          rekeyTask(rec, `pending:${tid}`, realId != null ? String(realId) : null);
          if (!ok) rec.taskTodos.delete(`pending:${tid}`);
          patch.todos = todosFromTasks(rec);
        } else if (tool && TODO_TOOLS.has(tool)) {
          // no event for todo bookkeeping results
        } else {
          emit({ ts, kind: "tool_result", tool: tool ?? "tool", ok, text: resultText(tool, it.content, input, ok, obj.toolUseResult ?? obj.tool_use_result) });
        }
        rec.toolInputs.delete(tid);
      }
    }
  } else if (obj.type === "assistant" && obj.message) {
    const msg = obj.message;
    const m = shortModel(msg.model);
    if (m) patch.model = m;
    const content: J[] = Array.isArray(msg.content) ? msg.content : [];
    let sawTool = false;
    for (const it of content) {
      if (!it || typeof it !== "object") continue;
      if (it.type === "text" && String(it.text ?? "").trim()) {
        const text = plainText(String(it.text));
        emit({ ts, kind: "assistant_text", text: clip(text, 500) });
        patch.lastMessage = clip(text, 280);
      } else if (it.type === "tool_use") {
        sawTool = true;
        const name = String(it.name ?? "tool");
        const input = (it.input && typeof it.input === "object" ? it.input : {}) as Record<string, unknown>;
        const tid = String(it.id ?? "");
        rec.toolNames.set(tid, name);
        rec.toolInputs.set(tid, input);
        if (rec.toolNames.size > 2000) {
          const first = rec.toolNames.keys().next().value;
          if (first !== undefined) rec.toolNames.delete(first);
        }
        if (applyTodoTool(rec, name, input, tid)) {
          const todos = name === "TodoWrite" ? s.todos : todosFromTasks(rec);
          patch.todos = todos;
          emit({ ts, kind: "todos", text: todoSummary(todos) });
        } else if (!TODO_TOOLS.has(name)) {
          emit({ ts, kind: "tool_use", tool: name, text: describeTool(name, input, 300) });
          if (live && !s.pendingPermissionId) patch.activity = describeTool(name, input, 60);
        }
      }
    }
    if (drive) {
      if (sawTool) patch.status = "working";
      else if (msg.stop_reason === "end_turn") Object.assign(patch, { status: "waiting_input", activity: "Waiting for you" });
    }
  } else if (obj.type === "system" && (obj.level === "error" || obj.subtype === "api_error")) {
    emit({ ts, kind: "error", text: clip(obj.content ?? obj.error ?? "Error", 500) });
  } else {
    if (Object.keys(patch).length) store.patch(id, patch as any);
    return;
  }

  if (ts > s.lastActivityAt || live) patch.lastActivityAt = Math.max(ts, s.lastActivityAt);
  if (ts < s.startedAt) patch.startedAt = ts;
  store.patch(id, patch as any);
}

/** Returns true when the tool is a todo tool that changed the list. */
function applyTodoTool(rec: SessionRecord, name: string, input: Record<string, any>, toolUseId: string): boolean {
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    rec.session.todos = input.todos
      .filter((t: any) => t && typeof t === "object")
      .map((t: any) => ({ content: clip(t.content ?? t.subject ?? "", 120), status: normTodoStatus(t.status) }));
    return true;
  }
  if (name === "TaskCreate") {
    rec.taskTodos.set(`pending:${toolUseId}`, { content: clip(input.subject ?? input.description ?? "Task", 120), status: "pending" });
    return true;
  }
  if (name === "TaskUpdate") {
    const tid = input.taskId ?? input.id ?? input.task_id;
    if (tid == null) return false;
    const key = String(tid);
    if (input.status === "deleted") {
      rec.taskTodos.delete(key);
      return true;
    }
    const cur = rec.taskTodos.get(key) ?? { content: `Task ${key}`, status: "pending" as const };
    if (input.status) cur.status = normTodoStatus(input.status);
    if (input.subject) cur.content = clip(input.subject, 120);
    rec.taskTodos.set(key, cur);
    return true;
  }
  return false;
}

/** Replace a provisional task key with the real id, keeping order. Falls back to sequential numbering. */
function rekeyTask(rec: SessionRecord, tmpKey: string, realId: string | null): void {
  if (!rec.taskTodos.has(tmpKey)) return;
  const id = realId ?? String(rec.nextTaskNum);
  const n = Number(id);
  if (Number.isFinite(n) && n >= rec.nextTaskNum) rec.nextTaskNum = n + 1;
  const entries = [...rec.taskTodos.entries()].map(([k, v]) => [k === tmpKey ? id : k, v] as const);
  rec.taskTodos = new Map(entries);
}

interface TailState {
  file: string;
  offset: number;
  partial: string;
  lastSize: number;
  lastPoll: number;
  busy: boolean;
}

const INITIAL_TAIL_BYTES = 3 * 1024 * 1024; // request blobs are large; 512 KB held only ~30 events

/**
 * Polls transcript files of tracked sessions and feeds new lines to applyTranscriptLine.
 * Polling (not fs.watch) because it is reliable on macOS and network filesystems.
 */
export class TranscriptTailer {
  private tails = new Map<string, TailState>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private store: SessionStore, private intervalMs = 500) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pollAll(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  isTracking(sessionId: string): boolean {
    return this.tails.has(sessionId);
  }

  /** Start tracking; replays the tail of the existing file silently. */
  async track(sessionId: string, file: string): Promise<void> {
    const cur = this.tails.get(sessionId);
    if (cur && cur.file === file) return;
    const st: TailState = { file, offset: 0, partial: "", lastSize: 0, lastPoll: 0, busy: false };
    this.tails.set(sessionId, st);
    const rec = this.store.get(sessionId);
    if (rec) rec.transcriptPath = file;
    try {
      const size = (await fs.promises.stat(file)).size;
      if (size > INITIAL_TAIL_BYTES) {
        // To-do lists are built from TaskCreate/TaskUpdate/TodoWrite calls that may sit before the
        // tail; replay just those lines first so task names survive (events from them are dropped).
        await this.replayTodoLines(sessionId, file, size - INITIAL_TAIL_BYTES);
        st.offset = size - INITIAL_TAIL_BYTES;
        st.partial = "";
        await this.read(sessionId, st, false, true);
      } else {
        await this.read(sessionId, st, false, false);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.debug("transcript read failed", (e as Error).message);
    }
  }

  private async replayTodoLines(sessionId: string, file: string, end: number): Promise<void> {
    const rec = this.store.get(sessionId);
    if (!rec || end <= 0) return;
    const keep = rec.events.length;
    await forEachLine(file, end, (line) => {
      if (!TODO_LINE.test(line)) return;
      try {
        applyTranscriptLine(this.store, rec, JSON.parse(line), false);
      } catch {
        /* partial or odd line */
      }
    });
    rec.events.splice(keep);
  }

  untrack(sessionId: string): void {
    this.tails.delete(sessionId);
  }

  async pollAll(): Promise<void> {
    const now = Date.now();
    await Promise.all(
      [...this.tails.entries()].map(async ([id, st]) => {
        const rec = this.store.get(id);
        if (!rec) {
          this.tails.delete(id);
          return;
        }
        const active = rec.session.status === "working" || rec.session.status === "needs_permission" || rec.sdkRunning;
        const every = active ? this.intervalMs : rec.session.status === "ended" ? 10_000 : 2_000;
        if (now - st.lastPoll < every) return;
        st.lastPoll = now;
        await this.read(id, st, true, false).catch(() => undefined);
      }),
    );
  }

  /** Force an immediate read (used after hook events so the watch sees text promptly). */
  async poke(sessionId: string): Promise<void> {
    const st = this.tails.get(sessionId);
    if (!st) return;
    // A poll may be mid-read; wait for it so the caller really sees everything written so far.
    for (let i = 0; st.busy && i < 50; i++) await new Promise((r) => setTimeout(r, 20));
    await this.read(sessionId, st, true, false).catch(() => undefined);
  }

  private async read(sessionId: string, st: TailState, live: boolean, dropFirstLine: boolean): Promise<void> {
    if (st.busy) return;
    st.busy = true;
    try {
      const fh = await fs.promises.open(st.file, "r");
      try {
        const { size } = await fh.stat();
        if (size < st.offset) {
          st.offset = 0; // rewritten
          st.partial = "";
        }
        if (size === st.offset) return;
        const len = Math.min(size - st.offset, 8 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, st.offset);
        st.offset += bytesRead;
        let text = st.partial + buf.subarray(0, bytesRead).toString("utf8");
        const lines = text.split("\n");
        st.partial = lines.pop() ?? "";
        if (dropFirstLine) lines.shift();
        const rec = this.store.get(sessionId);
        if (!rec) return;
        for (const line of lines) {
          if (!line.trim()) continue;
          let obj: J;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          try {
            applyTranscriptLine(this.store, rec, obj, live);
          } catch (e) {
            log.debug("transcript line mapping failed", (e as Error).message);
          }
        }
      } finally {
        await fh.close();
      }
    } finally {
      st.busy = false;
    }
  }
}

const TODO_LINE = /"(?:TaskCreate|TaskUpdate|TodoWrite)"|"task":\{"id"/;

/** Calls fn for each complete line in the first `end` bytes of a file, streaming. */
async function forEachLine(file: string, end: number, fn: (line: string) => void): Promise<void> {
  const fh = await fs.promises.open(file, "r");
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let pos = 0;
    let carry = "";
    while (pos < end) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, end - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const parts = (carry + chunk.subarray(0, bytesRead).toString("utf8")).split("\n");
      carry = parts.pop() ?? "";
      for (const l of parts) if (l) fn(l);
    }
  } finally {
    await fh.close();
  }
}

export const HISTORY_MAX_EVENTS = 3000;
const SKIP_LINE = /^\{"type":"(?:api-request|file-history|mode|permission-mode|session-owner|atis-latch|tools-used|last-prompt|call-started|queue-operation)/;

/**
 * Every watch event in a whole transcript, oldest first (capped to the newest HISTORY_MAX_EVENTS).
 * Used for scroll-back: the live record only keeps the newest 200.
 */
export async function loadHistory(file: string, sessionId: string): Promise<WatchEvent[]> {
  const store = new SessionStore(0, HISTORY_MAX_EVENTS);
  const rec = store.ensure(sessionId);
  const { size } = await fs.promises.stat(file);
  await forEachLine(file, size, (line) => {
    if (SKIP_LINE.test(line)) return; // big bookkeeping records with nothing for the watch
    try {
      applyTranscriptLine(store, rec, JSON.parse(line), false);
    } catch {
      /* skip */
    }
  });
  store.close();
  return rec.events;
}
