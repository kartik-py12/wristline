import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addHooks, isOurCommand, lineDiff, removeHooks, editHooks, HOOK_EVENTS } from "../src/hooksInstall.js";
import { SessionStore } from "../src/sessions.js";
import { describePermission, describeTool, shortModel } from "../src/text.js";
import { TranscriptTailer, applyTranscriptLine } from "../src/transcript.js";
import { FIXTURES, SESSION_ID, makeClaudeDir, tmpDir } from "./helpers.js";

test("transcript replay maps todos, lastMessage, model, branch, events", async () => {
  const store = new SessionStore(5);
  const { transcript } = makeClaudeDir(true);
  const rec = store.ensure(SESSION_ID);
  const tailer = new TranscriptTailer(store, 20);
  await tailer.track(SESSION_ID, transcript);
  const s = rec.session;
  assert.equal(s.cwd, "/Users/k/code/pulse-api");
  assert.equal(s.name, "pulse-api");
  assert.equal(s.branch, "feat/auth");
  assert.equal(s.model, "opus");
  assert.equal(s.lastMessage, "Tests pass. I'll commit next.");
  // TodoWrite list; Task tools tracked separately and win once used
  assert.deepEqual(s.todos, [{ content: "Fix failing login test", status: "in_progress" }]);
  assert.deepEqual([...rec.taskTodos.keys()], ["7"]);
  const kinds = rec.events.map((e) => e.kind);
  assert.deepEqual(kinds, ["user_prompt", "assistant_text", "todos", "tool_use", "tool_result", "tool_use", "tool_result", "todos", "todos", "assistant_text"]);
  const bash = rec.events.find((e) => e.kind === "tool_use" && e.tool === "Bash")!;
  assert.equal(bash.text, "Running npm test");
  const fail = rec.events.find((e) => e.kind === "tool_result" && e.tool === "Bash")!;
  assert.equal(fail.ok, false);
  assert.match(fail.text, /FAIL src\/routes\/login.test.ts/);
  const edit = rec.events.find((e) => e.kind === "tool_result" && e.tool === "Edit")!;
  assert.equal(edit.text, "Updated login.ts");
  assert.ok(!rec.events.some((e) => e.text.includes("SIDECHAIN")));
  assert.ok(!rec.events.some((e) => e.text.includes("system-reminder")));
  assert.equal(s.startedAt, Date.parse("2026-12-20T07:00:00.000Z"));
  // replay doesn't drive status
  assert.equal(s.status, "idle");
  store.close();
});

test("live lines drive status when no hooks are installed, and emit events", async () => {
  const store = new SessionStore(5);
  const rec = store.ensure("live-session-1");
  const seen: string[] = [];
  store.on("event", (_id, e) => seen.push(e.kind));
  applyTranscriptLine(store, rec, { type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } }, true);
  assert.equal(rec.session.status, "working");
  applyTranscriptLine(
    store,
    rec,
    { type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a/b/App.kt" } }] } },
    true,
  );
  assert.equal(rec.session.activity, "Reading App.kt");
  applyTranscriptLine(store, rec, { type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } }, true);
  assert.equal(rec.session.status, "waiting_input");
  assert.deepEqual(seen, ["user_prompt", "tool_use", "assistant_text"]);
  // slash commands are shown as typed
  applyTranscriptLine(store, rec, { type: "user", message: { content: "<command-name>/compact</command-name><command-args>keep tests</command-args>" } }, true);
  assert.equal(rec.events.at(-1)!.text, "/compact keep tests");
  store.close();
});

test("text helpers", () => {
  assert.equal(describeTool("Edit", { file_path: "/x/LoginScreen.kt" }), "Editing LoginScreen.kt");
  assert.equal(describeTool("Bash", { command: "npm test" }), "Running npm test");
  assert.equal(describeTool("mcp__github__get_issue", {}), "Using github: get_issue");
  assert.ok(describeTool("Bash", { command: "x".repeat(200) }).length <= 60);
  assert.equal(shortModel("claude-sonnet-5-5"), "sonnet");
  assert.equal(shortModel("<synthetic>"), null);
  const p = describePermission("Bash", { command: "rm -rf node_modules", description: "Remove node_modules directory" });
  assert.equal(p.summary, "Run: rm -rf node_modules");
  assert.match(p.detail, /Remove node_modules directory/);
});

test("install-hooks merges with existing hooks and uninstall restores them", () => {
  const user = {
    model: "opus",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "~/bin/guard.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    },
  };
  const added = addHooks(user);
  assert.equal(added.model, "opus");
  assert.equal(added.hooks.PreToolUse.length, 2);
  assert.equal(added.hooks.PreToolUse[0].hooks[0].command, "~/bin/guard.sh");
  for (const ev of HOOK_EVENTS) assert.ok(added.hooks[ev].some((g: any) => g.hooks.some((h: any) => h.command === `claude-watch hook ${ev}`)), ev);
  const perm = added.hooks.PermissionRequest.at(-1).hooks[0];
  assert.equal(perm.timeout, 600);
  assert.equal(perm.async, undefined);
  assert.equal(added.hooks.PreToolUse.at(-1).hooks[0].async, true);
  // idempotent
  assert.deepEqual(addHooks(added), added);
  // uninstall puts back exactly what the user had
  assert.deepEqual(removeHooks(added), user);
  assert.deepEqual(removeHooks({}), {});
  assert.ok(isOurCommand('CLAUDE_WATCH_HOOK=1 "/usr/bin/node" "/x/bridge/dist/src/cli.js" hook Stop'));
  assert.ok(!isOurCommand("say done"));
  // mixed group: only our handler removed
  const mixed = { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }, { type: "command", command: "claude-watch hook Stop" }] }] } };
  assert.deepEqual(removeHooks(mixed), { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
});

test("editHooks writes a backup and the merged file", async () => {
  const dir = tmpDir("settings");
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
  const log = console.log;
  const out: string[] = [];
  console.log = (...a: unknown[]) => out.push(a.join(" "));
  try {
    assert.equal(await editHooks("install", { settingsPath: file, yes: true }), 0);
    assert.equal(await editHooks("install", { settingsPath: file, yes: true }), 0);
    assert.equal(await editHooks("uninstall", { settingsPath: file, yes: true }), 0);
  } finally {
    console.log = log;
  }
  const backups = fs.readdirSync(dir).filter((f) => f.includes("claude-watch-backup"));
  assert.equal(backups.length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  assert.ok(out.some((l) => l.includes('+ ') && l.includes("claude-watch hook PermissionRequest")));
  assert.ok(out.some((l) => l.includes("already installed")));
  assert.match(lineDiff("a\nb\nc", "a\nx\nc"), /- b\n\+ x/);
  assert.ok(fs.existsSync(path.join(FIXTURES, "transcript.jsonl")));
});
