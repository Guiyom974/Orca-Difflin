/**
 * Tests for the single configuration (REQ-001): validation, mode merge and mode-only writes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, effectiveConfig, loadConfig, setMode, validateConfig } from "../src/core/config.js";
import { rmTemp, tempProject } from "./helpers.js";

test("default config is valid and merges the orca lens", () => {
  const cfg = validateConfig(defaultConfig("x"));
  const eff = effectiveConfig(cfg);
  assert.equal(eff.permissions.default, "auto-edits");
  assert.equal(eff.workspaces.isolation, "worktree");
  assert.equal(eff.tasks.unassigned, "worker");
});

test("switching mode changes only the mode field and the effective policies", () => {
  const root = tempProject();
  try {
    const before = JSON.parse(readFileSync(join(root, "orca-difflin.json"), "utf-8"));
    const cfg = setMode(root, "difflin");
    const after = JSON.parse(readFileSync(join(root, "orca-difflin.json"), "utf-8"));
    assert.deepEqual({ ...after, mode: "orca" }, before);
    const eff = effectiveConfig(cfg);
    assert.equal(eff.permissions.default, "supervised");
    assert.equal(eff.workspaces.isolation, "folder");
    assert.equal(eff.tasks.unassigned, "orchestrator");
    assert.equal(loadConfig(root).mode, "difflin");
  } finally {
    rmTemp(root);
  }
});

test("rejects unknown keys and bad values with JSON paths", () => {
  const bad = { ...defaultConfig("x"), mode: "other", extra: 1 } as unknown;
  assert.throws(() => validateConfig(bad), (err: Error) => /\$\.mode: must be one of/.test(err.message) && /\$\.extra: unknown key/.test(err.message));
});

test("rejects non-loopback hosts, shell syntax in custom commands and duplicate agents", () => {
  const cfg = defaultConfig("x");
  cfg.server.host = "0.0.0.0";
  cfg.engines.custom.push({ id: "evil", name: "Evil", command: "rm -rf / ; echo", args: [] });
  cfg.agents.push({ ...cfg.agents[0]! });
  assert.throws(() => validateConfig(cfg), (err: Error) => /server\.host/.test(err.message) && /custom\[0\]\.command/.test(err.message) && /duplicate agent id/.test(err.message));
});

test("rejects ids that could escape a path", () => {
  const cfg = defaultConfig("x");
  cfg.agents[0]!.id = "../etc";
  assert.throws(() => validateConfig(cfg), /agents\[0\]\.id/);
});

test("missing config file is a 404 with a hint", () => {
  assert.throws(() => loadConfig(join(process.cwd(), "does-not-exist")), (err: Error & { status?: number }) => err.status === 404 && /od init/.test(err.message));
});
