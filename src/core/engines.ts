/**
 * Engine registry: the agent CLIs Orca Difflin can run, how to find them on PATH, and how to translate the
 * normalised permission modes (PRD E-8, after T3 Code) into each CLI's own flags.
 *
 * Entry points: {@link listEngines}, {@link getEngine}, {@link detectEngines}, {@link buildLaunch}.
 *
 * Security invariant: a launch spec is built only from the validated config (command, args, model), fixed flag
 * tables and, when resuming, a session reference that passed {@link SESSION_REF}. Prompts are never part of it;
 * they are typed into the PTY later (PRD F-ENG-3). On Windows, `.cmd`/`.bat` shims must run through cmd.exe, so
 * their arguments are rejected if they contain cmd syntax.
 *
 * Permission rule: a mode a CLI cannot express falls back to the CLI's own prompting (never to something looser),
 * and `plan` is refused when the CLI has no read-only start, because silently starting a writing agent is worse.
 *
 * Flags were checked on 2026-12-20 against the installed `--help` of Claude Code, Codex, Gemini CLI, Copilot CLI,
 * OpenCode, Kilo Code, Qwen Code, Antigravity CLI, Kimi Code, MiMo and Z.ai CLI. Cursor, Cline, Aider, Amp, Goose,
 * Crush, Droid, Kiro and Auggie come from their documentation only (not installed on the development machine).
 */
import { statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join } from "node:path";
import type { CustomEngine, OdConfig, PermissionMode } from "./config.js";
import { OdError } from "./util.js";

/** How an engine reports its state: through Claude Code hooks, or only through output heuristics / `od report`. */
export type HookKind = "claude" | "none";

/** How a CLI continues an earlier conversation. */
export interface ResumeSupport {
  /** Arguments that continue session `ref`. */
  resume: (ref: string) => string[];
  /** Arguments that continue a copy of session `ref`, leaving the original untouched. Absent: no such feature. */
  fork?: (ref: string) => string[];
}

/** A runnable engine definition. */
export interface EngineDef {
  id: string;
  name: string;
  command: string;
  /** Other names the same CLI installs under, tried after `command`. */
  altCommands?: string[];
  baseArgs: string[];
  hooks: HookKind;
  installHint: string;
  /** Maps a normalised permission mode to CLI flags; null when the CLI cannot start in that mode. */
  permissionArgs: (mode: PermissionMode) => string[] | null;
  /** Maps a model name to CLI flags; null when the model is only chosen inside the CLI. */
  modelArgs: (model: string) => string[] | null;
  resume?: ResumeSupport;
  /** Package path that identifies the CLI when it runs as a script under node, bun or python. */
  script?: RegExp;
  builtin: boolean;
}

/** Session references come from other programs' files, so only plain ids may reach a command line. */
export const SESSION_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{5,79}$/;

/** A model name: letters, digits and the separators providers use. It can never look like a flag. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;

type Modes = Partial<Record<PermissionMode, string[]>>;

/** Flags per mode. An unlisted mode means "ask as usual"; an unlisted `plan` means "not available". */
const modes = (table: Modes) => (mode: PermissionMode) => table[mode] ?? (mode === "plan" ? null : []);
const modelFlag = (flag: string) => (model: string) => [flag, model];
const noModelFlag = () => null;

/** Built-in engines, most widely used first: `od doctor` and the pickers show them in this order. */
const BUILTINS: EngineDef[] = (
  [
    {
      id: "claude",
      name: "Claude Code",
      command: "claude",
      hooks: "claude",
      installHint: "npm install -g @anthropic-ai/claude-code, then run `claude` once to sign in",
      permissionArgs: modes({ "auto-edits": ["--permission-mode", "acceptEdits"], auto: ["--permission-mode", "auto"], full: ["--permission-mode", "bypassPermissions"], plan: ["--permission-mode", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--resume", ref], fork: (ref) => ["--resume", ref, "--fork-session"] },
      script: /@anthropic-ai[\\/]claude-code[\\/]/i,
    },
    {
      id: "codex",
      name: "Codex CLI",
      command: "codex",
      installHint: "npm install -g @openai/codex, then `codex login`",
      permissionArgs: modes({
        supervised: ["-a", "untrusted", "-s", "workspace-write"],
        "auto-edits": ["-a", "on-request", "-s", "workspace-write"],
        auto: ["-a", "on-request", "-s", "workspace-write"],
        full: ["-a", "never", "-s", "danger-full-access"],
        plan: ["-a", "on-request", "-s", "read-only"],
      }),
      modelArgs: modelFlag("-m"),
      resume: { resume: (ref) => ["resume", ref], fork: (ref) => ["fork", ref] },
      script: /@openai[\\/]codex[\\/]/i,
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      command: "gemini",
      installHint: "npm install -g @google/gemini-cli, then run `gemini` once to sign in",
      permissionArgs: modes({ supervised: ["--approval-mode", "default"], "auto-edits": ["--approval-mode", "auto_edit"], auto: ["--approval-mode", "auto_edit"], full: ["--approval-mode", "yolo"], plan: ["--approval-mode", "plan"] }),
      modelArgs: modelFlag("-m"),
      resume: { resume: (ref) => ["--resume", ref] },
      script: /@google[\\/]gemini-cli[\\/]/i,
    },
    {
      id: "copilot",
      name: "GitHub Copilot CLI",
      command: "copilot",
      installHint: "npm install -g @github/copilot, then run `copilot` once to sign in",
      permissionArgs: modes({ "auto-edits": ["--allow-tool=write"], auto: ["--allow-tool=write"], full: ["--allow-all"], plan: ["--plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => [`--resume=${ref}`] },
      script: /@github[\\/]copilot[\\/]/i,
    },
    {
      id: "cursor",
      name: "Cursor CLI",
      // The CLI also installs as plain `agent`, a name too generic to trust when searching PATH.
      command: "cursor-agent",
      installHint: "see https://cursor.com/cli",
      permissionArgs: modes({ full: ["--force"], plan: ["--plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--resume", ref] },
      script: /[\\/]cursor-agent[\\/]/i,
    },
    {
      id: "opencode",
      name: "OpenCode",
      command: "opencode",
      installHint: "npm install -g opencode-ai",
      permissionArgs: modes({ full: ["--auto"], plan: ["--agent", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--session", ref], fork: (ref) => ["--session", ref, "--fork"] },
      script: /[\\/]opencode-ai[\\/]/i,
    },
    {
      id: "kilo",
      name: "Kilo Code",
      command: "kilo",
      altCommands: ["kilocode"],
      installHint: "npm install -g @kilocode/cli",
      permissionArgs: modes({ full: ["--auto"], plan: ["--agent", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--session", ref], fork: (ref) => ["--session", ref, "--fork"] },
      script: /@kilocode[\\/]cli[\\/]/i,
    },
    {
      id: "qwen",
      name: "Qwen Code",
      command: "qwen",
      installHint: "npm install -g @qwen-code/qwen-code",
      permissionArgs: modes({ supervised: ["--approval-mode", "default"], "auto-edits": ["--approval-mode", "auto-edit"], auto: ["--approval-mode", "auto"], full: ["--approval-mode", "yolo"], plan: ["--approval-mode", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--resume", ref], fork: (ref) => ["--resume", ref, "--fork-session"] },
      script: /@qwen-code[\\/]qwen-code[\\/]|[\\/]qwen-code[\\/]lib[\\/]/i,
    },
    {
      id: "agy",
      name: "Antigravity CLI",
      command: "agy",
      installHint: "see https://antigravity.google",
      permissionArgs: modes({ "auto-edits": ["--mode", "accept-edits"], auto: ["--mode", "auto"], full: ["--dangerously-skip-permissions"], plan: ["--mode", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--conversation", ref] },
    },
    {
      id: "cline",
      name: "Cline CLI",
      command: "cline",
      installHint: "npm install -g cline",
      // Cline approves every tool by default, so each asking mode has to switch that off explicitly.
      permissionArgs: modes({ supervised: ["--auto-approve", "false"], "auto-edits": ["--auto-approve", "false"], auto: ["--auto-approve", "false"], full: ["--auto-approve", "true"], plan: ["--plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--id", ref] },
      script: /node_modules[\\/]cline[\\/]/i,
    },
    {
      id: "aider",
      name: "Aider",
      command: "aider",
      installHint: "python -m pip install aider-install && aider-install",
      permissionArgs: modes({ full: ["--yes-always"], plan: ["--chat-mode", "ask"] }),
      modelArgs: modelFlag("--model"),
      script: /[\\/]aider(-chat)?[\\/]|\s-m\s+aider(\s|$)/i,
    },
    {
      id: "amp",
      name: "Amp",
      command: "amp",
      installHint: "npm install -g @ampcode/cli",
      permissionArgs: modes({ full: ["--dangerously-allow-all"] }),
      modelArgs: noModelFlag,
      resume: { resume: (ref) => ["threads", "continue", ref] },
      script: /@(ampcode[\\/]cli|sourcegraph[\\/]amp)[\\/]/i,
    },
    {
      id: "goose",
      name: "Goose",
      command: "goose",
      baseArgs: ["session"],
      installHint: "see https://block.github.io/goose (permissions and model are set in Goose's own config)",
      permissionArgs: modes({}),
      modelArgs: noModelFlag,
      resume: { resume: (ref) => ["--resume", "--session-id", ref], fork: (ref) => ["--resume", "--fork", "--session-id", ref] },
    },
    {
      id: "crush",
      name: "Crush",
      command: "crush",
      installHint: "npm install -g @charmland/crush",
      permissionArgs: modes({ full: ["--yolo"] }),
      modelArgs: noModelFlag,
      resume: { resume: (ref) => ["--session", ref] },
      script: /@charmland[\\/]crush[\\/]/i,
    },
    {
      id: "droid",
      name: "Factory Droid",
      command: "droid",
      installHint: "see https://docs.factory.ai (the autonomy level is set inside Droid)",
      permissionArgs: modes({}),
      modelArgs: noModelFlag,
      resume: { resume: (ref) => ["--resume", ref] },
    },
    {
      id: "kiro",
      name: "Kiro CLI",
      command: "kiro-cli",
      baseArgs: ["chat"],
      installHint: "see https://kiro.dev/docs/cli",
      permissionArgs: modes({ full: ["--trust-all-tools"] }),
      modelArgs: noModelFlag,
      resume: { resume: (ref) => ["--resume-id", ref] },
    },
    {
      id: "auggie",
      name: "Auggie",
      command: "auggie",
      installHint: "npm install -g @augmentcode/auggie",
      permissionArgs: modes({}),
      modelArgs: modelFlag("--model"),
      script: /@augmentcode[\\/]auggie[\\/]/i,
    },
    {
      id: "kimi",
      name: "Kimi Code",
      command: "kimi",
      installHint: "npm install -g @moonshot-ai/kimi-code, then `kimi login`",
      // Kimi's names are the other way round from most CLIs: --yolo still asks for risky actions, --auto never asks.
      permissionArgs: modes({ auto: ["--yolo"], full: ["--auto"], plan: ["--plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--session", ref] },
      script: /@moonshot-ai[\\/]kimi-code[\\/]/i,
    },
    {
      id: "mimo",
      name: "MiMo Code",
      command: "mimo",
      installHint: "npm install -g @mimo-ai/cli",
      permissionArgs: modes({ full: ["--yolo"], plan: ["--agent", "plan"] }),
      modelArgs: modelFlag("--model"),
      resume: { resume: (ref) => ["--session", ref], fork: (ref) => ["--session", ref, "--fork"] },
      script: /@mimo-ai[\\/]cli[\\/]/i,
    },
    {
      id: "zai",
      name: "Z.ai CLI",
      command: "zai",
      installHint: "npm install -g @guizmo-ai/zai-cli",
      permissionArgs: modes({}),
      modelArgs: modelFlag("--model"),
      script: /@guizmo-ai[\\/]zai-cli[\\/]/i,
    },
  ] satisfies Array<Omit<EngineDef, "baseArgs" | "hooks" | "builtin"> & Partial<EngineDef>>
).map((e) => ({ baseArgs: [], hooks: "none" as const, ...e, builtin: true }));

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
  // PATHEXT also lists .JS or .VBS, which CreateProcess cannot start: only accept what a launch can run.
  const exts = isWin ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => /^\.(com|exe|bat|cmd)$/i.test(e)) : [""];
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
    // Windows accepts quoted PATH entries, and some installers write them.
    for (const cand of candidates(join(dir.replace(/^"|"$/g, ""), command))) if (isFile(cand)) return cand;
  }
  return null;
}

/** Finds an engine's executable under its main command or any alternative name. */
export function findEngine(engine: EngineDef, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const command of [engine.command, ...(engine.altCommands ?? [])]) {
    const path = resolveExecutable(command, env);
    if (path) return path;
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
    const path = findEngine(e);
    return { id: e.id, name: e.name, installed: path !== null, path, installHint: e.installHint, hooks: e.hooks };
  });
}

/** What the PTY layer needs to start a process. `args` is a raw command line string for cmd.exe on Windows. */
export interface LaunchSpec {
  file: string;
  args: string[] | string;
  engine: EngineDef;
  display: string;
}

function modelArgs(engine: EngineDef, model: string | undefined): string[] {
  if (!model) return [];
  if (!MODEL_NAME.test(model)) throw new OdError(400, "invalid model name");
  const args = engine.modelArgs(model);
  if (!args) throw new OdError(400, `${engine.name} has no model flag; choose the model inside it`);
  return args;
}

function resumeArgs(engine: EngineDef, resume: { ref: string; fork: boolean } | undefined): string[] {
  if (!resume) return [];
  if (!SESSION_REF.test(resume.ref)) throw new OdError(400, "invalid session reference");
  const build = resume.fork ? engine.resume?.fork : engine.resume?.resume;
  if (!build) throw new OdError(400, `${engine.name} cannot ${resume.fork ? "copy" : "resume"} a session from the command line`);
  return build(resume.ref);
}

/** cmd.exe metacharacters: an argument containing any of these could change the command run by a .cmd shim. */
const CMD_UNSAFE = /[&|<>^%!"()\r\n]/;

/**
 * Builds the process launch for an engine. Throws when the engine is not installed or when an argument would
 * be unsafe for cmd.exe.
 * @param cfg Configuration (for custom engines).
 * @param engineId Engine to run.
 * @param opts Permission mode, optional model, and optionally an earlier session to continue (`fork`: as a copy).
 */
export function buildLaunch(cfg: OdConfig, engineId: string, opts: { permissions: PermissionMode; model?: string; resume?: { ref: string; fork: boolean } }): LaunchSpec {
  const engine = getEngine(cfg, engineId);
  const resolved = findEngine(engine);
  if (!resolved) throw new OdError(400, `engine "${engine.name}" is not installed (${engine.installHint})`);
  const permissionArgs = engine.permissionArgs(opts.permissions);
  if (!permissionArgs) throw new OdError(400, `${engine.name} cannot start in ${opts.permissions} mode; pick another permission mode`);
  // Flags go before the resume arguments: for Codex and Amp those are a subcommand that inherits the flags.
  const args = [...engine.baseArgs, ...permissionArgs, ...modelArgs(engine, opts.model), ...resumeArgs(engine, opts.resume)];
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
