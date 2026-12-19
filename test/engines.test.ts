/**
 * Tests for the engine registry (REQ-012): permission mapping and launch construction.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../src/core/config.js";
import { buildLaunch, getEngine, listEngines, resolveExecutable } from "../src/core/engines.js";

const cfg = defaultConfig("x");

test("maps normalised permission modes to each CLI's flags", () => {
  assert.deepEqual(getEngine(cfg, "claude").permissionArgs("auto-edits"), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(getEngine(cfg, "claude").permissionArgs("full"), ["--permission-mode", "bypassPermissions"]);
  assert.deepEqual(getEngine(cfg, "claude").permissionArgs("supervised"), []);
  assert.deepEqual(getEngine(cfg, "codex").permissionArgs("full"), ["-a", "never", "-s", "danger-full-access"]);
  assert.deepEqual(getEngine(cfg, "codex").permissionArgs("plan"), ["-a", "on-request", "-s", "read-only"]);
  assert.deepEqual(getEngine(cfg, "gemini").permissionArgs("auto-edits"), ["--approval-mode", "auto_edit"]);
});

test("custom engines join the registry and run without a shell", () => {
  const c = defaultConfig("x");
  c.engines.custom.push({ id: "fake", name: "Fake", command: process.execPath, args: ["--version"] });
  assert.ok(listEngines(c).some((e) => e.id === "fake"));
  const spec = buildLaunch(c, "fake", { permissions: "full" });
  assert.equal(spec.file.toLowerCase(), process.execPath.toLowerCase());
  assert.deepEqual(spec.args, ["--version"]);
});

test("unknown and missing engines fail with a clear 400", () => {
  assert.throws(() => getEngine(cfg, "nope"), /unknown engine/);
  const c = defaultConfig("x");
  c.engines.custom.push({ id: "ghost", name: "Ghost", command: "definitely-not-installed-od", args: [] });
  assert.throws(() => buildLaunch(c, "ghost", { permissions: "supervised" }), /not installed/);
});

test("resolveExecutable finds node by absolute path and returns null for nonsense", () => {
  assert.ok(resolveExecutable(process.execPath));
  assert.equal(resolveExecutable("no-such-binary-od-xyz"), null);
});
