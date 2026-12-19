/**
 * PTY adapter: spawns a process in a pseudo-terminal with node-pty (prebuilt binaries for Windows, macOS and
 * Linux), and falls back to plain pipes when node-pty cannot load. The fallback keeps non-interactive engines
 * and tests working, but full-screen TUIs need a real PTY; `ptyAvailable()` lets `od doctor` warn about it.
 */
import { spawn as spawnChild } from "node:child_process";
import { createRequire } from "node:module";

/** Minimal process handle shared by both implementations. */
export interface PtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (exitCode: number | null) => void): void;
}

/** Spawn options. `args` may be a raw command-line string on Windows (passed verbatim to CreateProcess). */
export interface PtyOptions {
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
}

interface NodePtyModule {
  spawn(file: string, args: string[] | string, opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): {
    pid: number;
    write(d: string): void;
    resize(c: number, r: number): void;
    kill(): void;
    onData(cb: (d: string) => void): void;
    onExit(cb: (e: { exitCode: number }) => void): void;
  };
}

let nodePty: NodePtyModule | null | undefined;

function loadNodePty(): NodePtyModule | null {
  if (nodePty !== undefined) return nodePty;
  try {
    nodePty = createRequire(import.meta.url)("node-pty") as NodePtyModule;
  } catch {
    nodePty = null;
  }
  return nodePty;
}

/** True when real PTYs are available. */
export function ptyAvailable(): boolean {
  return loadNodePty() !== null;
}

/**
 * Starts a process in a PTY (or pipes as a fallback).
 * @param file Executable.
 * @param args Argument array, or a raw command line string (Windows cmd.exe shims).
 * @param opts Working directory, environment and initial size.
 */
export function spawnPty(file: string, args: string[] | string, opts: PtyOptions): PtyProcess {
  const pty = loadNodePty();
  const cols = opts.cols ?? 120;
  const rows = opts.rows ?? 32;
  if (pty) {
    const p = pty.spawn(file, args, { name: "xterm-256color", cols, rows, cwd: opts.cwd, env: opts.env });
    if (process.platform === "win32") {
      // node-pty 1.1.0 on Windows keeps its conout worker thread alive after the child exits on its own, which
      // leaks a MessagePort per session and keeps the daemon from exiting. kill() is its cleanup path.
      p.onExit(() => {
        try {
          p.kill();
        } catch {
          // Handles already released.
        }
      });
    }
    return {
      pid: p.pid,
      write: (d) => p.write(d),
      resize: (c, r) => p.resize(Math.max(20, c), Math.max(5, r)),
      kill: () => {
        try {
          p.kill();
        } catch {
          // Already exited: kill is a no-op for us.
        }
      },
      onData: (cb) => p.onData(cb),
      onExit: (cb) => p.onExit((e) => cb(e.exitCode)),
    };
  }
  // A string is an already-quoted Windows command line: pass it through untouched instead of splitting on spaces,
  // which would break quoted paths that contain spaces.
  const verbatim = typeof args === "string";
  const child = spawnChild(file, verbatim ? [args] : args, { cwd: opts.cwd, env: opts.env, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ["pipe", "pipe", "pipe"] });
  const dataCbs: Array<(d: string) => void> = [];
  const exitCbs: Array<(code: number | null) => void> = [];
  let exited = false;
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    for (const cb of exitCbs) cb(code);
  };
  // Without an 'error' listener a failed spawn (missing executable) would throw and take the daemon down.
  child.on("error", (err) => {
    for (const cb of dataCbs) cb(`\r\nfailed to start ${file}: ${err.message}\r\n`);
    exit(-1);
  });
  child.on("close", (code) => exit(code));
  child.stdin?.on("error", () => {
    // The child closed its stdin (exited); writes after that are dropped, and exit is reported by 'close'.
  });
  return {
    pid: child.pid ?? -1,
    write: (d) => {
      if (!exited) child.stdin?.write(d.replace(/\r/g, "\n"));
    },
    resize: () => {},
    kill: () => child.kill(),
    onData: (cb) => {
      dataCbs.push(cb);
      child.stdout?.on("data", (b: Buffer) => cb(b.toString("utf-8")));
      child.stderr?.on("data", (b: Buffer) => cb(b.toString("utf-8")));
    },
    onExit: (cb) => exitCbs.push(cb),
  };
}
