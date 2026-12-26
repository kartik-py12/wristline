import { execFile } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** execFile wrapper that never throws; code -1 means it could not run (e.g. ENOENT). */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number; cwd?: string } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: opts.timeoutMs ?? 3000, cwd: opts.cwd, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as any).code === "number" ? (err as any).code : -1;
          resolve({ code, stdout: stdout ?? "", stderr: stderr || err.message });
        } else resolve({ code: 0, stdout, stderr });
      },
    );
  });
}

export type Runner = typeof run;
