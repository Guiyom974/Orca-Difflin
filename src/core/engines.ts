/**
 * Engine registry: the agent CLIs Orca Difflin can run, how to find them on PATH, and how to translate the
 * normalised permission modes (PRD E-8, after T3 Code) into each CLI's own flags.
 *
 * Entry points: {@link listEngines}, {@link getEngine}, {@link detectEngines}, {@link buildLaunch}.
 *
 * Security invariant: a launch spec is built only from the validated config (command, args, model) and fixed
 * flag tables. Prompts are never part of it; they are typed into the PTY later (PRD F-ENG-3). On Windows,
 * `.cmd`/`.bat` shims must run through cmd.exe, so their arguments are rejected if they contain cmd syntax.
 *
 * Flag tables were checked against `--help` of Claude Code 2.1, Codex CLI 0.121 and Gemini CLI 0.65
 * (2026-12-19); they may drift with newer releases.
 */
import { existsSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";
import type { CustomEngine, OdConfig, PermissionMode } from "./config.js";
import { OdError } from "./util.js";

/** How an engine reports its state: through Claude Code hooks, or only through output heuristics / `od report`. */
export type HookKind = "claude" | "none";

/** A runnable engine definition. */
export interface EngineDef {
  id: string;
  name: string;
  command: string;
  baseArgs: string[];
  hooks: HookKind;
  installHint: string;
  /** Maps a normalised permission mode to CLI flags. */
  permissionArgs: (mode: PermissionMode) => string[];
  /** Maps a model name to CLI flags. */
  modelArgs: (model: string) => string[];
  builtin: boolean;
}

const BUILTINS: EngineDef[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    baseArgs: [],
    hooks: "claude",
    installHint: "npm install -g @anthropic-ai/claude-code, then run `claude` once to sign in",
    permissionArgs: (m) =>
      ({ supervised: [], "auto-edits": ["--permission-mode", "acceptEdits"], auto: ["--permission-mode", "auto"], full: ["--permission-mode", "bypassPermissions"], plan: ["--permission-mode", "plan"] })[m],
    modelArgs: (model) => ["--model", model],
    builtin: true,
  },
  {
    id: "codex",
    name: "Codex CLI",
    command: "codex",
    baseArgs: [],
    hooks: "none",
    installHint: "npm install -g @openai/codex, then `codex login`",
    permissionArgs: (m) =>
      ({
        supervised: ["-a", "untrusted", "-s", "workspace-write"],
        "auto-edits": ["-a", "on-request", "-s", "workspace-write"],
        auto: ["-a", "on-request", "-s", "workspace-write"],
        full: ["-a", "never", "-s", "danger-full-access"],
        plan: ["-a", "on-request", "-s", "read-only"],
      })[m],
    modelArgs: (model) => ["-m", model],
    builtin: true,
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    command: "gemini",
    baseArgs: [],
    hooks: "none",
    installHint: "npm install -g @google/gemini-cli, then run `gemini` once to sign in",
    permissionArgs: (m) =>
      ({ supervised: ["--approval-mode", "default"], "auto-edits": ["--approval-mode", "auto_edit"], auto: ["--approval-mode", "auto_edit"], full: ["--approval-mode", "yolo"], plan: ["--approval-mode", "plan"] })[m],
    modelArgs: (model) => ["-m", model],
    builtin: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    baseArgs: [],
    hooks: "none",
    installHint: "npm install -g opencode-ai (permissions are set in OpenCode's own config)",
    permissionArgs: () => [],
    modelArgs: (model) => ["--model", model],
    builtin: true,
  },
  {
    id: "aider",
    name: "Aider",
    command: "aider",
    baseArgs: [],
    hooks: "none",
    installHint: "python -m pip install aider-install && aider-install",
    permissionArgs: (m) => (m === "full" ? ["--yes-always"] : []),
    modelArgs: (model) => ["--model", model],
    builtin: true,
  },
];

function fromCustom(c: CustomEngine): EngineDef {
  return {
    id: c.id,
    name: c.name,
    command: c.command,
    baseArgs: c.args,
    hooks: "none",
    installHint: `custom engine: make sure "${c.command}" is installed`,
    permissionArgs: () => [],
    modelArgs: () => [],
    builtin: false,
  };
}

/** All engines: built-ins plus the config's custom engines (a custom id overrides a built-in one). */
export function listEngines(cfg: OdConfig): EngineDef[] {
  const custom = cfg.engines.custom.map(fromCustom);
  const ids = new Set(custom.map((e) => e.id));
  return [...BUILTINS.filter((e) => !ids.has(e.id)), ...custom];
}

/**
 * Looks up an engine by id.
 * @throws OdError(400) for an unknown engine id.
 */
export function getEngine(cfg: OdConfig, id: string): EngineDef {
  const e = listEngines(cfg).find((x) => x.id === id);
  if (!e) throw new OdError(400, `unknown engine "${id}"`);
  return e;
}

/**
 * Finds an executable on PATH (with PATHEXT on Windows), or checks an explicit path.
 * @param command Program name or path.
 * @param env Environment to read PATH/PATHEXT from.
 * @returns Absolute path, or null when not found.
 */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const isWin = process.platform === "win32";
  const exts = isWin ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const candidates = (base: string) => (isWin && extname(base) === "" ? exts.map((e) => base + e.toLowerCase()) : [base]);
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return candidates(command).find(isFile) ?? null;
  }
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    for (const cand of candidates(join(dir, command))) if (isFile(cand)) return cand;
  }
  return null;
}

/** Result of PATH detection for one engine. */
export interface EngineStatus {
  id: string;
  name: string;
  installed: boolean;
  path: string | null;
  installHint: string;
  hooks: HookKind;
}

/** Detects which engines are installed. Cheap (filesystem only); never executes the engines. */
export function detectEngines(cfg: OdConfig): EngineStatus[] {
  return listEngines(cfg).map((e) => {
    const path = resolveExecutable(e.command);
    return { id: e.id, name: e.name, installed: path !== null && existsSync(path), path, installHint: e.installHint, hooks: e.hooks };
  });
}

/** What the PTY layer needs to start a process. `args` is a raw command line string for cmd.exe on Windows. */
export interface LaunchSpec {
  file: string;
  args: string[] | string;
  engine: EngineDef;
  display: string;
}

/** cmd.exe metacharacters: an argument containing any of these could change the command run by a .cmd shim. */
const CMD_UNSAFE = /[&|<>^%!"()\r\n]/;

/**
 * Builds the process launch for an engine. Throws when the engine is not installed or when an argument would
 * be unsafe for cmd.exe.
 * @param cfg Configuration (for custom engines).
 * @param engineId Engine to run.
 * @param opts Permission mode and optional model.
 */
export function buildLaunch(cfg: OdConfig, engineId: string, opts: { permissions: PermissionMode; model?: string }): LaunchSpec {
  const engine = getEngine(cfg, engineId);
  const resolved = resolveExecutable(engine.command);
  if (!resolved) throw new OdError(400, `engine "${engine.name}" is not installed (${engine.installHint})`);
  const args = [...engine.baseArgs, ...engine.permissionArgs(opts.permissions), ...(opts.model ? engine.modelArgs(opts.model) : [])];
  const display = [engine.command, ...args].join(" ");
  const ext = extname(resolved).toLowerCase();
  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    for (const a of args) if (CMD_UNSAFE.test(a)) throw new OdError(400, `argument "${a}" is not allowed for a .cmd engine`);
    const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
    const line = [`"${resolved}"`, ...args.map(quote)].join(" ");
    return { file: process.env.ComSpec ?? "cmd.exe", args: `/d /s /c "${line}"`, engine, display };
  }
  return { file: resolved, args, engine, display };
}
