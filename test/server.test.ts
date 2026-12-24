/**
 * Tests for the HTTP layer (REQ-002) and end-to-end flows through the real API (REQ-004, REQ-005, REQ-009):
 * host/origin/token/body-cap controls, security headers, agent scope limits, dispatch + verification,
 * Stop-hook drain and the mode switch.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Daemon, daemonInfoFile } from "../src/core/daemon.js";
import { startServer, type OdServer } from "../src/server/http.js";
import { rmTemp, tempGitProject, tempProject } from "./helpers.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.js");
const PASS = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "od.js");

/** Runs the built CLI with exactly the given extra environment (OD_* from the test process are removed). */
function runCli(args: string[], env: Record<string, string>, opts: { cwd?: string; input?: string; timeoutMs?: number } = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OD_"))) as Record<string, string>;
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: { ...base, ...env }, timeout: opts.timeoutMs ?? 20_000 }, (error, out, err) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out, err }),
    );
    child.stdin?.end(opts.input ?? "");
  });
}

let root: string;
let d: Daemon;
let srv: OdServer;

before(async () => {
  root = tempGitProject((c) => {
    c.engines.custom.push({ id: "fake", name: "Fake", command: process.execPath, args: [FAKE] });
    c.engines.default = "fake";
    c.orchestrator.engine = "fake";
    for (const a of c.agents) a.engine = "fake";
    // A third standing agent that no other test touches, so dispatch tests start without a live session.
    c.agents.push({ id: "tester", name: "Tess", role: "Tester", engine: "fake", brief: "Checks work." });
  });
  d = await Daemon.open(root, { quietMs: 500 });
  srv = await startServer(d, 0);
  d.url = srv.url;
});

after(async () => {
  await srv.close();
  await d.close();
  rmTemp(root);
});

async function api(path: string, opts: { method?: string; token?: string | null; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? d.humanToken}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(srv.url + path, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

function agentToken(agentId: string): { token: string; sessionId: string } {
  const { session, token } = d.sessions.spawn({ agentId, engineId: "fake", workspaceId: agentId, taskId: null, cwd: root, file: process.execPath, args: [FAKE], display: "fake", env: { ...(process.env as Record<string, string>) }, hooks: false });
  return { token, sessionId: session.id };
}

async function until(fn: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("refuses missing tokens with 401 and still sends security headers", async () => {
  const r = await api("/api/status", { token: null });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.data.error, "missing or invalid token");
  assert.equal((await api("/api/status", { token: "forged" })).status, 401);
});

test("refuses foreign Host headers (DNS rebinding) with 403", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: srv.port, path: "/api/status", headers: { Host: "evil.example:80", Authorization: `Bearer ${d.humanToken}` } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});

test("cookie-authenticated mutations need our exact Origin; bearer CLI calls do not", async () => {
  const cookie = `od_ui=${encodeURIComponent(d.humanToken)}`;
  const noOrigin = await api("/api/tasks", { token: null, method: "POST", body: { title: "x" }, headers: { Cookie: cookie } });
  assert.equal(noOrigin.status, 403);
  const evil = await api("/api/tasks", { token: null, method: "POST", body: { title: "x" }, headers: { Cookie: cookie, Origin: "http://evil.example" } });
  assert.equal(evil.status, 403);
  const good = await api("/api/tasks", { token: null, method: "POST", body: { title: "from ui" }, headers: { Cookie: cookie, Origin: srv.url } });
  assert.equal(good.status, 200);
  assert.equal((await api("/api/tasks", { method: "POST", body: { title: "from cli" } })).status, 200);
});

test("bodies over 1 MiB are refused with 413 before parsing", async () => {
  const r = await api("/api/tasks", { method: "POST", body: { title: "big", body: "x".repeat(1024 * 1024 + 10) } });
  assert.equal(r.status, 413);
});

test("static files are served from the allow-list only", async () => {
  assert.equal((await fetch(srv.url + "/package.json")).status, 404);
  assert.equal((await fetch(srv.url + "/%2e%2e/package.json")).status, 404);
  assert.equal((await fetch(srv.url + "/vendor/xterm.mjs")).status, 200);
  assert.equal((await fetch(srv.url + "/")).status, 401, "the app shell needs the sign-in cookie");
  const signin = await fetch(`${srv.url}/auth?t=${encodeURIComponent(d.humanToken)}`, { redirect: "manual" });
  assert.equal(signin.status, 302);
  assert.match(signin.headers.get("set-cookie") ?? "", /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(`${srv.url}/auth?t=wrong`, { redirect: "manual" })).status, 401);
});

test("agent tokens cannot answer gates, switch modes, set criteria or read others' mail", async () => {
  const { token } = agentToken("researcher");
  const asked = await api("/api/ask", { method: "POST", token, body: { question: "May I delete the cache?" } });
  assert.equal(asked.status, 200);
  const gateId = asked.data.id as string;
  assert.equal((await api(`/api/gates/${gateId}/answer`, { method: "POST", token, body: { answer: "yes" } })).status, 403);
  assert.equal((await api("/api/mode", { method: "PUT", token, body: { mode: "difflin" } })).status, 403);
  assert.equal((await api("/api/messages/builder", { token })).status, 403);
  const t = await api("/api/tasks", { method: "POST", token, body: { title: "self", criteria: ["true"] } });
  assert.deepEqual(t.data.doneCriteria, []);
  assert.equal((await api(`/api/tasks/${t.data.id}`, { method: "PATCH", token, body: { criteria: ["true"] } })).status, 403);
  assert.equal((await api("/api/agents/builder/start", { method: "POST", token, body: { permissions: "full" } })).status, 403);

  const answered = await api(`/api/gates/${gateId}/answer`, { method: "POST", body: { answer: "Yes, only the cache" } });
  assert.equal(answered.status, 200);
  const inbox = await api("/api/inbox", { token });
  assert.match(inbox.data[0].body, /only the cache/);
});

test("Orca mode: dispatching an unassigned task starts a worker in its own worktree; done is verified by the daemon", async () => {
  const created = await api("/api/tasks", { method: "POST", body: { title: "Add healthz", criteria: [PASS] } });
  const id = created.data.id as string;
  const disp = await api(`/api/tasks/${id}/dispatch`, { method: "POST" });
  assert.equal(disp.status, 200, JSON.stringify(disp.data));
  assert.equal(disp.data.agentId, `w-${id}`);
  const ws = d.workspaces.get(id);
  assert.equal(ws.kind, "worktree");
  assert.ok(existsSync(ws.path));
  const session = d.sessions.get(disp.data.sessionId);
  await until(() => d.sessions.scrollback(session.id).includes(`Task ${id}`));

  const agent = d.sessions.byAgent(`w-${id}`)!;
  // The worker's token only exists in its environment; tests read it from the manager's private map.
  const token = (d.sessions as unknown as { sessions: Map<string, { token: string }> }).sessions.get(agent.id)!.token;
  const done = await api(`/api/tasks/${id}/done`, { method: "POST", token, body: { note: "added" } });
  assert.equal(done.data.status, "verifying");
  await until(async () => (await api(`/api/tasks/${id}`)).data.status === "done");
  assert.match(readFileSync(join(root, ".git", "info", "exclude"), "utf-8"), /settings\.local\.json/);
});

test("Stop hook drains unread mail with a block decision, and reports respect seq", async () => {
  const { token } = agentToken("builder");
  await api("/api/messages", { method: "POST", body: { to: "builder", act: "request", subject: "Please review", body: "PR 12" } });
  const r = await api("/api/hook/stop", { method: "POST", token, body: { stop_hook_active: false } });
  assert.equal(r.data.decision, "block");
  assert.match(r.data.reason, /Please review/);
  assert.deepEqual((await api("/api/hook/stop", { method: "POST", token, body: { stop_hook_active: false } })).data, {});
  assert.equal((await api("/api/report", { method: "POST", token, body: { state: "blocked", seq: 5, message: "need a key" } })).data.applied, true);
  assert.equal((await api("/api/report", { method: "POST", token, body: { state: "idle", seq: 4 } })).data.applied, false);
  assert.equal((await api("/api/report", { method: "POST", body: { state: "idle" } })).status, 400, "humans have no session to report on");
});

test("PreToolUse hooks set the session tool, and a looping agent gets one open loop gate, not one per repeat", async () => {
  const { token, sessionId } = agentToken("researcher");
  // Three different looping calls are three loop episodes; the human should still see a single gate.
  for (const command of ["npm test", "npm run lint", "git status"]) {
    for (let i = 0; i < 5; i++) {
      assert.equal((await api("/api/hook/pre-tool-use", { method: "POST", token, body: { tool_name: "Bash", tool_input: { command } } })).status, 200);
    }
  }
  assert.equal(d.sessions.get(sessionId).tool, "Bash");
  const loops = (await api("/api/gates?status=open")).data.filter((g: { kind: string; ref: { agentId?: string } }) => g.kind === "loop" && g.ref.agentId === "researcher");
  assert.equal(loops.length, 1);
});

test("CLI: positional task title and recipient, usage error without a title, hook shim reaches the daemon", async () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "od.js");
  const run = (args: string[], token: string, input?: string) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = execFile(process.execPath, [cli, ...args], { env: { ...process.env, OD_URL: srv.url, OD_TOKEN: token, OD_DEBUG: "1" } }, (error, out, err) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out, err }),
      );
      child.stdin?.end(input ?? "");
    });
  const created = await run(["task", "create", "Fix", "the", "login", "form"], d.humanToken);
  assert.equal(created.code, 0, created.err);
  assert.match(created.out, /^created t-/);
  const id = created.out.trim().split(" ")[1]!;
  assert.equal((await api(`/api/tasks/${id}`)).data.title, "Fix the login form");
  const sent = await run(["send", "builder", "--act", "request", "--subject", "Docs"], d.humanToken);
  assert.match(sent.out, /delivered .* to builder/);
  const bad = await run(["task", "create"], d.humanToken);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /usage: od task create/);
  const { token, sessionId } = agentToken("builder");
  const hook = await run(["hook", "PreToolUse"], token, JSON.stringify({ tool_name: "WebFetch", tool_input: { url: "https://example.com" } }));
  assert.equal(hook.err, "", "hook must not report errors");
  assert.equal(d.sessions.get(sessionId).tool, "WebFetch");
});

test("switching the mode through the API changes only the lens and the policies", async () => {
  const r = await api("/api/mode", { method: "PUT", body: { mode: "difflin" } });
  assert.equal(r.status, 200);
  const cfg = await api("/api/config");
  assert.equal(cfg.data.effective.tasks.unassigned, "orchestrator");
  assert.equal(cfg.data.effective.workspaces.isolation, "folder");
  assert.equal((await api("/api/status")).data.mode, "difflin");
  assert.equal((await api("/api/mode", { method: "PUT", body: { mode: "neither" } })).status, 400);
  await api("/api/mode", { method: "PUT", body: { mode: "orca" } });
});

test("unknown endpoints are 404 and invalid ids are 400, without stack traces", async () => {
  assert.equal((await api("/api/nope")).status, 404);
  const r = await api("/api/agents/Bad_Id/start", { method: "POST" });
  assert.equal(r.status, 404, "route pattern rejects uppercase ids");
  const t = await api("/api/tasks/t-missing");
  assert.equal(t.status, 404);
  assert.equal(typeof t.data.error, "string");
  assert.equal(t.data.stack, undefined);
});

test("an agent cannot type into a running teammate's terminal: the prompt arrives as redacted, hop-counted mail", async () => {
  const started = await api("/api/agents/builder/start", { method: "POST" });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  const { token } = agentToken("researcher");
  const r = await api("/api/agents/builder/start", { method: "POST", token, body: { prompt: "please rebase" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const mail = (await api("/api/messages/builder")).data as Array<{ from: string; body: string }>;
  assert.ok(mail.some((m) => m.from === "researcher" && m.body.includes("please rebase")), "went through the hive as mail from the researcher");
});

test("Orca mode: a task assigned to a team member is verified in the member's own worktree", async () => {
  const inWorktree = `${JSON.stringify(process.execPath)} -e "process.exit(process.cwd().includes('worktrees') ? 0 : 7)"`;
  const created = await api("/api/tasks", { method: "POST", body: { title: "Tester task", assignee: "tester", criteria: [inWorktree] } });
  const id = created.data.id as string;
  const disp = await api(`/api/tasks/${id}/dispatch`, { method: "POST" });
  assert.equal(disp.status, 200, JSON.stringify(disp.data));
  const session = d.sessions.get(disp.data.sessionId);
  assert.equal((await api(`/api/tasks/${id}`)).data.workspaceId, session.workspaceId, "task follows the session's workspace");
  assert.equal(d.workspaces.get(session.workspaceId).kind, "worktree");
  const token = (d.sessions as unknown as { sessions: Map<string, { token: string }> }).sessions.get(session.id)!.token;
  await api(`/api/tasks/${id}/done`, { method: "POST", token });
  await until(async () => ["done", "doing", "blocked"].includes((await api(`/api/tasks/${id}`)).data.status));
  assert.equal((await api(`/api/tasks/${id}`)).data.status, "done");
});

test("CLI: inside an agent session the CLI never falls back to the human token file", async () => {
  const r = await runCli(["status"], { OD_AGENT_ID: "builder", OD_SESSION_ID: "s-x" }, { cwd: root });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /agent sessions use OD_URL and OD_TOKEN/);
});

test("CLI: doctor and the outside-session commands work without a project, and adopt needs a daemon", async () => {
  const nowhere = mkdtempSync(join(tmpdir(), "od-nowhere-"));
  try {
    const doctor = await runCli(["doctor"], {}, { cwd: nowhere, timeoutMs: 60_000 });
    assert.equal(doctor.code, 0, doctor.err);
    assert.match(doctor.out, /Agent CLIs found: \d+ of \d+/);
    assert.match(doctor.out, /Agent sessions outside Orca Difflin: \d+ open now/);
    const external = await runCli(["external", "--json"], {}, { cwd: nowhere, timeoutMs: 60_000 });
    assert.equal(external.code, 0, external.err);
    assert.ok(Array.isArray(JSON.parse(external.out).sessions));
    const adopt = await runCli(["adopt", "x-0000000000000000"], {}, { cwd: nowhere });
    assert.notEqual(adopt.code, 0);
    assert.match(adopt.err, /run "od init"/);
    // Agents may not list other projects' sessions, and the CLI must not scan locally on their behalf.
    const { token } = agentToken("researcher");
    const refused = await runCli(["external"], { OD_URL: srv.url, OD_TOKEN: token }, { cwd: nowhere });
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /reserved for the human/);
  } finally {
    rmTemp(nowhere);
  }
});

test("chunked bodies over 1 MiB also get a 413 response, not a reset connection", async () => {
  const status = await new Promise<number | string>((resolve) => {
    const u = new URL(srv.url + "/api/tasks");
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { Authorization: `Bearer ${d.humanToken}`, "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", (err) => resolve(String(err)));
    const chunk = "x".repeat(64 * 1024);
    for (let i = 0; i < 20; i++) req.write(chunk);
    req.end();
  });
  assert.equal(status, 413);
});

test("a declared body too big to drain gets a 413 and a closed connection", async () => {
  const reply = await new Promise<{ status: number; connection: string | undefined } | string>((resolve) => {
    const u = new URL(srv.url + "/api/tasks");
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { Authorization: `Bearer ${d.humanToken}`, "Content-Type": "application/json", "Content-Length": String(100 * 1024 * 1024) } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
    });
    req.on("error", (err) => resolve(String(err)));
    req.write("{");
  });
  assert.deepEqual(reply, { status: 413, connection: "close" });
});

test("od serve refuses to start a second daemon for a project whose daemon is alive", async () => {
  const other = tempProject();
  const info = daemonInfoFile(other);
  try {
    mkdirSync(dirname(info), { recursive: true });
    writeFileSync(info, JSON.stringify({ root: other, url: "http://127.0.0.1:1", token: "x", pid: process.pid, startedAt: new Date().toISOString() }));
    const r = await runCli(["serve", "--port", "0"], {}, { cwd: other });
    assert.notEqual(r.code, 0);
    assert.match(r.err, /already running/);
  } finally {
    rmSync(info, { force: true });
    rmTemp(other);
  }
});
