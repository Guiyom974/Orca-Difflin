/**
 * Tests for gates and the hive (REQ-005, REQ-009): delivery, escalation, hop cap, outbox routing,
 * impersonation resistance, Stop-hook drain and redaction of mail and memory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/core/events.js";
import { GateStore } from "../src/core/gates.js";
import { Hive } from "../src/core/hive.js";
import { rmTemp } from "./helpers.js";

function setup(maxHops = 3) {
  const dir = mkdtempSync(join(tmpdir(), "od-hive-"));
  const bus = new EventBus(join(dir, "hive", "log.jsonl"));
  const gates = new GateStore(join(dir, "gates.json"), bus);
  const hive = new Hive(dir, bus, gates, maxHops);
  for (const id of ["ada", "rui", "wren"]) hive.ensureHome({ id, name: id, role: "r", engine: "claude" });
  return { dir, bus, gates, hive };
}

test("delivers one JSON file per message into the recipient inbox", () => {
  const { dir, hive } = setup();
  try {
    const res = hive.send({ from: "ada", to: "rui", act: "request", subject: "Need data", body: "the csv" });
    assert.equal(res.status, "delivered");
    assert.equal(hive.unreadCount("rui"), 1);
    const [m] = hive.inbox("rui", true);
    assert.equal(m!.requiresReply, true);
    assert.equal(hive.unreadCount("rui"), 0);
    assert.equal(hive.history("rui")[0]!.read, true);
  } finally {
    rmTemp(dir);
  }
});

test("messages to the human become question gates; answering requires a listed option for non-questions", () => {
  const { dir, hive, gates } = setup();
  try {
    const res = hive.send({ from: "ada", to: "human", act: "query", subject: "Spend $40 on the API?" });
    assert.equal(res.status, "escalated");
    assert.equal(gates.openCount(), 1);
    const g = gates.list("open")[0]!;
    assert.equal(g.kind, "question");
    gates.answer(g.id, "Yes, up to $40");
    assert.throws(() => gates.answer(g.id, "again"), /already answered/);
  } finally {
    rmTemp(dir);
  }
});

test("reply chains past maxHops are escalated instead of delivered", () => {
  const { dir, hive, gates } = setup(2);
  try {
    let last = hive.send({ from: "ada", to: "rui", act: "query", subject: "q0" });
    const senders = ["rui", "ada", "rui"];
    const receivers = ["ada", "rui", "ada"];
    for (let i = 0; i < 3; i++) {
      last = hive.send({ from: senders[i]!, to: receivers[i]!, act: "query", subject: `q${i + 1}`, inReplyTo: last.message.id });
    }
    assert.equal(last.message.hops, 3);
    assert.equal(last.status, "escalated");
    const gate = gates.list("open")[0]!;
    assert.equal(gate.kind, "message");
    assert.throws(() => gates.answer(gate.id, "maybe"), /must be one of/);
  } finally {
    rmTemp(dir);
  }
});

test("outbox routing uses the folder owner as sender and rejects bad files", () => {
  const { dir, hive } = setup();
  try {
    const out = join(hive.home("ada"), "outbox");
    writeFileSync(join(out, "1.json"), JSON.stringify({ from: "wren", to: "rui", act: "inform", subject: "hi" }));
    writeFileSync(join(out, "2.json"), "{not json");
    writeFileSync(join(out, "3.json"), JSON.stringify({ to: "nobody", act: "inform", subject: "x" }));
    assert.equal(hive.routeOutboxes(), 1);
    const [m] = hive.inbox("rui");
    assert.equal(m!.from, "ada", "the from field in the file is ignored");
    assert.equal(readdirSync(join(out, ".rejected")).filter((f) => f.endsWith(".json")).length, 2);
    assert.equal(existsSync(join(out, "1.json")), false);
  } finally {
    rmTemp(dir);
  }
});

test("Stop hook blocks with unread mail once, and never while stop_hook_active", () => {
  const { dir, hive } = setup();
  try {
    assert.deepEqual(hive.stopHookDecision("rui", false), {});
    hive.send({ from: "ada", to: "rui", act: "request", subject: "Review PR", body: "please" });
    assert.deepEqual(hive.stopHookDecision("rui", true), {}, "stop_hook_active must not block");
    const d = hive.stopHookDecision("rui", false);
    assert.equal((d as { decision: string }).decision, "block");
    assert.match((d as { reason: string }).reason, /Review PR/);
    assert.deepEqual(hive.stopHookDecision("rui", false), {}, "mail was marked read");
  } finally {
    rmTemp(dir);
  }
});

test("mail and memory are redacted; invalid ids and fields are refused", () => {
  const { dir, hive } = setup();
  try {
    hive.send({ from: "ada", to: "rui", act: "inform", subject: "key", body: "use sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    assert.match(hive.inbox("rui")[0]!.body, /\[redacted: api key\]/);
    hive.appendMemory("ada", "password=supersecret learned the db schema");
    assert.match(hive.readMemory("ada"), /\[redacted: password\]/);
    assert.throws(() => hive.send({ from: "../x", to: "rui", act: "inform", subject: "s" }), /invalid sender/);
    assert.throws(() => hive.send({ from: "ada", to: "ghost", act: "inform", subject: "s" }), /unknown recipient/);
    assert.throws(() => hive.send({ from: "ada", to: "rui", act: "shout" as never, subject: "s" }), /act must be/);
    assert.throws(() => hive.home("../../etc"), /invalid agent id/);
  } finally {
    rmTemp(dir);
  }
});

test("broadcast reaches everyone except the sender", () => {
  const { dir, hive } = setup();
  try {
    const res = hive.send({ from: "wren", to: "broadcast", act: "inform", subject: "standup" });
    assert.equal(res.status, "delivered");
    assert.deepEqual((res as { recipients: string[] }).recipients, ["ada", "rui"]);
  } finally {
    rmTemp(dir);
  }
});

test("an unreadable inbox file is set aside, not counted, and never yields an empty block or mail prompt", () => {
  const { dir, hive } = setup();
  try {
    const inbox = join(hive.home("rui"), "inbox");
    writeFileSync(join(inbox, "0001-broken.json"), "{ not json");
    assert.deepEqual(hive.stopHookDecision("rui", false), {}, "no block with an empty reason");
    assert.equal(hive.unreadCount("rui"), 0);
    assert.ok(existsSync(join(inbox, ".bad", "0001-broken.json")), "kept for inspection");
    assert.deepEqual(hive.inbox("rui", true), []);
  } finally {
    rmTemp(dir);
  }
});
