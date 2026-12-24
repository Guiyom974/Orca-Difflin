/**
 * Tests for per-client terminal output: batching per frame, and backpressure (skip while the client's send buffer
 * is full, then one scrollback snapshot per affected session once it drains).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { OutputPump, type PumpMessage } from "../src/server/output-pump.js";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function harness(snapshots: Record<string, string | null> = {}) {
  const sent: PumpMessage[] = [];
  const state = { buffered: 0 };
  const pump = new OutputPump({
    send: (m) => sent.push(m),
    buffered: () => state.buffered,
    snapshot: (id) => (id in snapshots ? snapshots[id]! : `snapshot of ${id}`),
    maxBuffered: 1000,
    frameMs: 5,
    retryMs: 10,
  });
  return { sent, state, pump };
}

test("merges output per session into one frame", async () => {
  const { sent, pump } = harness();
  pump.push("a", "he");
  pump.push("b", "x");
  pump.push("a", "llo");
  assert.equal(sent.length, 0, "nothing before the frame");
  await tick(30);
  assert.deepEqual(sent, [
    { type: "output", sessionId: "a", data: "hello" },
    { type: "output", sessionId: "b", data: "x" },
  ]);
  pump.close();
});

test("a client that falls behind gets no more frames, then one snapshot per session once it has drained", async () => {
  const { sent, state, pump } = harness();
  state.buffered = 5000;
  pump.push("a", "lost 1");
  await tick(20);
  pump.push("a", "lost 2");
  pump.push("b", "lost 3");
  await tick(40);
  assert.equal(sent.length, 0, "nothing is queued while the send buffer is over the cap");
  state.buffered = 0;
  await tick(40);
  assert.deepEqual(
    sent.map((m) => `${m.type}:${m.sessionId}:${m.data}`),
    ["scrollback:a:snapshot of a", "scrollback:b:snapshot of b"],
  );
  pump.push("a", "fresh");
  await tick(30);
  assert.deepEqual(sent.at(-1), { type: "output", sessionId: "a", data: "fresh" }, "normal frames resume");
  pump.close();
});

test("dropped or vanished sessions get no snapshot, and close stops everything", async () => {
  const { sent, state, pump } = harness({ gone: null });
  state.buffered = 5000;
  pump.push("a", "x");
  pump.push("gone", "y");
  pump.push("c", "z");
  await tick(20);
  pump.drop("a");
  state.buffered = 0;
  await tick(40);
  assert.deepEqual(sent.map((m) => m.sessionId), ["c"]);
  pump.push("c", "after close");
  pump.close();
  await tick(30);
  assert.equal(sent.length, 1);
});
