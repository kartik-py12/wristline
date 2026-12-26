import path from "node:path";

/** Collapse whitespace and cut to `max` chars with an ellipsis. */
export function clip(s: unknown, max: number): string {
  if (s === null || s === undefined) return "";
  let t = String(s).replace(/\s+/g, " ").trim();
  if (t.length > max) t = t.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
  return t;
}

/** Like clip but keeps newlines (for detail fields). */
export function clipKeepLines(s: unknown, max: number): string {
  if (s === null || s === undefined) return "";
  let t = String(s).replace(/\r/g, "").trim();
  if (t.length > max) t = t.slice(0, Math.max(0, max - 1)) + "…";
  return t;
}

function base(p: unknown): string {
  return typeof p === "string" && p ? path.basename(p) : "file";
}

function host(u: unknown): string {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "");
  }
}

type Input = Record<string, unknown>;

/**
 * One short human line describing what a tool call is doing: "Editing LoginScreen.kt", "Running npm test".
 * Used for Session.activity (<= 60 chars) and tool_use event text.
 */
export function describeTool(tool: string, input: Input | undefined, max = 60): string {
  const i = input ?? {};
  let s: string;
  switch (tool) {
    case "Bash":
    case "PowerShell":
      s = describeCommand(String(i.command ?? ""), typeof i.description === "string" ? i.description : "", max);
      break;
    case "BashOutput":
      s = "Checking command output";
      break;
    case "KillShell":
    case "KillBash":
      s = "Stopping a background command";
      break;
    case "Edit":
    case "MultiEdit":
      s = `Editing ${base(i.file_path)}`;
      break;
    case "Write":
      s = `Writing ${base(i.file_path)}`;
      break;
    case "NotebookEdit":
      s = `Editing ${base(i.notebook_path)}`;
      break;
    case "Read":
      s = `Reading ${base(i.file_path)}`;
      break;
    case "Grep":
      s = `Searching for ${String(i.pattern ?? "")}`;
      break;
    case "Glob":
      s = `Finding ${String(i.pattern ?? "files")}`;
      break;
    case "LS":
      s = `Listing ${base(i.path)}`;
      break;
    case "WebFetch":
      s = `Fetching ${host(i.url)}`;
      break;
    case "WebSearch":
      s = `Searching the web: ${String(i.query ?? "")}`;
      break;
    case "Agent":
    case "Task":
      s = `Running agent: ${String(i.description ?? i.subagent_type ?? "subtask")}`;
      break;
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      s = "Updating todos";
      break;
    case "AskUserQuestion":
      s = "Asking you a question";
      break;
    case "ExitPlanMode":
      s = "Presenting a plan";
      break;
    default: {
      const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool);
      s = m ? `Using ${m[1]}: ${m[2]}` : `Using ${tool}`;
    }
  }
  return clip(s, max);
}

/**
 * Drop the parts of a shell command that say nothing on a watch: `cd /long/path &&`, `source x;`,
 * leading VAR=value assignments, `timeout N`, `time`. Keeps the first line only.
 */
export function coreCommand(cmd: string): string {
  let c = cmd.split("\n")[0].trim();
  for (let k = 0; k < 6; k++) {
    const before = c;
    c = c
      .replace(/^(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "")
      .replace(/^(?:source|\.)\s+\S+\s*(?:&&|;)\s*/, "")
      .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
      .replace(/^(?:timeout|gtimeout)\s+\S+\s+/, "")
      .replace(/^time\s+/, "")
      .trim();
    if (c === before) break;
  }
  return c;
}

/** "Running npm test", or Claude's own description when the command is long or a script. */
export function describeCommand(cmd: string, description: string, max = 60): string {
  const core = coreCommand(cmd);
  const scripty = /<<|\(\)\s*\{|\n/.test(cmd) || /\b(?:python3?|node|ruby|perl)\s+-[ec]?\s/.test(core);
  const desc = description.trim().replace(/\.$/, "");
  if (desc && (scripty || core.length > max - 8 || !core)) return clip(desc[0].toUpperCase() + desc.slice(1), max);
  if (!core) return "Running a command";
  return clip(`Running ${core}`, max);
}

/** Markdown off for tiny screens: `code`, **bold**, _em_, headings, list markers, links. */
export function plainText(s: string): string {
  return s
    .replace(/```[a-z]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

/** Summary and detail for a permission request shown on the watch. */
export function describePermission(tool: string, input: Input | undefined): { summary: string; detail: string } {
  const i = input ?? {};
  let summary: string;
  let detail: string;
  switch (tool) {
    case "Bash":
    case "PowerShell":
      summary = `Run: ${clip(i.command, 100)}`;
      detail = [i.description ? String(i.description) : "", String(i.command ?? "")].filter(Boolean).join("\n\n");
      break;
    case "Edit":
    case "MultiEdit":
      summary = `Edit ${base(i.file_path)}`;
      detail = `${String(i.file_path ?? "")}\n\n- ${clipKeepLines(i.old_string, 600)}\n+ ${clipKeepLines(i.new_string, 600)}`;
      break;
    case "Write":
      summary = `Write ${base(i.file_path)}`;
      detail = `${String(i.file_path ?? "")}\n\n${clipKeepLines(i.content, 1200)}`;
      break;
    case "WebFetch":
      summary = `Fetch ${host(i.url)}`;
      detail = String(i.url ?? "");
      break;
    default:
      summary = describeTool(tool, i, 100);
      try {
        detail = JSON.stringify(i, null, 1);
      } catch {
        detail = "";
      }
  }
  return { summary: clip(summary, 120), detail: clipKeepLines(detail, 2000) };
}

/** "claude-opus-4-5-2025..." -> "opus". Unknown ids pass through. */
export function shortModel(model: unknown): string | null {
  if (typeof model !== "string" || !model || model.startsWith("<")) return null;
  const m = model.toLowerCase();
  for (const fam of ["opus", "sonnet", "haiku", "fable"]) if (m.includes(fam)) return fam;
  return model;
}
