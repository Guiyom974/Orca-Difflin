/**
 * The single configuration file `orca-difflin.json` (PRD section 5).
 *
 * One file drives both products. `mode` selects the lens ("orca" or "difflin"); the effective config is the
 * shared top level deep-merged with `modes[mode]`, so switching mode never needs a second file.
 *
 * Entry points: {@link loadConfig}, {@link validateConfig}, {@link effectiveConfig}, {@link setMode},
 * {@link defaultConfig}. Validation is strict: unknown keys and out-of-range values are rejected with the JSON
 * path of the offending field, because a silently ignored typo in a permissions block is a security bug.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ID_PATTERN, OdError, isRecord, writeJsonAtomic } from "./util.js";

export const CONFIG_FILE = "orca-difflin.json";
export const MODES = ["orca", "difflin"] as const;
export const PERMISSION_MODES = ["supervised", "auto-edits", "auto", "full", "plan"] as const;
export const ISOLATIONS = ["worktree", "folder"] as const;
export const UNASSIGNED_POLICIES = ["worker", "orchestrator"] as const;
export const LOOP_ACTIONS = ["gate", "alert"] as const;

export type Mode = (typeof MODES)[number];
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type Isolation = (typeof ISOLATIONS)[number];
export type UnassignedPolicy = (typeof UNASSIGNED_POLICIES)[number];

/** A launchable command that is not one of the built-in engines (Claude Squad "profiles"). */
export interface CustomEngine {
  id: string;
  name: string;
  command: string;
  args: string[];
}

/** A persistent team member (Difflin "employee", Orca "bot profile"). */
export interface AgentSpec {
  id: string;
  name: string;
  role: string;
  engine: string;
  model?: string;
  brief?: string;
  permissions?: PermissionMode;
}

/** Settings that a mode may override. Same shape for both modes so the merge is predictable. */
export interface ModeOverrides {
  permissions?: { default?: PermissionMode };
  workspaces?: { isolation?: Isolation; branchPrefix?: string };
  tasks?: { unassigned?: UnassignedPolicy };
}

/** The full configuration as stored on disk. */
export interface OdConfig {
  version: 1;
  mode: Mode;
  project: { name: string };
  server: { host: string; port: number };
  engines: { default: string; custom: CustomEngine[] };
  permissions: { default: PermissionMode };
  workspaces: { isolation: Isolation; branchPrefix: string };
  tasks: { unassigned: UnassignedPolicy };
  orchestrator: { id: string; name: string; engine: string };
  agents: AgentSpec[];
  verification: { maxRounds: number; timeoutSec: number; defaultDoneCriteria: string[] };
  guards: { maxHops: number; loop: { repeats: number; windowMin: number; action: (typeof LOOP_ACTIONS)[number] } };
  modes: { orca: ModeOverrides; difflin: ModeOverrides };
}

/**
 * Returns a complete default configuration. Mode defaults follow PRD section 4.2.
 * @param projectName Display name for the project.
 */
export function defaultConfig(projectName: string): OdConfig {
  return {
    version: 1,
    mode: "orca",
    project: { name: projectName },
    server: { host: "127.0.0.1", port: 4317 },
    engines: { default: "claude", custom: [] },
    permissions: { default: "supervised" },
    workspaces: { isolation: "worktree", branchPrefix: "od/" },
    tasks: { unassigned: "worker" },
    orchestrator: { id: "manager", name: "Wren", engine: "claude" },
    agents: [
      { id: "researcher", name: "Ada", role: "Researcher", engine: "claude", brief: "Finds, reads and cites sources. Writes findings to memory." },
      { id: "builder", name: "Rui", role: "Engineer", engine: "claude", brief: "Implements tasks test-first and keeps diffs small." },
    ],
    verification: { maxRounds: 3, timeoutSec: 300, defaultDoneCriteria: [] },
    guards: { maxHops: 6, loop: { repeats: 5, windowMin: 10, action: "gate" } },
    modes: {
      orca: { permissions: { default: "auto-edits" }, workspaces: { isolation: "worktree" }, tasks: { unassigned: "worker" } },
      difflin: { permissions: { default: "supervised" }, workspaces: { isolation: "folder" }, tasks: { unassigned: "orchestrator" } },
    },
  };
}

/** Collects validation errors with JSON paths so the user sees every problem at once. */
class Checker {
  readonly errors: string[] = [];

  fail(path: string, msg: string): void {
    this.errors.push(`${path}: ${msg}`);
  }

  obj(path: string, v: unknown, allowed: readonly string[], required: readonly string[] = allowed): v is Record<string, unknown> {
    if (!isRecord(v)) {
      this.fail(path, "must be an object");
      return false;
    }
    for (const k of Object.keys(v)) if (!allowed.includes(k)) this.fail(`${path}.${k}`, "unknown key");
    for (const k of required) if (!(k in v)) this.fail(`${path}.${k}`, "is required");
    return true;
  }

  str(path: string, v: unknown, opts: { max?: number; pattern?: RegExp; min?: number } = {}): void {
    if (typeof v !== "string") return this.fail(path, "must be a string");
    if (v.length < (opts.min ?? 1)) return this.fail(path, "must not be empty");
    if (v.length > (opts.max ?? 200)) return this.fail(path, `must be at most ${opts.max ?? 200} characters`);
    if (opts.pattern && !opts.pattern.test(v)) this.fail(path, `must match ${opts.pattern}`);
  }

  int(path: string, v: unknown, min: number, max: number): void {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) this.fail(path, `must be an integer from ${min} to ${max}`);
  }

  oneOf(path: string, v: unknown, values: readonly string[]): void {
    if (typeof v !== "string" || !values.includes(v)) this.fail(path, `must be one of ${values.join(", ")}`);
  }

  strArray(path: string, v: unknown, maxItems: number, maxLen: number): void {
    if (!Array.isArray(v)) return this.fail(path, "must be an array");
    if (v.length > maxItems) this.fail(path, `must have at most ${maxItems} items`);
    v.forEach((item, i) => this.str(`${path}[${i}]`, item, { max: maxLen }));
  }
}

/** Hosts the daemon may bind to: loopback only in v0.1 (PRD section 10). */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

function checkOverrides(c: Checker, path: string, v: unknown): void {
  if (!c.obj(path, v, ["permissions", "workspaces", "tasks"], [])) return;
  if (v.permissions !== undefined && c.obj(`${path}.permissions`, v.permissions, ["default"], [])) {
    if (v.permissions.default !== undefined) c.oneOf(`${path}.permissions.default`, v.permissions.default, PERMISSION_MODES);
  }
  if (v.workspaces !== undefined && c.obj(`${path}.workspaces`, v.workspaces, ["isolation", "branchPrefix"], [])) {
    if (v.workspaces.isolation !== undefined) c.oneOf(`${path}.workspaces.isolation`, v.workspaces.isolation, ISOLATIONS);
    if (v.workspaces.branchPrefix !== undefined) c.str(`${path}.workspaces.branchPrefix`, v.workspaces.branchPrefix, { max: 32, pattern: /^[a-z0-9][a-z0-9/_-]*$/ });
  }
  if (v.tasks !== undefined && c.obj(`${path}.tasks`, v.tasks, ["unassigned"], [])) {
    if (v.tasks.unassigned !== undefined) c.oneOf(`${path}.tasks.unassigned`, v.tasks.unassigned, UNASSIGNED_POLICIES);
  }
}

/**
 * Validates an unknown value as an {@link OdConfig}.
 * @param raw Parsed JSON.
 * @returns The value typed as OdConfig.
 * @throws OdError(400) listing every invalid field by JSON path.
 */
export function validateConfig(raw: unknown): OdConfig {
  const c = new Checker();
  const top = ["version", "mode", "project", "server", "engines", "permissions", "workspaces", "tasks", "orchestrator", "agents", "verification", "guards", "modes"];
  if (c.obj("$", raw, top)) {
    if (raw.version !== 1) c.fail("$.version", "must be 1");
    c.oneOf("$.mode", raw.mode, MODES);
    if (c.obj("$.project", raw.project, ["name"])) c.str("$.project.name", raw.project.name, { max: 80 });
    if (c.obj("$.server", raw.server, ["host", "port"])) {
      c.oneOf("$.server.host", raw.server.host, LOOPBACK_HOSTS);
      c.int("$.server.port", raw.server.port, 0, 65535);
    }
    const engineIds = new Set<string>();
    if (c.obj("$.engines", raw.engines, ["default", "custom"])) {
      c.str("$.engines.default", raw.engines.default, { max: 64, pattern: ID_PATTERN });
      if (!Array.isArray(raw.engines.custom)) c.fail("$.engines.custom", "must be an array");
      else
        raw.engines.custom.forEach((e: unknown, i: number) => {
          const p = `$.engines.custom[${i}]`;
          if (!c.obj(p, e, ["id", "name", "command", "args"])) return;
          c.str(`${p}.id`, e.id, { max: 64, pattern: ID_PATTERN });
          c.str(`${p}.name`, e.name, { max: 80 });
          // A bare program name or path: no shell syntax, because it is executed without a shell.
          c.str(`${p}.command`, e.command, { max: 260, pattern: /^[^&|;<>`$\n\r]+$/ });
          c.strArray(`${p}.args`, e.args, 64, 400);
          if (typeof e.id === "string") engineIds.add(e.id);
        });
    }
    if (c.obj("$.permissions", raw.permissions, ["default"])) c.oneOf("$.permissions.default", raw.permissions.default, PERMISSION_MODES);
    if (c.obj("$.workspaces", raw.workspaces, ["isolation", "branchPrefix"])) {
      c.oneOf("$.workspaces.isolation", raw.workspaces.isolation, ISOLATIONS);
      c.str("$.workspaces.branchPrefix", raw.workspaces.branchPrefix, { max: 32, pattern: /^[a-z0-9][a-z0-9/_-]*$/ });
    }
    if (c.obj("$.tasks", raw.tasks, ["unassigned"])) c.oneOf("$.tasks.unassigned", raw.tasks.unassigned, UNASSIGNED_POLICIES);
    if (c.obj("$.orchestrator", raw.orchestrator, ["id", "name", "engine"])) {
      c.str("$.orchestrator.id", raw.orchestrator.id, { max: 64, pattern: ID_PATTERN });
      c.str("$.orchestrator.name", raw.orchestrator.name, { max: 40 });
      c.str("$.orchestrator.engine", raw.orchestrator.engine, { max: 64, pattern: ID_PATTERN });
    }
    const seen = new Set<string>();
    if (!Array.isArray(raw.agents)) c.fail("$.agents", "must be an array");
    else {
      if (raw.agents.length > 50) c.fail("$.agents", "must have at most 50 agents");
      raw.agents.forEach((a: unknown, i: number) => {
        const p = `$.agents[${i}]`;
        if (!c.obj(p, a, ["id", "name", "role", "engine", "model", "brief", "permissions"], ["id", "name", "role", "engine"])) return;
        c.str(`${p}.id`, a.id, { max: 64, pattern: ID_PATTERN });
        if (typeof a.id === "string") {
          if (seen.has(a.id)) c.fail(`${p}.id`, "duplicate agent id");
          if (isRecord(raw.orchestrator) && a.id === raw.orchestrator.id) c.fail(`${p}.id`, "clashes with the orchestrator id");
          seen.add(a.id);
        }
        c.str(`${p}.name`, a.name, { max: 40 });
        c.str(`${p}.role`, a.role, { max: 60 });
        c.str(`${p}.engine`, a.engine, { max: 64, pattern: ID_PATTERN });
        if (a.model !== undefined) c.str(`${p}.model`, a.model, { max: 80, pattern: /^[A-Za-z0-9._:/-]+$/ });
        if (a.brief !== undefined) c.str(`${p}.brief`, a.brief, { max: 2000 });
        if (a.permissions !== undefined) c.oneOf(`${p}.permissions`, a.permissions, PERMISSION_MODES);
      });
    }
    if (c.obj("$.verification", raw.verification, ["maxRounds", "timeoutSec", "defaultDoneCriteria"])) {
      c.int("$.verification.maxRounds", raw.verification.maxRounds, 1, 10);
      c.int("$.verification.timeoutSec", raw.verification.timeoutSec, 5, 3600);
      c.strArray("$.verification.defaultDoneCriteria", raw.verification.defaultDoneCriteria, 10, 500);
    }
    if (c.obj("$.guards", raw.guards, ["maxHops", "loop"])) {
      c.int("$.guards.maxHops", raw.guards.maxHops, 1, 50);
      if (c.obj("$.guards.loop", raw.guards.loop, ["repeats", "windowMin", "action"])) {
        c.int("$.guards.loop.repeats", raw.guards.loop.repeats, 2, 100);
        c.int("$.guards.loop.windowMin", raw.guards.loop.windowMin, 1, 240);
        c.oneOf("$.guards.loop.action", raw.guards.loop.action, LOOP_ACTIONS);
      }
    }
    if (c.obj("$.modes", raw.modes, ["orca", "difflin"])) {
      checkOverrides(c, "$.modes.orca", raw.modes.orca);
      checkOverrides(c, "$.modes.difflin", raw.modes.difflin);
    }
  }
  if (c.errors.length > 0) throw new OdError(400, `invalid ${CONFIG_FILE}:\n  ${c.errors.join("\n  ")}`);
  return raw as unknown as OdConfig;
}

/**
 * Computes the effective configuration: top level deep-merged with `modes[mode]` (the mode wins).
 * @param cfg A validated configuration.
 * @returns A new object; `cfg` is not mutated.
 */
export function effectiveConfig(cfg: OdConfig): OdConfig {
  const o = cfg.modes[cfg.mode];
  return {
    ...cfg,
    permissions: { ...cfg.permissions, ...o.permissions },
    workspaces: { ...cfg.workspaces, ...o.workspaces },
    tasks: { ...cfg.tasks, ...o.tasks },
  };
}

/**
 * Loads and validates `<root>/orca-difflin.json`.
 * @param root Project root directory.
 * @throws OdError(404) when the file is missing, OdError(400) when it is invalid JSON or fails validation.
 */
export function loadConfig(root: string): OdConfig {
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) throw new OdError(404, `${CONFIG_FILE} not found in ${root}; run "od init" first`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
  } catch (err) {
    throw new OdError(400, `${CONFIG_FILE} is not valid JSON`, err);
  }
  return validateConfig(raw);
}

/**
 * Writes a validated configuration atomically.
 * @param root Project root directory.
 * @param cfg Configuration to persist (validated again before writing).
 */
export function saveConfig(root: string, cfg: OdConfig): void {
  writeJsonAtomic(join(root, CONFIG_FILE), validateConfig(cfg));
}

/**
 * Changes only the `mode` field on disk (PRD rule C4) and returns the new configuration.
 * @param root Project root directory.
 * @param mode The lens to switch to.
 */
export function setMode(root: string, mode: Mode): OdConfig {
  if (!MODES.includes(mode)) throw new OdError(400, `mode must be one of ${MODES.join(", ")}`);
  const cfg = loadConfig(root);
  const next: OdConfig = { ...cfg, mode };
  saveConfig(root, next);
  return next;
}

/**
 * Finds an agent by id among the roster and the orchestrator.
 * @param cfg Configuration.
 * @param id Agent id.
 * @returns The agent spec (the orchestrator is returned as a spec with role "Orchestrator"), or undefined.
 */
export function findAgent(cfg: OdConfig, id: string): AgentSpec | undefined {
  if (id === cfg.orchestrator.id) return { id, name: cfg.orchestrator.name, role: "Orchestrator", engine: cfg.orchestrator.engine };
  return cfg.agents.find((a) => a.id === id);
}

/** All agents including the orchestrator, orchestrator first. */
export function allAgents(cfg: OdConfig): AgentSpec[] {
  const orch = findAgent(cfg, cfg.orchestrator.id);
  return orch ? [orch, ...cfg.agents] : [...cfg.agents];
}
