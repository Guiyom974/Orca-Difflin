/**
 * Runs a task's done criteria (PRD E-1, after Caprock): each command runs in the task's workspace through the
 * platform shell, with a timeout, and its combined output is captured (truncated) for the agent and the human.
 *
 * The commands are human-authored (config defaults or criteria a human set or approved, PRD E-2), so running
 * them through a shell is the intended behaviour, like npm scripts. Agent-proposed criteria never reach here
 * until a human approves them.
 */
import { spawn, spawnSync } from "node:child_process";

/** Result of one criterion. */
export interface CriterionResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
}

const MAX_OUTPUT = 20_000;

/** Kills a process and its children (cmd.exe on Windows does not forward signals to grandchildren). */
function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Process group already gone: nothing left to kill.
    }
  }
}

/**
 * Runs one command.
 * @param command Shell command line.
 * @param cwd Working directory (the task's workspace).
 * @param timeoutSec Hard limit; the process tree is killed when it is reached.
 */
export function runCriterion(command: string, cwd: string, timeoutSec: number): Promise<CriterionResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    let output = "";
    let timedOut = false;
    const child = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", windowsHide: true, env: { ...process.env, CI: "1" } });
    const take = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT) output += chunk.toString("utf-8");
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeoutSec * 1000);
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      if (output.length >= MAX_OUTPUT) output = output.slice(0, MAX_OUTPUT) + "\n[output truncated]";
      resolvePromise({ command, exitCode: timedOut ? null : exitCode, timedOut, output, durationMs: Date.now() - started });
    };
    child.on("error", (err) => {
      output += `\n[failed to start: ${err.message}]`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/**
 * Runs criteria in order and stops at the first failure (later checks usually depend on earlier ones).
 * @returns All results run so far and whether every criterion passed.
 */
export async function runCriteria(commands: string[], cwd: string, timeoutSec: number): Promise<{ ok: boolean; results: CriterionResult[] }> {
  const results: CriterionResult[] = [];
  for (const command of commands) {
    const r = await runCriterion(command, cwd, timeoutSec);
    results.push(r);
    if (r.exitCode !== 0) return { ok: false, results };
  }
  return { ok: true, results };
}
