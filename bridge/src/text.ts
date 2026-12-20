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
    case "PowerShell": {
      const cmd = String(i.command ?? "");
      s = `Running ${cmd || String(i.description ?? "a command")}`;
      break;
    }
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
