/**
 * Read-only readers for the places agent CLIs keep their conversations: Claude Code and Qwen Code transcripts,
 * Gemini CLI chats, and the SQLite stores of Kilo Code, OpenCode, MiMo, Antigravity, Codex and Copilot.
 *
 * Entry point: {@link readStores}.
 *
 * Rules that keep this safe on other programs' live data:
 * - Nothing is ever written. Databases open read-only and every query is indexed or touches the small session table
 *   only (a Kilo store can be 20 GB; its queries take about 10 ms).
 * - Only ids, folders, titles, timestamps and state leave this module. Message text is never selected.
 * - These formats are undocumented and change between versions. A reader that fails is reported in `notes` and
 *   skipped; it never fails the scan.
 */
import { closeSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "./util.js";

/** What the last record of a conversation says: the agent's turn, a question to the user, or the user's turn. */
export type TurnState = "working" | "blocked" | "idle";

/** A conversation found in a store. */
export interface StoredSession {
  engineId: string;
  /** The CLI's own session id, used to resume it. Validated against SESSION_REF before it reaches a command line. */
  ref: string;
  cwd: string | null;
  title: string | null;
  lastActivity: number;
  /** Creation time, when the store records it: tells a conversation our own session just created. */
  createdAt?: number;
  turn: TurnState;
  /** Process that has the conversation open, when the CLI records it. */
  pid?: number;
  /** True when the store names the owning process, so a missing `pid` proves the conversation is closed. */
  tracksPid?: boolean;
}

/** Result of reading every store. `notes` lists the readers that failed, by engine name. */
export interface StoreScan {
  sessions: StoredSession[];
  notes: string[];
}

/** Sessions returned per store: enough for a day of work, and a bound on what one scan can cost. */
const PER_STORE = 30;
const CHUNK = 64 * 1024;
const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/;

// ---------------------------------------------------------------- files

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    // A CLI that was never used has no folder; anything else is worth reporting.
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw err;
  }
}

/** Modification time, or 0 when the file vanished between listing and reading. */
function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Parses the JSON lines in the first or last {@link CHUNK} bytes; a line cut by the window is skipped. */
function jsonLines(file: string, from: "start" | "end"): Array<Record<string, unknown>> {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return []; // Deleted since the folder was listed.
  }
  let text: string;
  try {
    const size = statSync(file).size;
    const buf = Buffer.alloc(Math.min(CHUNK, size));
    const read = readSync(fd, buf, 0, buf.length, from === "start" ? 0 : size - buf.length);
    text = buf.toString("utf-8", 0, read);
  } finally {
    closeSync(fd);
  }
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isRecord(v)) out.push(v);
    } catch {
      // Cut off by the window, or still being written.
    }
  }
  return out;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const firstText = (rows: Array<Record<string, unknown>>, key: string) => rows.map((r) => text(r[key])).find((v) => v !== null) ?? null;

// ---------------------------------------------------------------- Claude Code, Qwen Code, Gemini CLI

interface RegisteredClaude {
  pid: number;
  cwd: string | null;
  title: string | null;
  turn: TurnState;
  updatedAt: number;
}

/** Claude Code's registry of running sessions: one `<pid>.json` per process. */
function claudeRegistry(home: string): Map<string, RegisteredClaude> {
  const out = new Map<string, RegisteredClaude>();
  const dir = join(home, ".claude", "sessions");
  for (const name of names(dir)) {
    // The sibling .key files are secrets; the pattern leaves them alone.
    if (!/^\d+\.json$/.test(name)) continue;
    let r: unknown;
    try {
      r = JSON.parse(readFileSync(join(dir, name), { encoding: "utf-8" }));
    } catch {
      continue; // Being rewritten right now; the next scan sees it.
    }
    if (!isRecord(r) || typeof r.pid !== "number" || typeof r.sessionId !== "string") continue;
    const status = String(r.status ?? "");
    const turn = /wait|block|input|permission/i.test(status) ? "blocked" : /busy|work|run/i.test(status) ? "working" : "idle";
    out.set(r.sessionId, { pid: r.pid, cwd: text(r.cwd), title: text(r.name), turn, updatedAt: Number(r.updatedAt) || 0 });
  }
  return out;
}

function claude(home: string, since: number): StoredSession[] {
  const registry = claudeRegistry(home);
  const out: StoredSession[] = [];
  const root = join(home, ".claude", "projects");
  for (const project of names(root)) {
    for (const name of names(join(root, project))) {
      const ref = UUID_FILE.exec(name)?.[1];
      if (!ref) continue;
      const file = join(root, project, name);
      const last = mtime(file);
      const open = registry.get(ref);
      if (last < since && !open) continue;
      registry.delete(ref);
      const tail = jsonLines(file, "end");
      const title = tail.map((r) => text(r.customTitle) ?? text(r.aiTitle)).findLast((t) => t !== null) ?? open?.title ?? null;
      out.push({ engineId: "claude", ref, cwd: open?.cwd ?? firstText(jsonLines(file, "start"), "cwd"), title, lastActivity: last, turn: open?.turn ?? "idle", pid: open?.pid, tracksPid: true });
    }
  }
  // Just opened: registered, but nothing written yet, so there is nothing to continue either.
  for (const [ref, r] of registry) if (r.updatedAt >= since) out.push({ engineId: "claude", ref, cwd: r.cwd, title: r.title, lastActivity: r.updatedAt, turn: r.turn, pid: r.pid, tracksPid: true });
  return out;
}

function qwen(home: string, since: number): StoredSession[] {
  const out: StoredSession[] = [];
  const root = join(home, ".qwen", "projects");
  for (const project of names(root)) {
    const dir = join(root, project, "chats");
    for (const name of names(dir)) {
      const ref = UUID_FILE.exec(name)?.[1];
      const last = ref ? mtime(join(dir, name)) : 0;
      if (!ref || last < since) continue;
      out.push({ engineId: "qwen", ref, cwd: firstText(jsonLines(join(dir, name), "start"), "cwd"), title: null, lastActivity: last, turn: "idle" });
    }
  }
  return out;
}

function gemini(home: string, since: number): StoredSession[] {
  const out: StoredSession[] = [];
  const root = join(home, ".gemini", "tmp");
  for (const project of names(root)) {
    const dir = join(root, project, "chats");
    for (const name of names(dir)) {
      if (!/^session-.+\.jsonl$/.test(name)) continue;
      const last = mtime(join(dir, name));
      if (last < since) continue;
      const head = jsonLines(join(dir, name), "start")[0];
      const ref = text(head?.sessionId);
      if (!ref || head?.kind === "subagent") continue;
      let cwd: string | null = null;
      try {
        cwd = text(readFileSync(join(root, project, ".project_root"), { encoding: "utf-8" }))?.trim() ?? null;
      } catch {
        // Older Gemini versions do not record the folder.
      }
      out.push({ engineId: "gemini", ref, cwd, title: null, lastActivity: last, createdAt: Date.parse(text(head?.startTime) ?? "") || undefined, turn: "idle" });
    }
  }
  return out;
}

// ---------------------------------------------------------------- SQLite stores

type Sqlite = typeof DatabaseSync;
let sqlite: Promise<Sqlite | null> | undefined;

/** Loads node:sqlite (Node 22.13+) without its "experimental" warning, which would land in every `od` call. */
function loadSqlite(): Promise<Sqlite | null> {
  sqlite ??= (async () => {
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (!String(warning).includes("SQLite")) (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      return (await import("node:sqlite")).DatabaseSync;
    } catch {
      return null;
    } finally {
      process.emitWarning = emit;
    }
  })();
  return sqlite;
}

type Row = Record<string, unknown>;

/** Runs `read` on a database opened read-only. A missing file yields no rows. */
function withDb<T>(Db: Sqlite, file: string, read: (db: DatabaseSync) => T[]): T[] {
  if (mtime(file) === 0) return [];
  // Without a -wal file nobody has the database open. Immutable then avoids leaving -wal/-shm files in another
  // program's folder; with one, SQLite must use the log to see the newest rows.
  const target = mtime(`${file}-wal`) === 0 ? new URL(`${pathToFileURL(file).href}?immutable=1`) : file;
  const db = new Db(target, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** Kilo Code and MiMo are built on OpenCode and share its session tables. */
function openCodeFamily(Db: Sqlite, engineId: string, file: string, since: number): StoredSession[] {
  return withDb(Db, file, (db) => {
    // MiMo imports other CLIs' conversations; listing those copies would show every Claude session twice.
    const imports = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('claude_import', 'external_import')").all() as Row[]).map((t) => ` AND id NOT IN (SELECT session_id FROM ${String(t.name)} WHERE session_id IS NOT NULL)`);
    const sessions = db
      .prepare(`SELECT id, directory, title, time_created, time_updated FROM session WHERE parent_id IS NULL AND time_archived IS NULL AND time_updated > ?${imports.join("")} ORDER BY time_updated DESC LIMIT ?`)
      .all(since, PER_STORE) as Row[];
    const lastMessage = db.prepare(
      "SELECT id, json_extract(data,'$.role') AS role, json_extract(data,'$.time.completed') AS done, json_extract(data,'$.finish') AS finish, json_extract(data,'$.error.name') AS error FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1",
    );
    const lastPart = db.prepare("SELECT json_extract(data,'$.tool') AS tool, json_extract(data,'$.state.status') AS status FROM part WHERE message_id = ? ORDER BY id DESC LIMIT 1");
    return sessions.map((s) => {
      const m = lastMessage.get(String(s.id)) as Row | undefined;
      // "tool-calls" ends one step, not the turn: the agent continues with the tool results.
      const open = m !== undefined && m.error === null && (m.role === "user" || m.done === null || m.finish === "tool-calls");
      const part = open ? (lastPart.get(String(m.id)) as Row | undefined) : undefined;
      const asking = part?.tool === "question" && (part.status === "running" || part.status === "pending");
      return { engineId, ref: String(s.id), cwd: text(s.directory), title: text(s.title), lastActivity: Number(s.time_updated), createdAt: Number(s.time_created), turn: asking ? "blocked" : open ? "working" : "idle" };
    });
  });
}

/** "2026-12-19 03:19:15.3841175+00" to epoch milliseconds (Date.parse wants three decimals and a full offset). */
export function parsePgTime(value: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?\d*(Z|[+-]\d{2})?(?::?(\d{2}))?$/.exec(value);
  if (!m) return 0;
  const zone = !m[4] || m[4] === "Z" ? "Z" : `${m[4]}:${m[5] ?? "00"}`;
  return Date.parse(`${m[1]}T${m[2]}${m[3] ?? ""}${zone}`) || 0;
}

/** First folder of a JSON array of file:// URIs. */
function firstFolder(uris: unknown): string | null {
  try {
    const list: unknown = JSON.parse(String(uris));
    return Array.isArray(list) && typeof list[0] === "string" && list[0].startsWith("file:") ? fileURLToPath(list[0]) : null;
  } catch {
    return null;
  }
}

function antigravity(Db: Sqlite, home: string, since: number): StoredSession[] {
  const byId = new Map<string, StoredSession>();
  // The CLI and the IDE keep separate summaries that overlap; the newest entry wins.
  for (const app of ["antigravity-cli", "antigravity"]) {
    const rows = withDb(Db, join(home, ".gemini", app, "conversation_summaries.db"), (db) =>
      db.prepare("SELECT conversation_id, title, last_modified_time, workspace_uris, status FROM conversation_summaries WHERE killed = 0 AND nesting_depth = 0 ORDER BY last_modified_time DESC LIMIT ?").all(PER_STORE) as Row[],
    );
    for (const r of rows) {
      const ref = String(r.conversation_id);
      const last = parsePgTime(String(r.last_modified_time));
      if (last < since || (byId.get(ref)?.lastActivity ?? 0) >= last) continue;
      const status = String(r.status);
      const turn = /IDLE/i.test(status) || status === "" ? "idle" : /WAIT|BLOCK|PENDING/i.test(status) ? "blocked" : "working";
      byId.set(ref, { engineId: "agy", ref, cwd: firstFolder(r.workspace_uris), title: text(r.title), lastActivity: last, turn });
    }
  }
  return [...byId.values()];
}

function codex(Db: Sqlite, home: string, since: number): StoredSession[] {
  const dir = join(home, ".codex");
  // The number is a schema version: after an upgrade the older files stay behind unused.
  const newest = names(dir)
    .flatMap((n) => /^state_(\d+)\.sqlite$/.exec(n)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => b - a)[0];
  if (newest === undefined) return [];
  return withDb(Db, join(dir, `state_${newest}.sqlite`), (db) =>
    (db.prepare("SELECT id, cwd, title, created_at, updated_at FROM threads WHERE archived = 0 AND source IN ('cli', 'vscode') AND updated_at > ? ORDER BY updated_at DESC LIMIT ?").all(Math.floor(since / 1000), PER_STORE) as Row[]).map((r) => ({
      engineId: "codex",
      ref: String(r.id),
      cwd: text(r.cwd),
      title: text(r.title),
      lastActivity: Number(r.updated_at) * 1000,
      createdAt: Number(r.created_at) * 1000,
      turn: "idle" as const,
    })),
  );
}

function copilot(Db: Sqlite, home: string, since: number): StoredSession[] {
  return withDb(Db, join(home, ".copilot", "session-store.db"), (db) =>
    (db.prepare("SELECT id, cwd, summary, created_at, updated_at FROM sessions WHERE updated_at > ? ORDER BY updated_at DESC LIMIT ?").all(new Date(since).toISOString(), PER_STORE) as Row[]).map((r) => ({
      engineId: "copilot",
      ref: String(r.id),
      cwd: text(r.cwd),
      title: text(r.summary),
      lastActivity: Date.parse(String(r.updated_at)) || 0,
      createdAt: Date.parse(String(r.created_at)) || undefined,
      turn: "idle" as const,
    })),
  );
}

/**
 * Reads every known session store.
 * @param home User home directory (tests pass a temporary one).
 * @param since Ignore conversations last touched before this time (epoch milliseconds).
 */
export async function readStores(home: string, since: number): Promise<StoreScan> {
  const sessions: StoredSession[] = [];
  const notes: string[] = [];
  const read = (name: string, fn: () => StoredSession[]) => {
    try {
      sessions.push(...fn().sort((a, b) => b.lastActivity - a.lastActivity).slice(0, PER_STORE));
    } catch (err) {
      notes.push(`Could not read ${name} sessions; its format may have changed.`);
      if (process.env.OD_DEBUG === "1") console.error(`[od] ${name} store:`, err);
    }
  };
  read("Claude Code", () => claude(home, since));
  read("Qwen Code", () => qwen(home, since));
  read("Gemini CLI", () => gemini(home, since));
  const Db = await loadSqlite();
  if (!Db) {
    notes.push("Kilo, OpenCode, MiMo, Antigravity, Codex and Copilot sessions need Node 22.13 or newer.");
    return { sessions, notes };
  }
  // OpenCode and its forks follow the XDG data directory on every OS.
  const data = join(home, ".local", "share");
  read("Kilo Code", () => openCodeFamily(Db, "kilo", join(data, "kilo", "kilo.db"), since));
  read("OpenCode", () => openCodeFamily(Db, "opencode", join(data, "opencode", "opencode.db"), since));
  read("MiMo", () => openCodeFamily(Db, "mimo", join(data, "mimocode", "mimocode.db"), since));
  read("Antigravity", () => antigravity(Db, home, since));
  read("Codex", () => codex(Db, home, since));
  read("Copilot", () => copilot(Db, home, since));
  return { sessions, notes };
}
