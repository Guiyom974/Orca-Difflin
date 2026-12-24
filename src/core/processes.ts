/**
 * Finds agent CLIs that are already running on this machine and names the program each one runs in (a VS Code
 * extension, an integrated terminal, Windows Terminal, Auto-Harness...).
 *
 * Entry points: {@link listProcesses} (asks the OS: the Win32 API through `winproc.ts` on Windows, with PowerShell as
 * the fallback; `ps` elsewhere), {@link findAgentProcesses} (pure classification, testable with a made-up process
 * table).
 *
 * Privacy: command lines can contain secrets. They are read only for agent CLIs, interpreters and editors, used in
 * memory to classify a process, and never returned, logged or sent to the UI.
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { EngineDef } from "./engines.js";
import { OdError, isRecord } from "./util.js";
import { listWindowsNative } from "./winproc.js";

/** One row of the OS process table. `command` is empty for processes whose command line is not needed. */
export interface Proc {
  pid: number;
  ppid: number;
  /** Image name, lowercase, without `.exe`. */
  name: string;
  path: string;
  command: string;
  /** Start time in epoch milliseconds. */
  startedAt: number;
}

/** A running agent CLI. Helpers started by an agent are folded into it. */
export interface AgentProcess {
  pid: number;
  engineId: string;
  /** Where it runs, in words, e.g. "VS Code extension". */
  host: string;
  startedAt: number;
  /** True when this daemon started it, so it is already on the roster. */
  own: boolean;
}

const INTERPRETERS = ["node", "bun", "deno", "python", "python3", "pythonw"];
/** Editors built on VS Code: image name to display name. */
const EDITORS: Record<string, string> = {
  code: "VS Code",
  "code - insiders": "VS Code Insiders",
  vscodium: "VSCodium",
  cursor: "Cursor",
  windsurf: "Windsurf",
  antigravity: "Antigravity",
  "antigravity ide": "Antigravity",
  kiro: "Kiro",
  qoder: "Qoder",
  trae: "Trae",
};
const TERMINALS: Record<string, string> = {
  windowsterminal: "Windows Terminal",
  mintty: "Git Bash",
  tmux: "tmux",
  "tmux: server": "tmux",
  iterm2: "iTerm2",
  terminal: "Terminal",
  "gnome-terminal-server": "GNOME Terminal",
  konsole: "Konsole",
  alacritty: "Alacritty",
  "wezterm-gui": "WezTerm",
  kitty: "kitty",
  ghostty: "Ghostty",
};
const SHELLS = new Set(["cmd", "powershell", "pwsh", "bash", "zsh", "sh", "fish", "wsl"]);
/** Subcommands that run a CLI as someone else's helper rather than as a conversation. */
const HELPER_SUBCOMMAND = /\s(mcp|mcp-server|app-server|exec-server|acp)(\s|$)/;
/** The Claude desktop app shares the CLI's image name. */
const DESKTOP_APP = /[\\/]WindowsApps[\\/]|[\\/]AnthropicClaude[\\/]|[\\/]Claude\.app[\\/]/i;

const SCAN_TIMEOUT_MS = 20_000;

function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: SCAN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf-8", env }, (err, stdout) => {
      // The error text can quote the output, which holds command lines: keep only its code.
      if (err) reject(new OdError(500, "could not read the process list", err.code ?? err.signal));
      else resolve(stdout);
    });
  });
}

/** Image names whose command line the Windows query returns; every other process comes back without one. */
function namesOfInterest(engines: EngineDef[]): string[] {
  return [...engines.flatMap((e) => [e.command, ...(e.altCommands ?? [])]).filter((c) => /^[\w .-]+$/.test(c)), ...INTERPRETERS, ...Object.keys(EDITORS)];
}

async function listWindows(engines: EngineDef[]): Promise<Proc[]> {
  // Single quotes only: the script travels as one argument and PowerShell would need double quotes escaped.
  const names = namesOfInterest(engines).map((n) => n.replace(/\./g, "\\.")).join("|");
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    "$epoch=[datetime]'1970-01-01'",
    `$keep='^(${names})(\\.exe)?$'`,
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,ExecutablePath,CommandLine | Where-Object { $_.CreationDate } | ForEach-Object { $k=$_.Name -match $keep; [pscustomobject]@{ p=$_.ProcessId; q=$_.ParentProcessId; n=$_.Name; t=[int64]($_.CreationDate.ToUniversalTime()-$epoch).TotalMilliseconds; x=$(if($k){$_.ExecutablePath}); c=$(if($k){$_.CommandLine}) } } | ConvertTo-Json -Compress",
  ].join("; ");
  const raw: unknown = JSON.parse(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]));
  const out: Proc[] = [];
  for (const r of Array.isArray(raw) ? raw : [raw]) {
    if (!isRecord(r) || typeof r.p !== "number" || typeof r.q !== "number" || typeof r.n !== "string" || typeof r.t !== "number") continue;
    out.push({ pid: r.p, ppid: r.q, name: r.n.toLowerCase().replace(/\.exe$/, ""), path: typeof r.x === "string" ? r.x : "", command: typeof r.c === "string" ? r.c : "", startedAt: r.t });
  }
  return out;
}

/** Parses `ps -o pid=,ppid=,lstart=,args=` output (C locale). */
export function parsePs(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+\w{3}\s+(\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.+)$/.exec(line);
    if (!m) continue;
    const command = m[4]!;
    // App bundles contain spaces, so the image path ends at the first " -" or, failing that, the first space.
    const path = command.includes(".app/") ? command.split(" -")[0]! : command.split(" ")[0]!;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: basename(path).toLowerCase(), path, command, startedAt: Date.parse(m[3]!) });
  }
  return out;
}

/** How the last Windows scan was made (the outside-session scan notes a slow fallback): null before any scan. */
let lastWindowsMethod: "native" | "powershell" | null = null;

/** The method of the last Windows process scan (null before the first scan or on other systems). */
export function windowsScanMethod(): "native" | "powershell" | null {
  return lastWindowsMethod;
}

/**
 * Reads the OS process table. On Windows this calls the Win32 API directly (30-60 ms) and falls back to
 * PowerShell (2+ s) when that is unavailable or fails; `OD_PROCESS_SCAN=powershell` forces the fallback.
 * @param engines Engines to look for; only their command lines (plus interpreters and editors) are requested.
 * @throws OdError(500) when the query fails or times out.
 */
export async function listProcesses(engines: EngineDef[]): Promise<Proc[]> {
  if (process.platform !== "win32") return parsePs(await run("ps", ["-axo", "pid=,ppid=,lstart=,args="], { ...process.env, LC_ALL: "C" }));
  if (process.env.OD_PROCESS_SCAN !== "powershell") {
    try {
      const rows = await listWindowsNative(new Set(namesOfInterest(engines).map((n) => n.toLowerCase())));
      if (rows) {
        lastWindowsMethod = "native";
        return rows;
      }
    } catch {
      // A failed native call is not fatal: the slower PowerShell query gives the same table. Its message would
      // say nothing actionable to the user, so it is not surfaced.
    }
  }
  lastWindowsMethod = "powershell";
  return listWindows(engines);
}

/** Which engine a process is, or null. */
function engineOf(p: Proc, engines: EngineDef[]): string | null {
  if (HELPER_SUBCOMMAND.test(p.command) || DESKTOP_APP.test(p.path)) return null;
  const native = engines.find((e) => e.builtin && (e.command === p.name || e.altCommands?.includes(p.name)));
  if (native) return native.id;
  if (!INTERPRETERS.includes(p.name)) return null;
  return engines.find((e) => e.script?.test(p.command))?.id ?? null;
}

/** Parents from nearest to furthest. Stops at a reused pid: a real parent started before its child. */
function ancestors(p: Proc, byPid: Map<number, Proc>): Proc[] {
  const out: Proc[] = [];
  const seen = new Set([p.pid]);
  for (let cur = p; ; ) {
    const up = byPid.get(cur.ppid);
    if (!up || seen.has(up.pid) || up.startedAt > cur.startedAt) return out;
    seen.add(up.pid);
    out.push(up);
    cur = up;
  }
}

/**
 * Names the program a process runs in.
 *
 * Editors run extensions and integrated terminals in different helper processes of the same image. On Windows the
 * extension host is the one with an inspector port; elsewhere (or when that cannot be read) a shell between the
 * editor and the agent means it was typed into a terminal.
 */
function hostOf(chain: Proc[]): string {
  if (chain.some((p) => /[\\/]auto-harness[\\/]/i.test(`${p.path} ${p.command}`))) return "Auto-Harness";
  if (chain.some((p) => /[\\/]od\.js"?\s+serve(\s|$)/.test(p.command))) return "Orca Difflin";
  for (const [i, p] of chain.entries()) {
    const editor = EDITORS[p.name];
    if (editor) {
      const utility = /--utility-sub-type=node\.mojom\.NodeService/.test(p.command);
      const extension = utility ? /--inspect-port/.test(p.command) : !chain.slice(0, i).some((c) => SHELLS.has(c.name));
      return `${editor} ${extension ? "extension" : "terminal"}`;
    }
    const terminal = TERMINALS[p.name];
    if (terminal) return terminal;
  }
  return chain.some((p) => SHELLS.has(p.name)) ? "Terminal" : "Background";
}

/**
 * Picks the agent CLIs out of a process table.
 * @param procs Process table from {@link listProcesses}.
 * @param engines Engines to recognise (custom engines are skipped: their commands are too generic to match).
 * @param ownPids Processes of this daemon: everything below them is marked `own`.
 */
export function findAgentProcesses(procs: Proc[], engines: EngineDef[], ownPids: ReadonlySet<number>): AgentProcess[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const engineByPid = new Map<number, string>();
  for (const p of procs) {
    const id = engineOf(p, engines);
    if (id) engineByPid.set(p.pid, id);
  }
  const out: AgentProcess[] = [];
  for (const [pid, engineId] of engineByPid) {
    const p = byPid.get(pid)!;
    const chain = ancestors(p, byPid);
    // npm shims (node -> native binary) and sub-agents belong to the agent above them.
    if (chain.some((c) => engineByPid.has(c.pid))) continue;
    out.push({ pid, engineId, host: hostOf(chain), startedAt: p.startedAt, own: ownPids.has(pid) || chain.some((c) => ownPids.has(c.pid)) });
  }
  return out;
}

/** True when a process table contains a running Auto-Harness backend (its socket is only probed in that case). */
export function hasAutoHarness(procs: Proc[]): boolean {
  return procs.some((p) => p.name.startsWith("python") && /(^|[\\/"\s])backend\.py("|\s|$)/.test(p.command));
}
