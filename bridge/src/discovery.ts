import fs from "node:fs";
import path from "node:path";

export interface FoundTranscript {
  sessionId: string;
  file: string;
  mtimeMs: number;
}

const ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{7,}$/;

/** Recently modified top-level transcripts: <claudeDir>/projects/<project>/<sessionId>.jsonl */
export async function findRecentTranscripts(claudeDir: string, maxAgeMs: number): Promise<FoundTranscript[]> {
  const root = path.join(claudeDir, "projects");
  const out: FoundTranscript[] = [];
  let projects: fs.Dirent[];
  try {
    projects = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const now = Date.now();
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    let files: fs.Dirent[];
    try {
      files = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const sessionId = f.name.slice(0, -6);
      if (!ID_RE.test(sessionId) || sessionId.startsWith("agent-")) continue;
      const file = path.join(dir, f.name);
      try {
        const st = await fs.promises.stat(file);
        if (now - st.mtimeMs <= maxAgeMs) out.push({ sessionId, file, mtimeMs: Math.floor(st.mtimeMs) }); // macOS mtimes have sub-ms fractions; the protocol uses integer ms
      } catch {
        /* vanished */
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
