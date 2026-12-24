#!/usr/bin/env node
/**
 * `od`: the Orca Difflin command line, for the human and for agents (PRD section 12).
 *
 * Inside an agent session the CLI uses OD_URL + OD_TOKEN from the environment (agent scope). Otherwise it finds
 * the project root (the nearest folder with orca-difflin.json) and reads the running daemon's URL and human
 * token from ~/.orca-difflin/daemons/<hash>.json.
 *
 * `od hook <Event>` is the Claude Code hook shim: it must never break Claude, so every failure exits 0 silently,
 * and outside Orca Difflin sessions (no OD_TOKEN) it does nothing at all.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { CONFIG_FILE, MODES, defaultConfig, loadConfig, saveConfig, type Mode } from "../core/config.js";
import { detectEngines, listEngines } from "../core/engines.js";
import { ExternalScanner, type ExternalScan, type ExternalSession } from "../core/external.js";
import { ptyAvailable } from "../core/pty.js";
import { Daemon, daemonInfoFile } from "../core/daemon.js";
import { startServer } from "../server/http.js";
import { OdError, isRecord } from "../core/util.js";

const HELP = `od - Orca Difflin AgentOS

Project
  od init [--mode orca|difflin] [--name N]     create orca-difflin.json here
  od serve [--port P] [--open]                  start the daemon and web UI for this project
  od open                                       open the web UI (sign-in link)
  od mode [orca|difflin]                        show or switch the lens
  od status | agents | sessions | engines | doctor [--all] | whoami

Sessions started elsewhere (VS Code extensions, terminals, Auto-Harness)
  od external                                   list what is open now or was used in the last 24 hours
  od adopt <id> [--permissions P] [--model M]   continue one here (a copy while it is open elsewhere)

Agents and tasks
  od start <agent> [--engine E] [--model M] [--permissions supervised|auto-edits|auto|full|plan] [--prompt P]
  od task list [--ready] | show <id>
  od task create "<title>" [--issue N] [--body B] [--deps a,b] [--assignee id] [--criteria "cmd"]...
                                     --issue N fills title and body from GitHub issue N (needs gh)
  od task update <id> [--status S] [--assignee id] [--title T] [--body B]
  od task done <id> [--note N]       declare done: the daemon runs the checks
  od task dispatch <id> [--engine E] start work according to the mode policy
  od task approve <id>               approve criteria an agent proposed (human)
  od ship <workspace> [--commit "message"] [--merge | --pr [--title T] [--body B]]
                                     without flags: what can be done; merge goes into the project's branch (human)

Team protocol
  od send <agent|human|broadcast> --act request|inform|query|propose|agree|refuse|done --subject S [--body B] [--reply-to ID]
  od inbox                           read unread mail (agents)
  od ask --question Q                ask the human (agents)
  od report --state idle|working|blocked [--message M] [--seq N] [--source S]
  od wait <agent> [--until idle,blocked] [--timeout 600]
  od memory [text]                   read or append to your memory (agents)
  od gate list [--all] | answer <id> <text> | approve <id> | deny <id>

Add --json to any query for raw output.`;

interface Args {
  pos: string[];
  flags: Map<string, string[]>;
  bools: Set<string>;
}

const BOOL_FLAGS = new Set(["json", "ready", "all", "open", "force", "help", "merge", "pr"]);

/** Parses argv into positionals, repeatable `--flag value` pairs and boolean flags. */
function parse(argv: string[]): Args {
  const out: Args = { pos: [], flags: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [name, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (BOOL_FLAGS.has(name) && inline === undefined) out.bools.add(name);
      else {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new OdError(400, `--${name} needs a value`);
        out.flags.set(name, [...(out.flags.get(name) ?? []), v]);
      }
    } else out.pos.push(a);
  }
  return out;
}

const flag = (a: Args, name: string) => a.flags.get(name)?.at(-1);

/** Nearest ancestor folder containing orca-difflin.json. */
function findRoot(from = process.cwd()): string | null {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Connection details: agent env first, then the daemon info file of the enclosing project. */
function connection(): { url: string; token: string; agent: boolean } {
  if (process.env.OD_URL && process.env.OD_TOKEN) return { url: process.env.OD_URL, token: process.env.OD_TOKEN, agent: true };
  // Inside an agent session the human token file must never be used, even if OD_TOKEN was cleared: that would
  // hand the agent human rights (answering its own gates). This stops accidents and cooperative agents only; an
  // agent running as the same OS user can still read the file directly (see README, security model).
  if (process.env.OD_AGENT_ID || process.env.OD_SESSION_ID) throw new OdError(401, "agent sessions use OD_URL and OD_TOKEN; they are missing from this environment");
  const root = findRoot();
  if (!root) throw new OdError(404, `no ${CONFIG_FILE} found here or above; run "od init"`);
  const file = daemonInfoFile(root);
  if (!existsSync(file)) throw new OdError(503, `the daemon is not running for ${root}; run "od serve"`);
  const info: unknown = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
  if (!isRecord(info) || typeof info.url !== "string" || typeof info.token !== "string") throw new OdError(500, "daemon info file is damaged; restart od serve");
  return { url: info.url, token: info.token, agent: false };
}

/** Calls the daemon API and returns parsed JSON, throwing OdError with the server's message on failure. */
async function call(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<unknown> {
  const c = connection();
  let res: Response;
  try {
    res = await fetch(c.url + path, {
      method,
      headers: { Authorization: `Bearer ${c.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new OdError(503, `cannot reach the daemon at ${c.url} (is "od serve" running?)`, err);
  }
  const text = await res.text();
  const data: unknown = text ? JSON.parse(text) : null;
  if (!res.ok) throw new OdError(res.status, isRecord(data) && typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
  return data;
}

function print(a: Args, data: unknown, human: () => string): void {
  console.log(a.bools.has("json") ? JSON.stringify(data, null, 2) : human());
}

type Row = Record<string, unknown>;
const rows = (d: unknown) => (Array.isArray(d) ? (d as Row[]) : []);

const EXTERNAL_STATE: Record<ExternalSession["state"], string> = { blocked: "needs you", working: "working", idle: "idle", open: "open", ended: "closed" };
const ADOPT_WORD = { attach: "attach", copy: "copy", takeover: "take over", resume: "resume" } as const;

/** Sessions outside Orca Difflin: from the daemon when one runs here, otherwise scanned by this process. */
async function externalSessions(): Promise<ExternalScan> {
  const root = findRoot();
  const agent = Boolean(process.env.OD_TOKEN || process.env.OD_AGENT_ID || process.env.OD_SESSION_ID);
  // Agents go through the API, which refuses them; scanning locally here would sidestep that.
  if (agent || (root && Daemon.running(root))) return (await call("GET", "/api/external")) as ExternalScan;
  const cfg = root ? loadConfig(root) : defaultConfig("none");
  return new ExternalScanner(() => listEngines(cfg)).list();
}

function describeExternal(scan: ExternalScan): string {
  const line = (s: ExternalSession) => {
    const what = s.title ?? (s.count > 1 ? `${s.count} windows, nothing in flight` : s.action ? "(no title)" : "nothing in flight");
    const where = [s.host, s.cwd ? basename(s.cwd) : null].filter(Boolean).join(", ");
    return `  ${EXTERNAL_STATE[s.state].padEnd(9)} ${s.engineName.padEnd(18)} ${what.slice(0, 60).padEnd(60)} ${where}\n            ${s.action ? `${ADOPT_WORD[s.action]}: od adopt ${s.id}` : (s.reason ?? "")}`;
  };
  const open = scan.sessions.filter((s) => s.state !== "ended");
  const closed = scan.sessions.filter((s) => s.state === "ended");
  return [
    open.length > 0 ? `Open now\n${open.map(line).join("\n")}` : "No agent sessions are open outside Orca Difflin.",
    ...(closed.length > 0 ? [`Closed in the last 24 hours\n${closed.map(line).join("\n")}`] : []),
    ...scan.notes.map((n) => `Note: ${n}`),
  ].join("\n\n");
}

/** Claude Code hook shim: forward stdin JSON, print the daemon's decision, never fail. */
async function hook(event: string | undefined): Promise<void> {
  if (!event || !process.env.OD_URL || !process.env.OD_TOKEN) return;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += (chunk as Buffer).length;
      if (size > 1024 * 1024) return;
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf-8").trim();
    const payload: unknown = raw ? JSON.parse(raw) : {};
    const kebab = event.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
    if (!/^[a-z-]{1,40}$/.test(kebab)) return;
    const out = await call("POST", `/api/hook/${kebab}`, isRecord(payload) ? payload : {}, 10_000);
    if (isRecord(out) && Object.keys(out).length > 0) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    // A hook must never block or fail the agent: the daemon being down only costs us state updates.
    // OD_DEBUG=1 surfaces the reason on stderr (Claude Code shows hook stderr only in its debug view).
    if (process.env.OD_DEBUG === "1") process.stderr.write(`od hook ${event}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

function openUrl(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

async function serve(a: Args): Promise<void> {
  const root = findRoot();
  if (!root) throw new OdError(404, `no ${CONFIG_FILE} here or above; run "od init" first`);
  const cfg = loadConfig(root);
  const port = flag(a, "port") !== undefined ? Number(flag(a, "port")) : cfg.server.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new OdError(400, "--port must be 0-65535");
  const running = Daemon.running(root);
  if (running) throw new OdError(409, `a daemon is already running for ${root} at ${running.url} (pid ${running.pid}); stop it first`);
  const daemon = await Daemon.open(root);
  let srv;
  try {
    srv = await startServer(daemon, port);
  } catch (err) {
    await daemon.close();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new OdError(409, `port ${port} is busy: another od serve may be running (try --port 0)`);
    throw err;
  }
  const infoFile = daemon.advertise(srv.url);
  const signIn = `${srv.url}/auth?t=${encodeURIComponent(daemon.humanToken)}`;
  console.log(`Orca Difflin ${cfg.mode === "orca" ? "(Orca mode)" : "(Difflin mode)"} for ${root}`);
  console.log(`Open: ${signIn}`);
  console.log(`PTY: ${ptyAvailable() ? "node-pty" : "pipes (install build tools for full terminals)"}  |  Ctrl+C to stop`);
  if (a.bools.has("open")) openUrl(signIn);
  const stop = async () => {
    console.log("\nStopping agents...");
    await srv.close();
    await daemon.close();
    rmSync(infoFile, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

async function main(argv: string[]): Promise<void> {
  const a = parse(argv);
  const [cmd, sub, ...rest] = a.pos;
  if (!cmd || cmd === "help" || a.bools.has("help")) return console.log(HELP);

  switch (cmd) {
    case "hook":
      return hook(sub);
    case "init": {
      const root = process.cwd();
      if (existsSync(join(root, CONFIG_FILE))) throw new OdError(409, `${CONFIG_FILE} already exists`);
      const cfg = defaultConfig(flag(a, "name") ?? basename(root));
      const mode = flag(a, "mode") as Mode | undefined;
      if (mode) {
        if (!MODES.includes(mode)) throw new OdError(400, "--mode must be orca or difflin");
        cfg.mode = mode;
      }
      saveConfig(root, cfg);
      return console.log(`Created ${join(root, CONFIG_FILE)} (${cfg.mode} mode). Next: od serve --open`);
    }
    case "serve":
      return serve(a);
    case "open": {
      const c = connection();
      if (c.agent) throw new OdError(400, "agents cannot open the human UI");
      const url = `${c.url}/auth?t=${encodeURIComponent(c.token)}`;
      openUrl(url);
      return console.log(url);
    }
    case "doctor": {
      const root = findRoot();
      console.log(`node ${process.version}  |  PTY: ${ptyAvailable() ? "node-pty ok" : "missing (pipes fallback)"}  |  project: ${root ?? "none"}`);
      // Outside a project the built-in engines are still worth listing: that is how people check their setup first.
      const cfg = root ? loadConfig(root) : defaultConfig("none");
      const engines = detectEngines(cfg);
      const missing = engines.filter((e) => !e.installed);
      console.log(`\nAgent CLIs found: ${engines.length - missing.length} of ${engines.length}`);
      for (const e of engines) if (e.installed) console.log(`  ok       ${e.name.padEnd(20)} ${e.path}`);
      if (a.bools.has("all")) for (const e of missing) console.log(`  missing  ${e.name.padEnd(20)} ${e.installHint}`);
      else if (missing.length > 0) console.log(`  missing  ${missing.map((e) => e.name).join(", ")}\n           (od doctor --all shows how to install them)`);
      if (root) console.log(`\nDaemon: ${Daemon.running(root) ? "running" : "not running"}`);
      const { sessions } = await externalSessions();
      const open = sessions.filter((s) => s.state !== "ended").reduce((n, s) => n + s.count, 0);
      return console.log(`\nAgent sessions outside Orca Difflin: ${open} open now, ${sessions.filter((s) => s.state === "ended").length} closed in the last 24 hours (od external lists them)`);
    }
    case "mode": {
      if (!sub) {
        const s = (await call("GET", "/api/status")) as Row;
        return console.log(String(s.mode));
      }
      const r = (await call("PUT", "/api/mode", { mode: sub })) as Row;
      return console.log(`mode: ${String((r.config as Row).mode)}`);
    }
    case "status": {
      const s = (await call("GET", "/api/status")) as Row;
      return print(a, s, () => {
        const t = s.tasks as Row;
        const agents = rows(s.agents).map((x) => `  ${String(x.name).padEnd(12)} ${String(x.kind).padEnd(12)} ${String(x.state).padEnd(9)} mail:${String(x.unread)}`);
        return [`${String(s.project)}  [${String(s.mode)} mode, ${String(s.permissions)}, ${String(s.isolation)}]`, `needs you: ${String(s.openGates)}  tasks: ${String(t.doing)} doing, ${String(t.todo)} todo, ${String(t.done)} done`, ...agents].join("\n");
      });
    }
    case "whoami": {
      const w = (await call("GET", "/api/whoami")) as Row;
      const actor = w.actor as Row;
      return print(a, w, () => (actor.kind === "agent" ? `agent ${String(actor.id)} (session ${String(w.sessionId)})` : "human") + `, ${String(w.mode)} mode`);
    }
    case "agents": {
      const d = await call("GET", "/api/agents");
      return print(a, d, () => rows(d).map((x) => `${String(x.id).padEnd(24)} ${String(x.name).padEnd(10)} ${String(x.role).padEnd(14)} ${String(x.engine).padEnd(8)} ${(x.session as Row | null)?.state ?? "offline"}`).join("\n"));
    }
    case "sessions": {
      const d = await call("GET", "/api/sessions");
      return print(a, d, () => rows(d).map((x) => `${String(x.id)}  ${String(x.agentId).padEnd(20)} ${String(x.state).padEnd(9)} ${String(x.display)}`).join("\n"));
    }
    case "engines": {
      const d = await call("GET", "/api/engines");
      return print(a, d, () => rows(d).map((x) => `${x.installed ? "ok     " : "missing"} ${String(x.id).padEnd(10)} ${String(x.name).padEnd(20)} ${x.installed ? "" : String(x.installHint)}`.trimEnd()).join("\n"));
    }
    case "external": {
      const d = await externalSessions();
      return print(a, d, () => describeExternal(d));
    }
    case "adopt": {
      if (!sub) throw new OdError(400, "usage: od adopt <id> (see od external)");
      const s = (await call("POST", `/api/external/${sub}/adopt`, { permissions: flag(a, "permissions"), model: flag(a, "model") })) as Row;
      return print(a, s, () => `${s.attached ? "attached as" : "continuing here as"} ${String(s.agentId)}: ${String(s.display)}`);
    }
    case "start": {
      if (!sub) throw new OdError(400, "usage: od start <agent>");
      const s = (await call("POST", `/api/agents/${sub}/start`, { engine: flag(a, "engine"), model: flag(a, "model"), permissions: flag(a, "permissions"), prompt: flag(a, "prompt") })) as Row;
      return print(a, s, () => `started ${String(s.agentId)} (${String(s.id)}): ${String(s.display)}`);
    }
    case "task":
      return task(a, sub, rest);
    case "ship":
      return ship(a, sub);
    case "send": {
      // The recipient may also be the first word (`od send builder --subject ...`).
      const r = (await call("POST", "/api/messages", { to: flag(a, "to") ?? sub, act: flag(a, "act") ?? "inform", subject: flag(a, "subject"), body: flag(a, "body"), inReplyTo: flag(a, "reply-to") })) as Row;
      return print(a, r, () => (r.status === "escalated" ? `escalated to the human (gate ${String(r.gateId)})` : `delivered ${String((r.message as Row).id)} to ${(r.recipients as string[]).join(", ")}`));
    }
    case "inbox": {
      const d = await call("GET", "/api/inbox");
      return print(a, d, () => (rows(d).length === 0 ? "no new mail" : rows(d).map((m) => `[${String(m.id)}] ${String(m.act).toUpperCase()} from ${String(m.from)}: ${String(m.subject)}\n${String(m.body)}`).join("\n\n")));
    }
    case "ask": {
      const q = flag(a, "question") ?? [sub, ...rest].filter(Boolean).join(" ");
      const g = (await call("POST", "/api/ask", { question: q })) as Row;
      return print(a, g, () => `asked the human (gate ${String(g.id)}); the answer will arrive in your inbox`);
    }
    case "report": {
      const seq = flag(a, "seq");
      const r = (await call("POST", "/api/report", { state: flag(a, "state"), message: flag(a, "message"), seq: seq === undefined ? undefined : Number(seq), source: flag(a, "source") })) as Row;
      return print(a, r, () => (r.applied ? "reported" : "ignored (seq not newer than the last report)"));
    }
    case "wait": {
      if (!sub) throw new OdError(400, "usage: od wait <agent> [--until idle,blocked] [--timeout 600]");
      const timeout = Number(flag(a, "timeout") ?? "600");
      const r = (await call("GET", `/api/wait/${sub}?until=${encodeURIComponent(flag(a, "until") ?? "idle,blocked")}&timeout=${timeout}`, undefined, (timeout + 10) * 1000)) as Row;
      print(a, r, () => (r.reached ? `${sub} is ${String((r.session as Row).state)}` : `timed out after ${timeout}s`));
      if (!r.reached) process.exitCode = 2;
      return;
    }
    case "memory": {
      const text = [sub, ...rest].filter(Boolean).join(" ");
      if (text) {
        await call("POST", "/api/memory", { text });
        return console.log("remembered");
      }
      const me = (await call("GET", "/api/whoami")) as Row;
      const id = (me.actor as Row).id;
      if (!id) throw new OdError(400, "run inside an agent session, or read hive/agents/<id>/memory.md");
      const m = (await call("GET", `/api/memory/${String(id)}`)) as Row;
      return console.log(String(m.memory));
    }
    case "gate":
      return gate(a, sub, rest);
    default:
      throw new OdError(400, `unknown command "${cmd}" (od help)`);
  }
}

/** `od ship <workspace>`: shows what can be done, or commits, merges or opens a pull request (human only). */
async function ship(a: Args, id: string | undefined): Promise<void> {
  if (!id) throw new OdError(400, 'usage: od ship <workspace> [--commit "message"] [--merge | --pr] (workspace ids are in the Changes tab)');
  const base = `/api/workspaces/${encodeURIComponent(id)}`;
  const message = flag(a, "commit");
  const out: string[] = [];
  if (message !== undefined) out.push(`committed ${String(((await call("POST", `${base}/commit`, { message })) as Row).commit).slice(0, 10)}`);
  if (a.bools.has("merge")) out.push(`merged into ${String(((await call("POST", `${base}/merge`, {})) as Row).into)}`);
  if (a.bools.has("pr")) {
    const pr = (await call("POST", `${base}/pr`, { title: flag(a, "title"), body: flag(a, "body") })) as Row;
    out.push(`${pr.existed ? "pull request already open" : "opened pull request"}: ${String(pr.url)}`);
  }
  if (out.length > 0) return console.log(out.join("\n"));
  const st = (await call("GET", `${base}/ship`)) as Row;
  const action = (name: string, v: unknown) => {
    const r = v as { ok: boolean; reason: string | null };
    return `  ${name.padEnd(7)} ${r.ok ? "ready" : `no: ${String(r.reason)}`}`;
  };
  return print(a, st, () =>
    [`${id}: ${st.branch ? `branch ${String(st.branch)}` : "project folder"}, ${String(st.ahead)} commit(s) ahead of ${String(st.target ?? "?")}, ${String(st.uncommitted)} uncommitted file(s)`, action("commit", st.commit), action("merge", st.merge), action("pr", st.pr)].join("\n"),
  );
}

async function task(a: Args, sub: string | undefined, rest: string[]): Promise<void> {
  const id = rest[0];
  const need = () => {
    if (!id) throw new OdError(400, `usage: od task ${sub} <id>`);
    return id;
  };
  const line = (t: Row) => `${String(t.id).padEnd(22)} ${String(t.status).padEnd(10)} ${String(t.assignee ?? "-").padEnd(24)} ${String(t.title)}`;
  switch (sub) {
    case "list":
    case undefined: {
      const d = await call("GET", `/api/tasks${a.bools.has("ready") ? "?ready=1" : ""}`);
      return print(a, d, () => rows(d).map(line).join("\n") || "no tasks");
    }
    case "show": {
      const t = (await call("GET", `/api/tasks/${need()}`)) as Row;
      return print(a, t, () => JSON.stringify(t, null, 2));
    }
    case "create": {
      const deps = flag(a, "deps");
      const ref = flag(a, "issue");
      // A GitHub issue gives the defaults; a title or body typed here still wins.
      const issue = ref ? ((await call("GET", `/api/github/issues/${encodeURIComponent(ref.replace(/^#/, ""))}`)) as Row) : null;
      // Accept the title as a flag or as the remaining words, since `od task create "Fix login"` is what people type.
      const title = flag(a, "title") ?? (rest.length > 0 ? rest.join(" ") : issue ? `#${String(issue.number)} ${String(issue.title)}` : undefined);
      if (!title) throw new OdError(400, 'usage: od task create "<title>" [--issue N] [--body B] [--assignee id] [--criteria "cmd"]...');
      const body = flag(a, "body") ?? (issue ? `${String(issue.body)}\n\nFrom ${String(issue.url)}`.trim() : undefined);
      const t = (await call("POST", "/api/tasks", { title, body, assignee: flag(a, "assignee") ?? null, deps: deps ? deps.split(",").map((s) => s.trim()) : [], criteria: a.flags.get("criteria") })) as Row;
      return print(a, t, () => `created ${String(t.id)}${(t.proposedCriteria as string[]).length > 0 ? " (criteria proposed; the human must approve them)" : ""}`);
    }
    case "update": {
      const patch: Row = {};
      for (const k of ["status", "title", "body"]) if (flag(a, k) !== undefined) patch[k] = flag(a, k);
      if (flag(a, "assignee") !== undefined) patch.assignee = flag(a, "assignee") === "none" ? null : flag(a, "assignee");
      const t = (await call("PATCH", `/api/tasks/${need()}`, patch)) as Row;
      return print(a, t, () => line(t));
    }
    case "done": {
      const t = (await call("POST", `/api/tasks/${need()}/done`, { note: flag(a, "note") })) as Row;
      return print(a, t, () => `${String(t.id)} is ${String(t.status)}: the daemon is running its checks; failures come back as mail`);
    }
    case "dispatch": {
      const r = (await call("POST", `/api/tasks/${need()}/dispatch`, { engine: flag(a, "engine") })) as Row;
      return print(a, r, () => `dispatched to ${String(r.agentId)}${r.sessionId ? ` (session ${String(r.sessionId)})` : ""}`);
    }
    case "approve": {
      const t = (await call("POST", `/api/tasks/${need()}/approve-criteria`)) as Row;
      return print(a, t, () => `criteria: ${(t.doneCriteria as string[]).join(" && ")}`);
    }
    default:
      throw new OdError(400, `unknown task command "${sub}"`);
  }
}

async function gate(a: Args, sub: string | undefined, rest: string[]): Promise<void> {
  if (sub === "list" || sub === undefined) {
    const d = await call("GET", `/api/gates${a.bools.has("all") ? "" : "?status=open"}`);
    return print(a, d, () => rows(d).map((g) => `${String(g.id)}  ${String(g.kind).padEnd(12)} [${(g.options as string[]).join("/")}] ${String(g.title)}`).join("\n") || "nothing needs you");
  }
  const id = rest[0];
  if (!id) throw new OdError(400, `usage: od gate ${sub} <id>`);
  const answer = sub === "approve" ? "approve" : sub === "deny" ? "deny" : sub === "answer" ? rest.slice(1).join(" ") : null;
  if (answer === null) throw new OdError(400, `unknown gate command "${sub}"`);
  const g = (await call("POST", `/api/gates/${id}/answer`, { answer })) as Row;
  print(a, g, () => `answered ${String(g.id)}: ${String(g.answer)}`);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const msg = err instanceof OdError ? err.message : err instanceof Error ? err.message : String(err);
  console.error(`od: ${msg}`);
  process.exitCode = err instanceof OdError && err.status === 503 ? 3 : 1;
});
