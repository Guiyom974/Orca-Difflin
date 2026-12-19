/**
 * Tests for the loop detector (REQ-007): one alert per episode, window expiry, normalisation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LoopDetector, normalizeInput } from "../src/core/loop.js";

const MIN = 60_000;

test("alerts exactly once when K identical calls land inside the window", () => {
  const d = new LoopDetector(3, 10);
  const t0 = 1_000_000;
  assert.equal(d.observe("a", "Bash", { command: "npm test" }, t0), null);
  assert.equal(d.observe("a", "Bash", { command: "npm test" }, t0 + MIN), null);
  const alert = d.observe("a", "Bash", { command: "npm  TEST" }, t0 + 2 * MIN);
  assert.ok(alert);
  assert.equal(alert.count, 3);
  assert.equal(d.observe("a", "Bash", { command: "npm test" }, t0 + 3 * MIN), null, "same episode: no second alert");
});

test("calls spread wider than the window do not alert, and a quiet window starts a new episode", () => {
  const d = new LoopDetector(2, 1);
  assert.equal(d.observe("a", "Read", "x", 0), null);
  assert.equal(d.observe("a", "Read", "x", 2 * MIN), null, "first call expired");
  assert.ok(d.observe("a", "Read", "x", 2 * MIN + 1000));
  assert.equal(d.observe("a", "Read", "x", 6 * MIN), null, "new episode, first call");
  assert.ok(d.observe("a", "Read", "x", 6 * MIN + 1000), "new episode alerts again");
});

test("different agents, tools and inputs are tracked separately", () => {
  const d = new LoopDetector(2, 10);
  assert.equal(d.observe("a", "Bash", "ls", 0), null);
  assert.equal(d.observe("b", "Bash", "ls", 1), null);
  assert.equal(d.observe("a", "Read", "ls", 2), null);
  assert.equal(d.observe("a", "Bash", "cat x", 3), null);
});

test("normalisation sorts keys and masks numbers", () => {
  assert.equal(normalizeInput({ b: 1, a: "Sleep 10" }), normalizeInput({ a: "sleep 99", b: 2 }));
});
