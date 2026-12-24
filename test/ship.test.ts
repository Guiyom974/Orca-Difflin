/**
 * Tests for shipping a worker's changes (commit, merge, pull request) and reading GitHub issues, through the HTTP
 * API on a real git repository with a local bare `origin`. GitHub itself is replaced by a recording fake `gh`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/core/daemon.js";
import { resolveExecutable } from "../src/core/engines.js";
import { realGitHub, type GitHubRunner } from "../src/core/github.js";
import { OdError } from "../src/core/util.js";
import { startServer, type OdServer } from "../src/server/http.js";
import { rmTemp, tempGitProject } from "./helpers.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.js");

let root: string;
let remote: string;
let d: Daemon;
let srv: OdServer;
const gh = {
  installed: true,
  calls: [] as string[][],
  /** What the fake answers next for `pr create`: a URL, or an error whose stderr is this text. */
  pr: { out: "https://github.com/example/repo/pull/7\n", fail: null as string | null },
  issue: { out: JSON.stringify({ number: 12, title: "Login fails on Safari", body: "Steps:\n1. open", url: "https://github.com/example/repo/issues/12" }), fail: null as string | null },
};
const fakeGh: GitHubRunner = {
  path: () => (gh.installed ? "C:/fake/gh.exe" : null),
  run: async (args) => {
    gh.calls.push(args);
    const which = args[0] === "pr" ? gh.pr : gh.issue;
    if (which.fail) throw new OdError(500, `gh ${args[0]} failed`, which.fail);
    return which.out;
  },
};

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf-8" }).trim();

before(async () => {
  root = tempGitProject();
  remote = mkdtempSync(join(tmpdir(), "od-remote-"));
  sh(remote, "init", "-q", "--bare", "-b", "main");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "push", "-q", "origin", "main");
  d = await Daemon.open(root, { quietMs: 300, github: fakeGh });
  srv = await startServer(d, 0);
  d.url = srv.url;
});

after(async () => {
  await srv.close();
  await d.close();
  for (const dir of [root, remote]) rmTemp(dir);
});

async function api(method: string, path: string, opts: { token?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? d.humanToken}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(srv.url + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function worktree(id: string) {
  return d.workspaces.create({ id, owner: null, taskId: null, isolation: "worktree", branchPrefix: "od/" });
}

test("status explains each action, then commit and merge put the worker's change on the project branch", async () => {
  const ws = await worktree("w-merge");
  let st = (await api("GET", "/api/workspaces/w-merge/ship")).data;
  assert.equal(st.target, "main");
  assert.deepEqual([st.commit.reason, st.merge.reason], ["nothing to commit", "main already has all of this branch's commits"]);

  writeFileSync(join(ws.path, "feature.txt"), "new feature\n", { encoding: "utf-8" });
  st = (await api("GET", "/api/workspaces/w-merge/ship")).data;
  assert.equal(st.uncommitted, 1);
  assert.equal(st.commit.ok, true);
  assert.equal(st.merge.reason, "commit the changes first");
  assert.equal((await api("POST", "/api/workspaces/w-merge/merge", { body: {} })).status, 409);

  const c = await api("POST", "/api/workspaces/w-merge/commit", { body: { message: "Add feature" } });
  assert.equal(c.status, 200);
  assert.match(c.data.commit, /^[0-9a-f]{40}$/);
  st = (await api("GET", "/api/workspaces/w-merge/ship")).data;
  assert.deepEqual([st.ahead, st.uncommitted, st.merge.ok, st.pr.ok], [1, 0, true, true]);

  const m = await api("POST", "/api/workspaces/w-merge/merge", { body: {} });
  assert.equal(m.status, 200);
  assert.equal(m.data.into, "main");
  assert.equal(readFileSync(join(root, "feature.txt"), "utf-8").replace(/\r\n/g, "\n"), "new feature\n");
  assert.match(sh(root, "log", "-1", "--format=%s"), /^Merge od\/w-merge/);
  assert.deepEqual((await api("GET", "/api/workspaces/w-merge/diff")).data, [], "the diff starts after the merged work");
  assert.match((await api("GET", "/api/workspaces/w-merge/ship")).data.merge.reason, /already has all of this branch/);
});

test("a merge is refused while the project folder has edits, and a conflicting merge leaves the project as it was", async () => {
  const ws = await worktree("w-conflict");
  writeFileSync(join(ws.path, "README.md"), "worker version\n", { encoding: "utf-8" });
  await api("POST", "/api/workspaces/w-conflict/commit", { body: { message: "Worker edit" } });

  writeFileSync(join(root, "README.md"), "uncommitted human edit\n", { encoding: "utf-8" });
  sh(root, "add", "README.md");
  assert.equal((await api("GET", "/api/workspaces/w-conflict/ship")).data.merge.reason, "the project folder has uncommitted changes");
  assert.equal((await api("POST", "/api/workspaces/w-conflict/merge", { body: {} })).status, 409);

  sh(root, "commit", "-q", "-m", "Human edit");
  const head = sh(root, "rev-parse", "HEAD");
  const m = await api("POST", "/api/workspaces/w-conflict/merge", { body: {} });
  assert.equal(m.status, 409);
  assert.match(m.data.error, /conflicts in README\.md; nothing was changed/);
  assert.equal(sh(root, "rev-parse", "HEAD"), head, "no merge commit");
  assert.equal(sh(root, "status", "--porcelain", "--untracked-files=no"), "", "merge aborted, nothing left half-merged");
});

test("open pull request pushes the branch to origin and asks gh for a PR into the project branch", async () => {
  const ws = await worktree("w-pr");
  writeFileSync(join(ws.path, "pr.txt"), "for review\n", { encoding: "utf-8" });
  await api("POST", "/api/workspaces/w-pr/commit", { body: { message: "Add pr file" } });
  gh.calls.length = 0;
  const r = await api("POST", "/api/workspaces/w-pr/pr", { body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { url: "https://github.com/example/repo/pull/7", existed: false });
  assert.match(sh(remote, "branch", "--list", "od/w-pr"), /od\/w-pr/, "branch pushed to origin");
  const call = gh.calls[0]!;
  assert.deepEqual(call.slice(0, 6), ["pr", "create", "--head", "od/w-pr", "--base", "main"]);
  assert.equal(call[call.indexOf("--title") + 1], "Add pr file", "title defaults to the commit subject");

  gh.pr.fail = 'a pull request for branch "od/w-pr" into branch "main" already exists:\nhttps://github.com/example/repo/pull/7';
  assert.deepEqual((await api("POST", "/api/workspaces/w-pr/pr", { body: {} })).data, { url: "https://github.com/example/repo/pull/7", existed: true });
  gh.pr.fail = "To get started with GitHub CLI, please run:  gh auth login";
  const signedOut = await api("POST", "/api/workspaces/w-pr/pr", { body: {} });
  assert.deepEqual([signedOut.status, signedOut.data.error], [409, "gh is not signed in: run gh auth login"]);
  gh.pr.fail = null;

  gh.installed = false;
  assert.equal((await api("GET", "/api/workspaces/w-pr/ship")).data.pr.reason, "the GitHub CLI (gh) is not installed");
  gh.installed = true;
});

test("reads a GitHub issue for a new task, with clear errors", async () => {
  const ok = await api("GET", "/api/github/issues/12");
  assert.deepEqual(ok.data, { number: 12, title: "Login fails on Safari", body: "Steps:\n1. open", url: "https://github.com/example/repo/issues/12" });
  assert.deepEqual(gh.calls.at(-1), ["issue", "view", "12", "--json", "number,title,body,url"]);
  assert.equal((await api("GET", "/api/github/issues/abc")).status, 400);
  gh.issue.fail = "GraphQL: Could not resolve to an issue or pull request with the number of 99999.";
  assert.equal((await api("GET", "/api/github/issues/99999")).status, 404);
  gh.issue.fail = null;
  gh.issue.out = "not json";
  assert.equal((await api("GET", "/api/github/issues/12")).status, 502);
});

test("od ship shows status, then commits and merges; od task create --issue fills the task from the issue", async () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "od.js");
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(process.execPath, [cli, ...args], { env: { ...process.env, OD_URL: srv.url, OD_TOKEN: d.humanToken } }, (error, out, err) => resolve({ code: error ? 1 : 0, out, err }));
    });
  const ws = await worktree("w-cli");
  writeFileSync(join(ws.path, "cli.txt"), "from the cli\n", { encoding: "utf-8" });
  const st = await run("ship", "w-cli");
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, /1 uncommitted file\(s\)/);
  assert.match(st.out, /merge\s+no: commit the changes first/);
  const shipped = await run("ship", "w-cli", "--commit", "CLI change", "--merge");
  assert.equal(shipped.code, 0, shipped.err);
  assert.match(shipped.out, /committed [0-9a-f]{10}\nmerged into main/);

  gh.issue.out = JSON.stringify({ number: 12, title: "Login fails on Safari", body: "Steps", url: "https://github.com/example/repo/issues/12" });
  const created = await run("task", "create", "--issue", "#12", "--json");
  assert.equal(created.code, 0, created.err);
  const task = JSON.parse(created.out);
  assert.equal(task.title, "#12 Login fails on Safari");
  assert.match(task.body, /^Steps\n\nFrom https:\/\/github\.com\/example\/repo\/issues\/12$/);
});

test("the real gh runner finds an installed gh and runs it (local command, no network)", { skip: resolveExecutable("gh") === null }, async () => {
  const real = realGitHub();
  assert.ok(real.path());
  assert.match(await real.run(["--version"], root), /gh version \d/);
  const missing = realGitHub({ ...process.env, PATH: "" });
  assert.equal(missing.path(), null);
  await assert.rejects(missing.run(["--version"], root), /not installed/);
});

test("bad commit messages are refused, and agents cannot ship or read issues", async () => {
  await worktree("w-auth");
  assert.equal((await api("POST", "/api/workspaces/w-auth/commit", { body: { message: "  " } })).status, 400);
  assert.equal((await api("POST", "/api/workspaces/w-auth/commit", { body: { message: "x".repeat(501) } })).status, 400);
  assert.equal((await api("POST", "/api/workspaces/w-auth/commit", { body: {} })).status, 400);
  assert.equal((await api("GET", "/api/workspaces/nope/ship")).status, 404);

  const token = d.sessions.spawn({ agentId: "builder", engineId: "fake", workspaceId: "w-auth", taskId: null, cwd: root, file: process.execPath, args: [FAKE], display: "fake", env: { ...(process.env as Record<string, string>) }, hooks: false }).token;
  for (const [method, path] of [
    ["GET", "/api/workspaces/w-auth/ship"],
    ["POST", "/api/workspaces/w-auth/commit"],
    ["POST", "/api/workspaces/w-auth/merge"],
    ["POST", "/api/workspaces/w-auth/pr"],
    ["GET", "/api/github/issues/12"],
  ] as const) {
    assert.equal((await api(method, path, { token, body: method === "POST" ? { message: "m" } : undefined })).status, 403, `${method} ${path} as agent`);
    assert.equal((await api(method, path, { token: null })).status, 401, `${method} ${path} anonymous`);
  }
});
