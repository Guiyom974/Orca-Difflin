/**
 * Tests for reading the CLIs' own session stores. Each test builds a fake home directory with the same files and
 * tables the real CLIs use (only the columns the readers touch).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parsePgTime, readStores, type StoredSession } from "../src/core/session-stores.js";
import { rmTemp } from "./helpers.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const NOW = Date.now();
const SINCE = NOW - 3600_000;

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "od-home-"));
  try {
    await fn(home);
  } finally {
    rmTemp(home);
  }
}

function put(file: string, content: string, modified = NOW): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { encoding: "utf-8" });
  utimesSync(file, modified / 1000, modified / 1000);
}

const lines = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function createDb(file: string, sql: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(sql);
  return db;
}

const OPENCODE_TABLES = `
  CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);`;

const byRef = (sessions: StoredSession[]) => new Map(sessions.map((s) => [s.ref, s]));

test("an empty home yields nothing and no complaints", () =>
  withHome(async (home) => {
    assert.deepEqual(await readStores(home, SINCE), { sessions: [], notes: [] });
  }));

test("Claude Code: folder from the head, newest title from the tail, live state and pid from the registry", () =>
  withHome(async (home) => {
    const projects = join(home, ".claude", "projects", "D--work");
    put(join(projects, `${A}.jsonl`), lines({ type: "user", cwd: "D:\\work", message: { content: "PRIVATE" } }, { type: "ai-title", aiTitle: "Old" }, { type: "custom-title", customTitle: "Fix login" }) + '{"half":');
    put(join(projects, `${B}.jsonl`), lines({ cwd: "D:\\work" }));
    put(join(projects, `${C}.jsonl`), lines({ cwd: "D:\\work" }), NOW - 7200_000);
    put(join(projects, "agent-1234.jsonl"), lines({ cwd: "D:\\work" }));
    put(join(home, ".claude", "sessions", "4321.json"), JSON.stringify({ pid: 4321, sessionId: A, cwd: "D:\\work", status: "busy", updatedAt: NOW }));
    put(join(home, ".claude", "sessions", "4321.key"), "SECRET");
    put(join(home, ".claude", "sessions", "99.json"), "{ not json");
    const scan = await readStores(home, SINCE);
    const got = byRef(scan.sessions);
    assert.deepEqual([...got.keys()].sort(), [A, B], "the old one and the sub-agent file are left out");
    assert.deepEqual({ ...got.get(A)!, lastActivity: 0 }, { engineId: "claude", ref: A, cwd: "D:\\work", title: "Fix login", lastActivity: 0, turn: "working", pid: 4321, tracksPid: true });
    assert.equal(got.get(B)!.pid, undefined);
    assert.equal(got.get(B)!.turn, "idle");
    assert.doesNotMatch(JSON.stringify(scan), /PRIVATE|SECRET/);
  }));

test("Qwen Code and Gemini CLI transcripts", () =>
  withHome(async (home) => {
    put(join(home, ".qwen", "projects", "p", "chats", `${A}.jsonl`), lines({ sessionId: A, cwd: "/w/q" }));
    const tmp = join(home, ".gemini", "tmp", "proj");
    put(join(tmp, ".project_root"), "/w/g\n");
    put(join(tmp, "chats", "session-1.jsonl"), lines({ sessionId: B, startTime: new Date(NOW - 1000).toISOString(), kind: "main" }));
    put(join(tmp, "chats", "session-2.jsonl"), lines({ sessionId: C, kind: "subagent" }));
    const got = (await readStores(home, SINCE)).sessions.map((s) => [s.engineId, s.ref, s.cwd]);
    assert.deepEqual(got, [["qwen", A, "/w/q"], ["gemini", B, "/w/g"]]);
  }));

test("OpenCode family: turn state from the last message, without archived, child or imported sessions", () =>
  withHome(async (home) => {
    const file = join(home, ".local", "share", "kilo", "kilo.db");
    const db = createDb(file, OPENCODE_TABLES);
    const session = db.prepare("INSERT INTO session VALUES (?, ?, '/w', ?, ?, ?, ?)");
    const message = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    const add = (id: string, data: unknown, part?: unknown) => {
      session.run(id, null, `T ${id}`, NOW - 5000, NOW, null);
      message.run(`old-${id}`, id, 1, JSON.stringify({ role: "user" }));
      message.run(`m-${id}`, id, 2, JSON.stringify(data));
      if (part) db.prepare("INSERT INTO part VALUES (?, ?, ?)").run(`p-${id}`, `m-${id}`, JSON.stringify(part));
    };
    add("ses_done", { role: "assistant", time: { completed: 5 }, finish: "stop" });
    add("ses_busy", { role: "assistant", time: {} }, { tool: "bash", state: { status: "running" } });
    add("ses_tools", { role: "assistant", time: { completed: 5 }, finish: "tool-calls" });
    add("ses_asks", { role: "assistant", time: {} }, { tool: "question", state: { status: "running" } });
    add("ses_error", { role: "assistant", time: {}, error: { name: "AbortedError" } });
    add("ses_sent", { role: "user" });
    session.run("ses_child", "ses_done", "child", NOW, NOW, null);
    session.run("ses_archived", null, "archived", NOW, NOW, NOW);
    session.run("ses_old", null, "old", 1, NOW - 7200_000, null);
    db.close();
    const mimo = createDb(join(home, ".local", "share", "mimocode", "mimocode.db"), `${OPENCODE_TABLES} CREATE TABLE claude_import (source_uuid TEXT, session_id TEXT);`);
    for (const id of ["ses_own", "ses_imported"]) mimo.prepare("INSERT INTO session VALUES (?, NULL, '/w', ?, ?, ?, NULL)").run(id, id, NOW, NOW);
    mimo.prepare("INSERT INTO claude_import VALUES (?, ?)").run(A, "ses_imported");
    mimo.close();

    const scan = await readStores(home, SINCE);
    assert.deepEqual(scan.notes, []);
    const turns = Object.fromEntries(scan.sessions.filter((s) => s.engineId === "kilo").map((s) => [s.ref, s.turn]));
    assert.deepEqual(turns, { ses_done: "idle", ses_busy: "working", ses_tools: "working", ses_asks: "blocked", ses_error: "idle", ses_sent: "working" });
    assert.deepEqual(scan.sessions.filter((s) => s.engineId === "mimo").map((s) => s.ref), ["ses_own"], "a Claude session that MiMo imported is not listed twice");
    assert.deepEqual(readdirSync(dirname(file)), ["kilo.db"], "reading leaves no files behind in the CLI's folder");
  }));

test("a database that is in use is read through its log, so the newest rows are seen", () =>
  withHome(async (home) => {
    const db = createDb(join(home, ".local", "share", "opencode", "opencode.db"), `PRAGMA journal_mode = WAL; ${OPENCODE_TABLES}`);
    db.prepare("INSERT INTO session VALUES ('ses_live1', NULL, '/w', 'live', ?, ?, NULL)").run(NOW, NOW);
    try {
      assert.deepEqual((await readStores(home, SINCE)).sessions.map((s) => s.ref), ["ses_live1"]);
    } finally {
      db.close();
    }
  }));

test("Antigravity, Codex and Copilot databases", () =>
  withHome(async (home) => {
    const pg = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "1234+00");
    const folder = join(home, "My Project");
    for (const [app, title, at] of [["antigravity-cli", "older copy", NOW - 60_000], ["antigravity", "newest", NOW]] as const) {
      const db = createDb(join(home, ".gemini", app, "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, last_modified_time TEXT, workspace_uris TEXT, status TEXT, killed INTEGER, nesting_depth INTEGER)");
      const add = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
      add.run(A, title, pg(at), JSON.stringify([pathToFileURL(folder).href]), "CASCADE_RUN_STATUS_IDLE", 0, 0);
      add.run(`${app}-killed`, "x", pg(at), "[]", "", 1, 0);
      add.run(`${app}-nested`, "x", pg(at), "[]", "", 0, 1);
      db.close();
    }
    createDb(join(home, ".codex", "state_4.sqlite"), "CREATE TABLE threads (old TEXT)").close();
    const codex = createDb(join(home, ".codex", "state_5.sqlite"), "CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, source TEXT, archived INTEGER, created_at INTEGER, updated_at INTEGER)");
    const thread = codex.prepare("INSERT INTO threads VALUES (?, '/w', 'T', ?, ?, ?, ?)");
    const sec = Math.floor(NOW / 1000);
    thread.run(B, "cli", 0, sec, sec);
    thread.run("sub-agent", '{"subagent":"review"}', 0, sec, sec);
    thread.run("archived", "cli", 1, sec, sec);
    codex.close();
    const copilot = createDb(join(home, ".copilot", "session-store.db"), "CREATE TABLE sessions (id TEXT, cwd TEXT, summary TEXT, created_at TEXT, updated_at TEXT)");
    copilot.prepare("INSERT INTO sessions VALUES (?, '/w', 'S', ?, ?)").run(C, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    copilot.close();

    const scan = await readStores(home, SINCE);
    assert.deepEqual(scan.notes, []);
    assert.deepEqual(scan.sessions.map((s) => [s.engineId, s.ref, s.title]), [["agy", A, "newest"], ["codex", B, "T"], ["copilot", C, "S"]]);
    assert.equal(scan.sessions[0]!.cwd, folder);
  }));

test("a store whose format changed is reported and skipped, and the others still load", () =>
  withHome(async (home) => {
    createDb(join(home, ".local", "share", "kilo", "kilo.db"), "CREATE TABLE something_else (id TEXT)").close();
    put(join(home, ".copilot", "session-store.db"), "not a database at all");
    put(join(home, ".qwen", "projects", "p", "chats", `${A}.jsonl`), lines({ cwd: "/w" }));
    const scan = await readStores(home, SINCE);
    assert.deepEqual(scan.sessions.map((s) => s.engineId), ["qwen"]);
    assert.equal(scan.notes.length, 2);
    assert.match(scan.notes.join(" "), /Kilo Code.*Copilot/);
  }));

test("parsePgTime handles long fractions and offsets, and rejects nonsense", () => {
  assert.equal(parsePgTime("2026-12-19 03:19:15.3841175+00"), Date.parse("2026-12-19T03:19:15.384Z"));
  assert.equal(parsePgTime("2026-12-19 03:19:15+05:30"), Date.parse("2026-12-19T03:19:15+05:30"));
  assert.equal(parsePgTime("yesterday"), 0);
});
