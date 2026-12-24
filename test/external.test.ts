/**
 * Tests for sessions outside Orca Difflin, from the rules that decide what may be done with one (correlate) to
 * bringing one in through the real API with a fake CLI and a fake Auto-Harness server.
 *
 * The rule that matters most: two programs never write to the same conversation. An open session is copied, taken
 * over only when idle, or shared live; it is never simply resumed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { attachAutoHarness, autoHarnessPorts, listAutoHarness, type AutoHarnessSession } from "../src/core/auto-harness.js";
import { defaultConfig } from "../src/core/config.js";
import { Daemon } from "../src/core/daemon.js";
import { listEngines } from "../src/core/engines.js";
import { ExternalScanner, correlate, type CorrelateInput, type ExternalScan, type ScanSources } from "../src/core/external.js";
import type { AgentProcess, Proc } from "../src/core/processes.js";
import type { StoredSession } from "../src/core/session-stores.js";
import { startServer, type OdServer } from "../src/server/http.js";
import { rmTemp, tempProject } from "./helpers.js";

const NOW = Date.now();
const engines = listEngines(defaultConfig("x"));

const stored = (engineId: string, ref: string, more: Partial<StoredSession> = {}): StoredSession => ({ engineId, ref, cwd: "/w", title: ref, lastActivity: NOW, turn: "idle", ...more });
const agent = (pid: number, engineId: string, host: string, more: Partial<AgentProcess> = {}): AgentProcess => ({ pid, engineId, host, startedAt: NOW - 60_000, own: false, ...more });

function run(more: Partial<CorrelateInput>) {
  return correlate({
    engines,
    agents: [],
    stored: [],
    harness: [],
    own: { pids: new Set(), adopted: new Set(), live: [] },
    installed: new Set(engines.map((e) => e.id)),
    folderExists: () => true,
    ...more,
  }).map((t) => t.session);
}

// ------------------------------------------------------------------ rules

test("closed sessions resume; open ones are copied, or taken over only when idle if the CLI cannot copy", () => {
  const agents = [agent(1, "kilo", "VS Code extension"), agent(2, "agy", "VS Code extension")];
  const list = run({ agents, stored: [stored("codex", "closed-1"), stored("kilo", "kilo-open", { turn: "working" }), stored("agy", "agy-idle"), stored("agy", "agy-busy", { turn: "working" })] });
  const got = Object.fromEntries(list.map((s) => [s.title, [s.state, s.action, s.host]]));
  assert.deepEqual(got, {
    "closed-1": ["ended", "resume", null],
    "kilo-open": ["working", "copy", "VS Code extension"],
    "agy-idle": ["idle", "takeover", "VS Code extension"],
    "agy-busy": ["working", null, "VS Code extension"],
  });
  assert.match(list.find((s) => s.title === "agy-busy")!.reason!, /busy/);
  assert.equal(list.at(-1)!.state, "ended", "open sessions come first");
});

test("liveness is exact where the CLI records its process, and errs towards open where it does not", () => {
  const claude = { tracksPid: true };
  const agents = [agent(7, "claude", "VS Code extension"), agent(8, "kilo", "Terminal", { startedAt: NOW - 1000 })];
  const list = run({
    agents,
    stored: [
      stored("claude", "claude-open", { ...claude, pid: 7 }),
      stored("claude", "claude-closed", claude),
      stored("claude", "claude-dead", { ...claude, pid: 999 }),
      stored("kilo", "kilo-recent"),
      stored("kilo", "kilo-before", { lastActivity: NOW - 3600_000 }),
    ],
  });
  assert.deepEqual(Object.fromEntries(list.map((s) => [s.title, s.action])), {
    "claude-open": "copy",
    "claude-closed": "resume",
    "claude-dead": "resume",
    "kilo-recent": "copy",
    "kilo-before": "resume",
  });
});

test("says why a session cannot be continued", () => {
  const reasonOf = (more: Partial<CorrelateInput>) => {
    const [s] = run(more);
    assert.equal(s!.action, null);
    return s!.reason!;
  };
  assert.match(reasonOf({ stored: [stored("kilo", "ses_abcdef")], installed: new Set() }), /Install the Kilo Code command first/);
  assert.match(reasonOf({ stored: [stored("kilo", "ses_abcdef")], folderExists: () => false }), /folder no longer exists/);
  assert.match(reasonOf({ stored: [stored("zai", "abcdef")] }), /cannot continue/);
  assert.match(reasonOf({ stored: [stored("kilo", "--dangerous flag")] }), /cannot continue/, "a reference that could be read as a flag never gets a button");
});

test("leaves out what this daemon runs, and groups programs with nothing in flight", () => {
  const own = { pids: new Set([1]), adopted: new Set(["kilo:ses_adopted"]), live: [{ engineId: "codex", cwd: "/w/", startedAt: NOW - 1000 }] };
  const agents = [agent(1, "claude", "Terminal", { own: true }), agent(2, "agy", "VS Code extension"), agent(3, "agy", "VS Code extension"), agent(4, "gemini", "Orca Difflin")];
  const list = run({
    own,
    agents,
    stored: [
      stored("claude", "our-own", { tracksPid: true, pid: 1 }),
      stored("kilo", "ses_adopted"),
      stored("codex", "codex-ours", { createdAt: NOW }),
      stored("codex", "codex-before", { createdAt: NOW - 3600_000 }),
      stored("codex", "codex-elsewhere", { createdAt: NOW, cwd: "/other" }),
    ],
  });
  assert.deepEqual(list.map((s) => [s.engineId, s.title, s.count]), [["agy", null, 2], ["codex", "codex-before", 1], ["codex", "codex-elsewhere", 1]]);
});

test("Auto-Harness sessions attach live and replace what the process scan saw inside it; titles are redacted", () => {
  const harness: AutoHarnessSession[] = [{ port: 1, id: "abcd1234", engineId: "claude", cwd: "/h" }];
  const key = `sk-ant-api03-${"a".repeat(40)}`;
  const list = run({ harness, agents: [agent(1, "claude", "Auto-Harness")], stored: [stored("kilo", "ses_secret", { title: `use ${key}\n now` })] });
  assert.deepEqual(list.map((s) => [s.host, s.action]), [["Auto-Harness", "attach"], [null, "resume"]]);
  assert.doesNotMatch(JSON.stringify(list), /sk-ant/);
  assert.doesNotMatch(list[1]!.title!, /\n/);
});

// ------------------------------------------------------------------ scanner

test("the scanner shares one scan, probes Auto-Harness only when it runs, and offers nothing without a process list", async () => {
  let scans = 0;
  let probes = 0;
  let procs: Proc[] | null = [];
  const sources: ScanSources = {
    processes: async () => {
      scans += 1;
      if (!procs) throw new Error("denied");
      return procs;
    },
    stores: async () => ({ sessions: [stored("claude", "a-closed-one", { cwd: tmpdir(), tracksPid: true })], notes: ["a note"] }),
    harness: async () => {
      probes += 1;
      return [];
    },
  };
  // A custom engine stands in for the CLI, so the test does not depend on what is installed here.
  const list = engines.map((e) => (e.id === "claude" ? { ...e, command: process.execPath } : e));
  const scanner = new ExternalScanner(() => list, undefined, sources);
  const [a, b] = await Promise.all([scanner.list(), scanner.list()]);
  assert.deepEqual(a, b);
  await scanner.list();
  assert.equal(scans, 1, "concurrent and quickly repeated calls share a scan");
  assert.equal(probes, 0);
  assert.equal(a.sessions[0]!.action, "resume");
  assert.deepEqual(a.notes, ["a note"]);

  procs = [{ pid: 1, ppid: 0, name: "python", path: "", command: "python backend.py", startedAt: 1 }];
  scanner.invalidate();
  await scanner.list();
  assert.equal(probes, 1);

  procs = null;
  scanner.invalidate();
  const blind = await scanner.list();
  assert.equal(blind.sessions[0]!.action, null, "it might still be open, so resuming it is not offered");
  assert.match(blind.notes[0]!, /Could not list running programs/);
});

test("a scan that was already running when something changed is not served as current", async () => {
  let release = () => {};
  let scans = 0;
  const sources: ScanSources = {
    processes: async () => [],
    stores: async () => {
      scans += 1;
      if (scans === 1) await new Promise<void>((r) => (release = r));
      return { sessions: [], notes: [`scan ${scans}`] };
    },
    harness: async () => [],
  };
  const scanner = new ExternalScanner(() => engines, undefined, sources);
  const early = scanner.list();
  await until(() => scans === 1, "the first scan to start");
  scanner.invalidate();
  const late = scanner.list();
  release();
  await early;
  assert.deepEqual((await late).notes, ["scan 2"]);
});

// ------------------------------------------------------------------ Auto-Harness

/** A stand-in for Auto-Harness's backend.py: same messages, and a record of everything it received. */
async function fakeHarness() {
  const received: Array<Record<string, unknown>> = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws" });
  await new Promise((r) => wss.once("listening", r));
  let viewer: WebSocket | null = null;
  const id = "abcd1234";
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "cli_profiles", profiles: {} }));
    ws.send(JSON.stringify({ type: "sessions", sessions: [{ id, cli: "antigravity", cwd: "D:\\w", alive: true }, { id: "dead0000", cli: "claude", alive: false }, { id: "../../etc", cli: "claude" }] }));
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      received.push(m);
      if (m.type === "select_session" && m.session_id === id) {
        viewer = ws;
        ws.send(JSON.stringify({ type: "output_replay", session_id: id, data: "earlier output" }));
        ws.send(JSON.stringify({ type: "output", session_id: "other", data: "NOT OURS" }));
      }
      if (m.type === "input") ws.send(JSON.stringify({ type: "output", session_id: id, data: `echo:${String(m.data)}` }));
    });
  });
  return {
    port: (wss.address() as AddressInfo).port,
    received,
    push: (m: Record<string, unknown>) => viewer?.send(JSON.stringify({ session_id: id, ...m })),
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

async function until(fn: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("Auto-Harness client: lists live sessions, shares the terminal, and only detaches", async () => {
  const h = await fakeHarness();
  try {
    assert.deepEqual(await listAutoHarness(h.port), [{ port: h.port, id: "abcd1234", engineId: "agy", cwd: "D:\\w" }]);
    const pty = await attachAutoHarness(h.port, "abcd1234");
    let out = "";
    let exited = false;
    pty.onData((d) => (out += d));
    pty.onExit(() => (exited = true));
    assert.equal(pty.pid, 0);
    assert.match(out, /earlier output/, "output that arrived before anyone listened is kept");
    pty.resize(100, 30);
    pty.write("hi");
    await until(() => out.includes("echo:hi"), "the echo");
    assert.doesNotMatch(out, /NOT OURS/);
    pty.kill();
    await until(() => exited, "the detach");
    assert.deepEqual([...new Set(h.received.map((m) => m.type))].sort(), ["input", "resize", "select_session"], "nothing that closes or changes the session is ever sent");
  } finally {
    await h.close();
  }
});

test("Auto-Harness client: the CLI ending there ends the view here; a silent or missing server fails cleanly", async () => {
  const h = await fakeHarness();
  const pty = await attachAutoHarness(h.port, "abcd1234");
  let exited = false;
  pty.onExit(() => (exited = true));
  h.push({ type: "status", alive: false });
  await until(() => exited, "the exit");
  await assert.rejects(attachAutoHarness(h.port, "ffff0000"), /did not answer/);
  await h.close();
  assert.deepEqual(await listAutoHarness(h.port), []);
  await assert.rejects(attachAutoHarness(h.port, "abcd1234"), /did not answer/);
});

test("Auto-Harness ports: the environment override comes first and nonsense is ignored", () => {
  assert.deepEqual(autoHarnessPorts({}), [8560, 8765]);
  assert.deepEqual(autoHarnessPorts({ AUTOHARNESS_PORT: "9000" }), [9000, 8560, 8765]);
  assert.deepEqual(autoHarnessPorts({ AUTOHARNESS_PORT: "-1; rm" }), [8560, 8765]);
});

// ------------------------------------------------------------------ API

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.js");
const savedPath = process.env.PATH;
let root: string;
let folder: string;
let bin: string;
let d: Daemon;
let srv: OdServer;
/** What the fake OS and the fake session stores report; tests change it. */
const world = { procs: [] as Proc[], stored: [] as StoredSession[], harness: [] as AutoHarnessSession[] };

before(async () => {
  root = tempProject();
  folder = mkdtempSync(join(tmpdir(), "od-elsewhere-"));
  // Fake `kilo` and `agy` commands that run the fake agent, so adopting exercises the real launch path.
  bin = mkdtempSync(join(tmpdir(), "od-bin-"));
  for (const name of ["kilo", "agy"]) {
    writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${FAKE}" %*\r\n`, { encoding: "utf-8" });
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { encoding: "utf-8" });
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
  d = await Daemon.open(root, {
    quietMs: 300,
    scanSources: { processes: async () => world.procs, stores: async () => ({ sessions: world.stored, notes: [] }), harness: async () => world.harness },
  });
  srv = await startServer(d, 0);
  d.url = srv.url;
});

after(async () => {
  await srv.close();
  await d.close();
  process.env.PATH = savedPath;
  for (const dir of [root, folder, bin]) rmTemp(dir);
});

async function api(method: string, path: string, opts: { token?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? d.humanToken}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(srv.url + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

function agentToken(agentId: string): string {
  return d.sessions.spawn({ agentId, engineId: "fake", workspaceId: agentId, taskId: null, cwd: root, file: process.execPath, args: [FAKE], display: "fake", env: { ...(process.env as Record<string, string>) }, hooks: false }).token;
}

/** Changes what the fake computer reports. Only this clears the scan cache by hand; the daemon must do the rest. */
function setWorld(next: Partial<typeof world>): void {
  Object.assign(world, { procs: [], stored: [], harness: [] }, next);
  d["external"].invalidate();
}

/** Puts one Kilo session in the world; `open` says whether Kilo is running in a VS Code extension. */
function world1(ref: string, open: boolean): void {
  setWorld({
    stored: [stored("kilo", ref, { cwd: folder, title: "Other project work" })],
    procs: open
      ? [
          { pid: 900001, ppid: 0, name: "code", path: "", command: "Code.exe --utility-sub-type=node.mojom.NodeService --inspect-port=0", startedAt: 1 },
          { pid: 900002, ppid: 900001, name: "kilo", path: "", command: "kilo serve", startedAt: 2 },
        ]
      : [],
  });
}

async function only(): Promise<ExternalScan["sessions"][number]> {
  const scan = (await api("GET", "/api/external")).data as ExternalScan;
  assert.equal(scan.sessions.length, 1);
  return scan.sessions[0]!;
}

test("API: an open session continues as a copy in its own folder, asking first, and writes nothing there", async () => {
  world1("ses_open0001", true);
  const s = await only();
  assert.equal(s.action, "copy");
  const r = await api("POST", `/api/external/${s.id}/adopt`, { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.display, /--session ses_open0001 --fork .*\[supervised\]/);
  assert.equal(r.data.cwd, folder);
  assert.equal(r.data.attached, false);
  await until(() => d.sessions.scrollback(r.data.id).includes("fake>"), "the fake CLI to start");
  d.sessions.input(r.data.id, "args\r");
  await until(() => d.sessions.scrollback(r.data.id).includes("args=--session ses_open0001 --fork"), "its arguments");
  assert.equal(existsSync(join(folder, ".claude")), false);
  const view = (await api("GET", "/api/agents")).data.find((a: { id: string }) => a.id === r.data.agentId);
  assert.equal(view.kind, "visitor");
  assert.equal(view.name, "Other project work");
  assert.equal("adopted" in view, false);
  assert.equal((await only()).action, "copy", "the original is untouched, so it stays on the list");
  d.sessions.stop(r.data.id);
});

test("API: a closed session is resumed once, can be stopped, reappears, and the visitor can be removed", async () => {
  world1("ses_closed01", false);
  const s = await only();
  assert.equal(s.action, "resume");
  const r = await api("POST", `/api/external/${s.id}/adopt`, { body: { permissions: "full" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.display, /--auto --session ses_closed01 +\[full\]/);
  assert.deepEqual((await api("GET", "/api/external")).data.sessions, [], "it is on the roster now");
  assert.equal((await api("POST", `/api/external/${s.id}/adopt`, { body: {} })).status, 404, "so it cannot get a second writer");

  const visitor = `/api/agents/${r.data.agentId}`;
  assert.equal((await api("DELETE", visitor)).status, 409, "not while it runs");
  await api("POST", `/api/sessions/${r.data.id}/stop`);
  await until(() => d.sessions.get(r.data.id).state === "exited", "the stop");
  const ended = (await api("GET", "/api/agents")).data.find((a: { id: string }) => a.id === r.data.agentId);
  assert.equal(ended.session.state, "exited", "its last screen stays available");
  assert.equal((await only()).id, s.id, "and the conversation can be brought in again");
  assert.equal((await api("POST", `${visitor}/start`, { body: {} })).status, 409);
  assert.equal((await api("DELETE", visitor)).status, 200);
  assert.equal((await api("DELETE", visitor)).status, 404);
  assert.ok(!d.sessions.list().some((x) => x.agentId === r.data.agentId), "no trace of it is left for agents to list");
  assert.equal((await api("DELETE", "/api/agents/builder")).status, 404, "team members are not removable this way");
});

test("API: two quick requests for one session start it once", async () => {
  world1("ses_twice001", false);
  const s = await only();
  const both = await Promise.all([1, 2].map(() => api("POST", `/api/external/${s.id}/adopt`, { body: {} })));
  const started = d.sessions.list().filter((x) => x.display.includes("ses_twice001"));
  for (const x of started) d.sessions.stop(x.id);
  assert.equal(started.length, 1);
  const [ok, refused] = both.map((r) => r.status).sort();
  assert.equal(ok, 200);
  // Which refusal depends on whether the second request's scan already saw the first one's session.
  assert.ok(refused === 404 || refused === 409, String(refused));
});

test("API: outside sessions are for the human only, before and after they are brought in", async () => {
  world1("ses_private1", false);
  const s = await only();
  const token = agentToken("researcher");
  assert.equal((await api("GET", "/api/external", { token: null })).status, 401);
  assert.equal((await api("GET", "/api/external", { token })).status, 403);
  assert.equal((await api("POST", `/api/external/${s.id}/adopt`, { token, body: {} })).status, 403);
  assert.equal((await api("DELETE", "/api/agents/v-x", { token })).status, 403);

  const r = (await api("POST", `/api/external/${s.id}/adopt`, { body: {} })).data;
  for (const path of ["/api/agents", "/api/sessions", "/api/status"]) {
    const { status, data } = await api("GET", path, { token });
    assert.equal(status, 200);
    assert.doesNotMatch(JSON.stringify(data), /Other project work|od-elsewhere/, `${path} hides it from agents`);
  }
  assert.equal((await api("GET", `/api/sessions/${r.id}`, { token })).status, 404);
  assert.equal((await api("POST", `/api/agents/${r.agentId}/start`, { token, body: {} })).status, 404);
  assert.equal((await api("GET", `/api/wait/${r.agentId}?timeout=1`, { token })).status, 404);
  d.sessions.stop(r.id);
});

test("API: refuses unknown sessions, bad options and sessions that cannot be continued, with the reason", async () => {
  world1("ses_refuse01", false);
  const s = await only();
  const visitors = () => d.agents().filter((a) => a.kind === "visitor").length;
  const before = visitors();
  assert.equal((await api("POST", "/api/external/x-0000000000000000/adopt", { body: {} })).status, 404);
  assert.equal((await api("POST", `/api/external/${s.id}/adopt`, { body: { permissions: "root" } })).status, 400);
  assert.equal((await api("POST", `/api/external/${s.id}/adopt`, { body: { model: "--yolo" } })).status, 400);
  setWorld({
    stored: [stored("agy", "busy-conversation", { cwd: folder, turn: "working" })],
    procs: [{ pid: 900003, ppid: 0, name: "agy", path: "", command: "agy", startedAt: 1 }],
  });
  const busy = await only();
  const r = await api("POST", `/api/external/${busy.id}/adopt`, { body: {} });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /busy/);
  assert.equal(visitors(), before, "a refused request leaves nothing on the roster");
});

test("API: an Auto-Harness session is shared live, and stopping it only disconnects", async () => {
  const h = await fakeHarness();
  try {
    setWorld({
      procs: [{ pid: 900004, ppid: 0, name: "python", path: "", command: "python backend.py", startedAt: 1 }],
      harness: [{ port: h.port, id: "abcd1234", engineId: "agy", cwd: folder }],
    });
    const s = await only();
    assert.equal(s.action, "attach");
    const r = await api("POST", `/api/external/${s.id}/adopt`, { body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.attached, true);
    assert.equal((await api("POST", `/api/sessions/${r.data.id}/prompt`, { body: { text: "hello there" } })).status, 200);
    await until(() => h.received.some((m) => m.type === "input" && m.data === "hello there"), "the prompt to reach Auto-Harness");
    await api("POST", `/api/sessions/${r.data.id}/stop`);
    await until(() => d.sessions.get(r.data.id).state === "exited", "the disconnect");
    assert.ok(h.received.every((m) => ["select_session", "input", "resize"].includes(String(m.type))));
    assert.equal((await only()).action, "attach", "it is still running there");
  } finally {
    setWorld({});
    await h.close();
  }
});
