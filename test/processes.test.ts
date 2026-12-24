/**
 * Tests for finding running agent CLIs in a process table: which program is an agent, where it runs, and which
 * processes are folded away. The tables are made up from what real ones look like, with neutral paths.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../src/core/config.js";
import { listEngines } from "../src/core/engines.js";
import { findAgentProcesses, hasAutoHarness, listProcesses, parsePs, windowsScanMethod, type Proc } from "../src/core/processes.js";

const engines = listEngines(defaultConfig("x"));
const NONE: ReadonlySet<number> = new Set();

/** A process row; the start time defaults to the pid so that parents (lower pids) are older. */
const proc = (pid: number, ppid: number, name: string, command = "", path = "", startedAt = pid): Proc => ({ pid, ppid, name, path, command, startedAt });

const VSCODE = [
  proc(10, 1, "code", '"C:\\Apps\\Code.exe"'),
  proc(11, 10, "code", '"C:\\Apps\\Code.exe" --type=utility --utility-sub-type=node.mojom.NodeService --inspect-port=0'),
  proc(12, 10, "code", '"C:\\Apps\\Code.exe" --type=utility --utility-sub-type=node.mojom.NodeService'),
];

/** Host per pid, which is what most cases below are about. */
const hosts = (procs: Proc[], own = NONE) => Object.fromEntries(findAgentProcesses(procs, engines, own).map((a) => [a.pid, `${a.engineId} @ ${a.host}`]));

test("tells a VS Code extension from a VS Code terminal, and standalone terminals from each other", () => {
  const procs = [
    ...VSCODE,
    proc(20, 11, "kilo", '"C:\\ext\\bin\\kilo.exe" serve --port 0'),
    proc(21, 11, "claude", "claude --output-format stream-json"),
    proc(22, 12, "pwsh"),
    proc(23, 22, "claude", "claude"),
    proc(30, 1, "windowsterminal"),
    proc(31, 30, "powershell"),
    proc(32, 31, "node", '"node" "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"'),
    proc(40, 1, "cmd"),
    proc(41, 40, "agy", "agy"),
    proc(50, 1, "qwen", "qwen"),
  ];
  assert.deepEqual(hosts(procs), {
    20: "kilo @ VS Code extension",
    21: "claude @ VS Code extension",
    23: "claude @ VS Code terminal",
    32: "codex @ Windows Terminal",
    41: "agy @ Terminal",
    50: "qwen @ Background",
  });
});

test("names Auto-Harness and other Orca Difflin daemons as hosts", () => {
  const procs = [
    proc(10, 1, "python", '"C:\\tools\\Auto-Harness\\.venv\\python.exe" backend.py --port 8560', "C:\\tools\\Auto-Harness\\.venv\\python.exe"),
    proc(11, 10, "cmd"),
    proc(12, 11, "claude", "claude"),
    proc(20, 1, "node", '"node" "D:\\od\\dist\\src\\cli\\od.js" serve --open'),
    proc(21, 20, "gemini", "gemini"),
  ];
  assert.deepEqual(hosts(procs), { 12: "claude @ Auto-Harness", 21: "gemini @ Orca Difflin" });
  assert.equal(hasAutoHarness(procs), true);
  assert.equal(hasAutoHarness([proc(1, 0, "python", "python my_backend.py.bak"), proc(2, 0, "node", "node backend.py")]), false);
});

test("folds npm shims and sub-agents into the agent above them, and marks what this daemon started", () => {
  const procs = [
    proc(5, 1, "node", "node daemon.js"),
    proc(6, 5, "cmd"),
    proc(7, 6, "node", '"node" "/x/node_modules/@kilocode/cli/bin/kilo"'),
    proc(8, 7, "kilo", "kilo"),
    proc(9, 8, "claude", "claude -p sub-agent"),
    proc(20, 1, "claude", "claude"),
  ];
  const found = findAgentProcesses(procs, engines, new Set([5]));
  assert.deepEqual(found.map((a) => [a.pid, a.engineId, a.own]), [[7, "kilo", true], [20, "claude", false]]);
});

test("ignores helpers, the Claude desktop app, unrelated scripts and custom engine commands", () => {
  const cfg = defaultConfig("x");
  cfg.engines.custom.push({ id: "mine", name: "Mine", command: "node", args: [] });
  const procs = [
    proc(10, 1, "claude", "claude mcp serve"),
    proc(11, 1, "codex", "codex app-server"),
    proc(12, 1, "claude", "claude", "C:\\Program Files\\WindowsApps\\Claude_1.0\\app\\claude.exe"),
    proc(13, 1, "node", "node server.js --note claude"),
    proc(14, 1, "notepad", ""),
  ];
  assert.deepEqual(findAgentProcesses(procs, listEngines(cfg), NONE), []);
});

test("a reused parent pid does not lend its host: real parents are older than their children", () => {
  const procs = [proc(10, 1, "windowsterminal", "", "", 500), proc(20, 10, "claude", "claude", "", 100)];
  assert.deepEqual(hosts(procs), { 20: "claude @ Background" });
  // Two rows pointing at each other must not loop forever.
  assert.deepEqual(hosts([proc(1, 2, "claude", "claude", "", 5), proc(2, 1, "cmd", "", "", 5)]), { 1: "claude @ Terminal" });
});

test("parses ps output, including app bundles with spaces", () => {
  const text = [
    "  100     1 Sat Dec 20 09:00:00 2026 /bin/zsh -l",
    "  101   100 Sat Dec 20 09:01:02 2026 /usr/local/bin/claude --resume abc",
    "  102     1 Sat Dec  5 09:01:02 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron --no-sandbox",
    "garbage",
  ].join("\n");
  const procs = parsePs(text);
  assert.deepEqual(procs.map((p) => [p.pid, p.ppid, p.name]), [[100, 1, "zsh"], [101, 100, "claude"], [102, 1, "electron"]]);
  assert.equal(procs[1]!.startedAt - procs[0]!.startedAt, 62_000);
});

test("reads the real process table and finds this test in it, without command lines of unrelated programs", async () => {
  const procs = await listProcesses(engines);
  const me = procs.find((p) => p.pid === process.pid);
  assert.ok(me, "the current process is listed");
  assert.ok(Math.abs(me.startedAt - (Date.now() - process.uptime() * 1000)) < 60_000, "its start time is an epoch time");
  if (process.platform === "win32") {
    const unrelated = procs.filter((p) => ["svchost", "explorer", "csrss"].includes(p.name));
    assert.ok(unrelated.length > 0 && unrelated.every((p) => p.command === "" && p.path === ""));
    assert.equal(windowsScanMethod(), "native", "the Win32 API path is used when koffi is installed");
    assert.equal(me.ppid, process.ppid);
    assert.ok(me.command.includes(process.argv[1]!.split(/[\\/]/).pop()!), "own command line read");
  }
});

test("on Windows the native scan matches the PowerShell scan, which stays available as the fallback", { skip: process.platform !== "win32" }, async () => {
  const before = process.env.OD_PROCESS_SCAN;
  let shell: Proc[];
  try {
    process.env.OD_PROCESS_SCAN = "powershell";
    shell = await listProcesses(engines);
    assert.equal(windowsScanMethod(), "powershell");
  } finally {
    if (before === undefined) delete process.env.OD_PROCESS_SCAN;
    else process.env.OD_PROCESS_SCAN = before;
  }
  const t = Date.now();
  const native = await listProcesses(engines);
  const ms = Date.now() - t;
  assert.equal(windowsScanMethod(), "native");
  assert.ok(ms < 1500, `native scan took ${ms} ms`);
  const byPid = new Map(native.map((p) => [p.pid, p]));
  let common = 0;
  const diff: string[] = [];
  for (const p of shell) {
    const n = byPid.get(p.pid);
    // Processes start and end between the two scans; only those in both are compared.
    if (!n || n.startedAt !== 0 && Math.abs(n.startedAt - p.startedAt) > 1000) continue;
    common++;
    if (n.ppid !== p.ppid) diff.push(`ppid of ${p.name}`);
    if (p.pid !== 0 && n.name !== p.name) diff.push(`name of pid ${p.pid}`);
    if (n.command !== p.command) diff.push(`command of ${p.name}`);
  }
  assert.ok(common > shell.length * 0.9, `${common} of ${shell.length} processes in both scans`);
  assert.deepEqual(diff, []);
});
