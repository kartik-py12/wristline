/**
 * Tiny logger. Never pass secrets, pairing codes, prompts' full text or hook payloads here.
 */
let quiet = process.env.CLAUDE_WATCH_QUIET === "1";
let debugOn = process.env.CLAUDE_WATCH_DEBUG === "1";

export function setQuiet(q: boolean): void {
  quiet = q;
}

function stamp(): string {
  return new Date().toISOString().slice(11, 19);
}

export const log = {
  info(...a: unknown[]): void {
    if (!quiet) console.error(`[${stamp()}]`, ...a);
  },
  warn(...a: unknown[]): void {
    if (!quiet) console.error(`[${stamp()}] warn:`, ...a);
  },
  error(...a: unknown[]): void {
    console.error(`[${stamp()}] error:`, ...a);
  },
  debug(...a: unknown[]): void {
    if (debugOn && !quiet) console.error(`[${stamp()}] debug:`, ...a);
  },
};
