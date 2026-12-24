/**
 * Tests for the engine registry (REQ-012): permission mapping and launch construction.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PERMISSION_MODES, defaultConfig } from "../src/core/config.js";
import { buildLaunch, detectEngines, findEngine, getEngine, listEngines, resolveExecutable } from "../src/core/engines.js";
import { rmTemp } from "./helpers.js";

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

/** Runs `fn` with a folder holding empty executables of the given names, first on PATH. */
function withCommands(names: string[], fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "od-cmds-"));
  const saved = process.env.PATH;
  try {
    for (const n of names) {
      const file = join(dir, process.platform === "win32" ? `${n}.cmd` : n);
      writeFileSync(file, "", { encoding: "utf-8" });
      chmodSync(file, 0o755);
    }
    process.env.PATH = `${dir}${delimiter}${saved ?? ""}`;
    fn(dir);
  } finally {
    process.env.PATH = saved;
    rmTemp(dir);
  }
}

test("knows the popular agent CLIs, each with an install hint, and lists the most used first", () => {
  const ids = listEngines(cfg).map((e) => e.id);
  assert.deepEqual(ids.slice(0, 4), ["claude", "codex", "gemini", "copilot"]);
  for (const id of ["cursor", "opencode", "kilo", "qwen", "agy", "cline", "aider", "kimi", "mimo", "zai"]) assert.ok(ids.includes(id), id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(detectEngines(cfg).every((e) => e.installHint.length > 0));
});

test("detection tries alternative names and skips files Windows cannot start", () => {
  withCommands(["kilocode"], (dir) => {
    const env = { PATH: `"${dir}"`, PATHEXT: ".JS;.CMD" };
    // The entry is quoted, which only Windows accepts.
    if (process.platform !== "win32") env.PATH = dir;
    assert.match(findEngine(getEngine(cfg, "kilo"), env)!, /kilocode/);
    writeFileSync(join(dir, "qwen.js"), "", { encoding: "utf-8" });
    if (process.platform === "win32") assert.equal(findEngine(getEngine(cfg, "qwen"), env), null);
  });
});

test("a mode a CLI cannot express never becomes a looser one", () => {
  // Every flag that switches off asking may appear in full mode only.
  const loose = /bypass|yolo|danger|--auto$|--force|--allow-all|always|trust-all|^never$|^true$/;
  for (const e of listEngines(cfg)) {
    for (const mode of PERMISSION_MODES) {
      // Kimi is the exception by name only: its --yolo still asks for risky actions (see the registry).
      if (mode === "full" || (e.id === "kimi" && mode === "auto")) continue;
      for (const flag of e.permissionArgs(mode) ?? []) assert.doesNotMatch(flag, loose, `${e.id} in ${mode} mode`);
    }
  }
  assert.deepEqual(getEngine(cfg, "cline").permissionArgs("supervised"), ["--auto-approve", "false"], "Cline approves by default, so asking must be switched on");
  withCommands(["zai"], () => assert.throws(() => buildLaunch(cfg, "zai", { permissions: "plan" }), /cannot start in plan mode/));
});

test("continues or copies a session with each CLI's own arguments, after the permission flags", () => {
  withCommands(["claude", "codex", "kilo", "agy", "zai"], () => {
    const display = (id: string, fork: boolean) => buildLaunch(cfg, id, { permissions: "full", resume: { ref: "abc-123456", fork } }).display;
    assert.equal(display("claude", true), "claude --permission-mode bypassPermissions --resume abc-123456 --fork-session");
    assert.equal(display("codex", false), "codex -a never -s danger-full-access resume abc-123456");
    assert.equal(display("codex", true), "codex -a never -s danger-full-access fork abc-123456");
    assert.equal(display("kilo", true), "kilo --auto --session abc-123456 --fork");
    assert.equal(display("agy", false), "agy --dangerously-skip-permissions --conversation abc-123456");
    assert.throws(() => display("agy", true), /cannot copy/);
    assert.throws(() => display("zai", false), /cannot resume/);
  });
});

test("session references and model names from outside cannot smuggle in flags or shell syntax", () => {
  withCommands(["kilo", "crush"], () => {
    for (const ref of ["--yolo", "-x12345", "a b c d e f", "ses&calc.exe", "../../etc/passwd", "short", "x".repeat(81), ""]) {
      assert.throws(() => buildLaunch(cfg, "kilo", { permissions: "supervised", resume: { ref, fork: false } }), /invalid session reference/, ref);
    }
    for (const model of ["--auto", "a b", "m&calc", "x".repeat(121)]) assert.throws(() => buildLaunch(cfg, "kilo", { permissions: "supervised", model }), /invalid model name/, model);
    assert.match(buildLaunch(cfg, "kilo", { permissions: "supervised", model: "openrouter/qwen3:free" }).display, /--model openrouter\/qwen3:free/);
    assert.throws(() => buildLaunch(cfg, "crush", { permissions: "supervised", model: "any" }), /no model flag/);
  });
});
