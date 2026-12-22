/**
 * Headless prompt delivery through the Claude Agent SDK (`resume: sessionId`).
 * Isolated here so it can be disabled (`claude-watch start --no-sdk`) or be absent
 * (the package is an optional dependency).
 */
import { log } from "./log.js";

export interface SdkAsk {
  (tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ allow: boolean; message?: string }>;
}

export interface SdkSendOptions {
  sessionId: string;
  cwd: string;
  text: string;
  ask: SdkAsk;
  /** Environment for the run (picks the Claude account); defaults to the bridge's own. */
  env?: NodeJS.ProcessEnv;
  onDone: (err?: Error) => void;
}

export interface SdkRunner {
  readonly available: boolean;
  send(opts: SdkSendOptions): void;
}

export type SdkLoader = () => Promise<any>;

const disabled: SdkRunner = {
  available: false,
  send(o) {
    o.onDone(new Error("SDK delivery is not available"));
  },
};

export async function loadSdkRunner(enabled: boolean, loader?: SdkLoader): Promise<SdkRunner> {
  if (!enabled) return disabled;
  let mod: any;
  try {
    // A variable specifier keeps TypeScript from requiring the optional package at build time.
    const pkg = "@anthropic-ai/claude-agent-sdk";
    mod = loader ? await loader() : await import(pkg);
  } catch (e) {
    log.info("Claude Agent SDK not installed; prompts to sessions outside tmux are disabled.", (e as Error).message.split("\n")[0]);
    return disabled;
  }
  if (typeof mod?.query !== "function") return disabled;
  return {
    available: true,
    send(o: SdkSendOptions) {
      void (async () => {
        try {
          const options: Record<string, unknown> = {
            resume: o.sessionId,
            cwd: o.cwd || undefined,
            // Our PermissionRequest hook stays quiet in SDK runs (canUseTool asks the watch instead).
            env: { ...(o.env ?? process.env), CLAUDE_WATCH_SDK: "1" },
            canUseTool: async (toolName: string, input: Record<string, unknown>, opts: { signal: AbortSignal }) => {
              const ans = await o.ask(toolName, input, opts?.signal ?? new AbortController().signal);
              return ans.allow
                ? { behavior: "allow", updatedInput: input }
                : { behavior: "deny", message: ans.message || "Denied from Claude Watch" };
            },
          };
          if (process.env.CLAUDE_WATCH_CLAUDE_BIN) options.pathToClaudeCodeExecutable = process.env.CLAUDE_WATCH_CLAUDE_BIN;
          const q = mod.query({ prompt: o.text, options });
          let err: Error | undefined;
          for await (const m of q) {
            if (m?.type === "result" && m.is_error) err = new Error(String(m.result ?? m.subtype ?? "run failed"));
          }
          o.onDone(err);
        } catch (e) {
          o.onDone(e as Error);
        }
      })();
    },
  };
}
