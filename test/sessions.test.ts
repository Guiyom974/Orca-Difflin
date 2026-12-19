/**
 * Tests for PTY sessions (REQ-011, REQ-006): real processes, prompt delivery, heuristic states,
 * seq-ordered reports, hook mapping and wait().
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { EventBus } from "../src/core/events.js";
import { SessionManager, stripAnsi, type SessionInfo } from "../src/core/sessions.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.js");

function start(mgr: SessionManager, prompt?: string) {
  return mgr.spawn({
    agentId: "rui",
    engineId: "fake",
    workspaceId: "w",
    taskId: null,
    cwd: tmpdir(),
    file: process.execPath,
    args: [FAKE],
    display: "node fake-agent",
    env: { ...(process.env as Record<string, string>) },
    hooks: false,
    initialPrompt: prompt,
  });
}

async function until(fn: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("spawns in a PTY, injects OD_* env, delivers the initial prompt when quiet, and goes idle", async () => {
  const bus = new EventBus(null);
  const mgr = new SessionManager(bus, 600);
  try {
    const { session, token } = start(mgr, "env");
    assert.ok(token.length > 30);
    assert.equal(mgr.byToken(token)?.id, session.id);
    await until(() => stripAnsi(mgr.scrollback(session.id)).includes("token=set"));
    assert.match(stripAnsi(mgr.scrollback(session.id)), new RegExp(`agent=rui session=${session.id}`));
    await until(() => mgr.get(session.id).state === "idle");
    mgr.deliver(session.id, "work alpha");
    await until(() => stripAnsi(mgr.scrollback(session.id)).includes("working alpha 3"));
    await until(() => mgr.get(session.id).state === "idle");
  } finally {
    await mgr.shutdown();
  }
});

test("heuristic marks a yes/no prompt as blocked; exit is reported", async () => {
  const mgr = new SessionManager(new EventBus(null), 600);
  try {
    const { session } = start(mgr, "ask");
    await until(() => mgr.get(session.id).state === "blocked");
    mgr.input(session.id, "n\r");
    mgr.deliver(session.id, "exit");
    await until(() => mgr.get(session.id).state === "exited");
    assert.equal(mgr.byAgent("rui"), undefined);
    assert.throws(() => mgr.deliver(session.id, "x"), /exited/);
  } finally {
    await mgr.shutdown();
  }
});

test("reports are ordered per source by seq and switch off the heuristic", async () => {
  const mgr = new SessionManager(new EventBus(null), 600);
  try {
    const { session } = start(mgr);
    assert.equal(mgr.report(session.id, { state: "working", source: "my-agent", seq: 10 }), true);
    assert.equal(mgr.report(session.id, { state: "idle", source: "my-agent", seq: 9 }), false, "late report ignored");
    assert.equal(mgr.get(session.id).state, "working");
    assert.equal(mgr.report(session.id, { state: "blocked", source: "my-agent", seq: 11, message: "pick a db" }), true);
    assert.equal(mgr.get(session.id).message, "pick a db");
    assert.equal(mgr.report(session.id, { state: "idle", source: "other" }), true, "sources are independent");
    assert.throws(() => mgr.report(session.id, { state: "exited", source: "x" }), /state must be/);
  } finally {
    await mgr.shutdown();
  }
});

test("hook events drive state and tool; wait() resolves on the target state or times out", async () => {
  const mgr = new SessionManager(new EventBus(null), 600);
  try {
    const { session } = start(mgr);
    mgr.applyHook(session.id, "PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
    assert.deepEqual([mgr.get(session.id).state, mgr.get(session.id).tool], ["working", "Bash"]);
    const waiting = mgr.wait("rui", ["blocked"], 5000);
    mgr.applyHook(session.id, "Notification", { message: "Claude needs your permission to use Bash" });
    const info = (await waiting) as SessionInfo;
    assert.equal(info.state, "blocked");
    mgr.applyHook(session.id, "Notification", { message: "Claude is waiting for your input" });
    assert.equal(mgr.get(session.id).state, "idle");
    assert.equal(await mgr.wait("rui", ["working"], 200), null, "times out");
  } finally {
    await mgr.shutdown();
  }
});

test("a hook-driven session gets the next queued prompt only after the previous one was acknowledged", async () => {
  const mgr = new SessionManager(new EventBus(null), 300);
  try {
    const { session } = start(mgr);
    await until(() => mgr.scrollback(session.id).includes("fake>"));
    mgr.applyHook(session.id, "SessionStart", {});
    mgr.deliver(session.id, "first");
    mgr.deliver(session.id, "second");
    await until(() => mgr.scrollback(session.id).includes("echo first"));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(mgr.scrollback(session.id).includes("echo second"), false, "waits for the engine to take the first prompt");
    mgr.applyHook(session.id, "UserPromptSubmit", {});
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(mgr.scrollback(session.id).includes("echo second"), false, "still working: hook state rules, not silence");
    mgr.applyHook(session.id, "Stop", {});
    await until(() => mgr.scrollback(session.id).includes("echo second"));
  } finally {
    await mgr.shutdown();
  }
});
