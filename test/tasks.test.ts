/**
 * Tests for the task DAG and verification gate (REQ-003, REQ-004), including real shell criteria.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/core/events.js";
import { GateStore } from "../src/core/gates.js";
import { TaskStore, type Task } from "../src/core/tasks.js";
import { runCriteria } from "../src/core/verify.js";
import { rmTemp } from "./helpers.js";

const human = { kind: "human" } as const;
const agent = (id: string) => ({ kind: "agent", id }) as const;

function setup(defaultDoneCriteria: string[] = [], maxRounds = 2) {
  const dir = mkdtempSync(join(tmpdir(), "od-tasks-"));
  const bus = new EventBus(null);
  const gates = new GateStore(join(dir, "gates.json"), bus);
  const feedback: Array<{ task: Task; text: string }> = [];
  const store = new TaskStore(join(dir, "tasks.json"), bus, {
    gates,
    run: runCriteria,
    cwdFor: () => dir,
    feedback: (task, text) => feedback.push({ task, text }),
    settings: () => ({ maxRounds, timeoutSec: 20, defaultDoneCriteria }),
    isCoordinator: (id) => id === "wren",
    workspaceExists: (id) => id === "ws-real",
  });
  return { dir, gates, store, feedback };
}

const node = JSON.stringify(process.execPath);
const PASS = `${node} -e "process.exit(0)"`;
const FAIL = `${node} -e "console.log('boom'); process.exit(3)"`;

test("ready() respects dependencies; cycles and unknown deps are rejected", () => {
  const { dir, store } = setup();
  try {
    const a = store.create({ title: "A" }, human);
    const b = store.create({ title: "B", deps: [a.id] }, human);
    assert.deepEqual(store.ready().map((t) => t.id), [a.id]);
    assert.throws(() => store.update(a.id, { deps: [b.id] }, human), /cycle/);
    assert.throws(() => store.create({ title: "C", deps: ["t-nope"] }, human), /unknown dependency/);
    assert.throws(() => store.update(b.id, { status: "doing" }, human), /dependencies are not done/);
    store.update(a.id, { status: "done" }, human);
    assert.deepEqual(store.ready().map((t) => t.id), [b.id]);
  } finally {
    rmTemp(dir);
  }
});

test("agent-proposed criteria do not count until the human approves them", () => {
  const { dir, store, gates } = setup();
  try {
    const t = store.create({ title: "Self-check", criteria: ["true"] }, agent("rui"));
    assert.deepEqual(t.doneCriteria, []);
    assert.deepEqual(t.proposedCriteria, ["true"]);
    const gate = gates.list("open")[0]!;
    assert.equal(gate.kind, "approval");
    store.resolveGate(gates.answer(gate.id, "approve"));
    assert.deepEqual(store.get(t.id).doneCriteria, ["true"]);
    assert.throws(() => store.update(t.id, { criteria: ["exit 0"] }, agent("rui")), /only the human/);
    assert.throws(() => store.update(t.id, { status: "done" }, agent("rui")), /od task done/);
  } finally {
    rmTemp(dir);
  }
});

test("passing criteria mark the task done", async () => {
  const { dir, store } = setup();
  try {
    const t = store.create({ title: "Ok", criteria: [PASS, PASS], assignee: "rui" }, human);
    const { task, settled } = store.requestDone(t.id, agent("rui"), "implemented");
    assert.equal(task.status, "verifying");
    assert.throws(() => store.requestDone(t.id, agent("rui")), /already in progress/);
    const done = await settled;
    assert.equal(done.status, "done");
    assert.equal(done.lastVerification?.results.length, 2);
  } finally {
    rmTemp(dir);
  }
});

test("failing criteria bounce back with output, then gate the human after maxRounds", async () => {
  const { dir, store, gates, feedback } = setup([], 2);
  try {
    const t = store.create({ title: "Broken", criteria: [FAIL, PASS], assignee: "rui" }, human);
    const r1 = await store.requestDone(t.id, agent("rui")).settled;
    assert.equal(r1.status, "doing");
    assert.equal(r1.lastVerification?.results.length, 1, "stops at the first failure");
    assert.match(feedback[0]!.text, /boom/);
    assert.match(feedback[0]!.text, /exit: 3/);
    const r2 = await store.requestDone(t.id, agent("rui")).settled;
    assert.equal(r2.status, "blocked");
    const gate = gates.list("open").find((g) => g.kind === "verification")!;
    store.resolveGate(gates.answer(gate.id, "fail"));
    assert.equal(store.get(t.id).status, "failed");
  } finally {
    rmTemp(dir);
  }
});

test("only the assignee may declare done; no criteria means the human must accept", async () => {
  const { dir, store, gates } = setup();
  try {
    const t = store.create({ title: "Report", assignee: "ada" }, human);
    assert.throws(() => store.requestDone(t.id, agent("rui")), /only the assignee/);
    await store.requestDone(t.id, agent("ada")).settled;
    assert.equal(store.get(t.id).status, "verifying");
    const gate = gates.list("open")[0]!;
    assert.deepEqual(gate.options, ["accept", "reject"]);
    store.resolveGate(gates.answer(gate.id, "accept"));
    assert.equal(store.get(t.id).status, "done");
  } finally {
    rmTemp(dir);
  }
});

test("config default criteria apply when a task has none, and timeouts fail the run", async () => {
  const slow = `${node} -e "setTimeout(()=>{}, 60000)"`;
  const { dir, store } = setup([PASS]);
  try {
    const t = store.create({ title: "Default" }, human);
    assert.equal((await store.requestDone(t.id, human).settled).status, "done");
  } finally {
    rmTemp(dir);
  }
  const r = await runCriteria([slow], tmpdir(), 1);
  assert.equal(r.ok, false);
  assert.equal(r.results[0]!.timedOut, true);
});

test("agents may only edit their own tasks; only the coordinator reassigns; nobody points a task at a made-up workspace", () => {
  const { dir, store } = setup();
  try {
    const mine = store.create({ title: "Mine" }, agent("rui"));
    const theirs = store.create({ title: "Theirs", assignee: "ada" }, human);
    assert.equal(store.update(mine.id, { body: "notes" }, agent("rui")).body, "notes", "creator may edit");
    assert.equal(store.update(theirs.id, { status: "blocked" }, agent("ada")).status, "blocked", "assignee may edit");
    assert.throws(() => store.update(theirs.id, { title: "hijacked" }, agent("rui")), /only edit tasks they created or are assigned/);
    assert.throws(() => store.update(mine.id, { assignee: "rui" }, agent("rui")), /only the human or the coordinator/);
    assert.equal(store.update(theirs.id, { assignee: "rui" }, agent("wren")).assignee, "rui", "coordinator assigns");
    assert.throws(() => store.update(mine.id, { workspaceId: "ws-real" }, agent("rui")), /workspace/);
    assert.throws(() => store.update(mine.id, { workspaceId: "../etc" }, human), /workspace id/);
    assert.throws(() => store.update(mine.id, { workspaceId: "ws-ghost" }, human), /unknown workspace/);
    assert.equal(store.update(mine.id, { workspaceId: "ws-real" }, human).workspaceId, "ws-real");
  } finally {
    rmTemp(dir);
  }
});

test("an open verification gate freezes the task; answers to a stale gate are ignored; reopening resets rounds", async () => {
  const { dir, store, gates } = setup([], 1);
  try {
    const t = store.create({ title: "Flaky", criteria: [FAIL], assignee: "rui" }, human);
    assert.equal((await store.requestDone(t.id, agent("rui")).settled).status, "blocked");
    assert.throws(() => store.requestDone(t.id, agent("rui")), /waiting for the human/);
    assert.throws(() => store.update(t.id, { status: "doing" }, agent("rui")), /waiting for the human/);
    const gate = gates.list("open").find((g) => g.kind === "verification")!;

    const reopened = store.reopen(t.id);
    assert.equal(reopened.verifyRounds, 0);
    assert.equal(gates.list("open").some((g) => g.id === gate.id), false, "the stale gate is withdrawn");
    store.update(t.id, { status: "doing" }, human);
    store.resolveGate({ ...gate, status: "answered", answer: "fail" });
    assert.equal(store.get(t.id).status, "doing", "a stale answer does not fail a task that moved on");

    const noCriteria = store.create({ title: "Manual", assignee: "rui" }, human);
    await store.requestDone(noCriteria.id, agent("rui")).settled;
    assert.throws(() => store.update(noCriteria.id, { status: "doing" }, agent("rui")), /waiting for the human/);
  } finally {
    rmTemp(dir);
  }
});
