/**
 * The Orca Difflin daemon: composes config, hive, gates, tasks, workspaces, sessions and guards into the
 * operations the HTTP API and the CLI expose. One daemon runs per project.
 *
 * Mode policies (PRD 4.2) live here: dispatching an unassigned task starts an ephemeral worker in its own
 * worktree in Orca mode, and hands it to the orchestrator in Difflin mode. Everything else is shared.
 *
 * Authorisation is decided by the server layer, which passes an {@link Actor}; methods here enforce the
 * remaining per-object rules (an agent may only act for itself, cannot raise its permissions, etc.).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { attachAutoHarness } from "./auto-harness.js";
import { installClaudeHooks } from "./claude-hooks.js";
import { allAgents, effectiveConfig, findAgent, loadConfig, setMode, type AgentSpec, type Mode, type OdConfig, type PermissionMode, PERMISSION_MODES } from "./config.js";
import { buildLaunch, detectEngines, getEngine, listEngines } from "./engines.js";
import { EventBus, type OdEvent } from "./events.js";
import { ExternalScanner, type ExternalScan, type OwnSessions, type ScanSources } from "./external.js";
import { GateStore, type Gate } from "./gates.js";
import { readIssue, realGitHub, type GitHubRunner, type Issue } from "./github.js";
import { Shipper, type ShipStatus } from "./ship.js";
import { Hive, formatMail, type Act } from "./hive.js";
import { LoopDetector } from "./loop.js";
import { SessionManager, type SessionInfo, type SessionState } from "./sessions.js";
import { TaskStore, type Actor, type Task } from "./tasks.js";
import { OdError, assertId, isRecord, newId, readJsonStore, writeJsonAtomic, newToken } from "./util.js";
import { runCriteria } from "./verify.js";
import { WorkspaceStore, ensureExcluded } from "./workspaces.js";

export type { Actor } from "./tasks.js";

/** Set by Claude Code for its children: a daemon started from its terminal must not pass its own parent's on. */
const PARENT_SESSION_ENV = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SSE_PORT",
]);

/** Absolute path of the compiled CLI (dist/src/cli/od.js). */
export const CLI_PATH = fileURLToPath(new URL("../cli/od.js", import.meta.url));

/** Where the daemon advertises its URL and human token: outside the project, so it is not inside any worktree. */
export function daemonInfoFile(root: string): string {
  const key = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 16);
  return join(homedir(), ".orca-difflin", "daemons", `${key}.json`);
}

/** A worker created for one task (Orca mode); persisted so the roster survives restarts. */
interface WorkerSpec extends AgentSpec {
  taskId: string;
}

/**
 * A session brought in from outside. It lives as long as its terminal: it has no hive mailbox, takes no tasks and is
 * not saved, because it belongs to whatever folder it came from and not to this project's team.
 */
interface VisitorSpec extends AgentSpec {
  /** `engine:ref` while this daemon writes to the original conversation; null for a copy. */
  adopted: string | null;
}

/** Per-agent view used by both UI lenses. */
export interface AgentView extends AgentSpec {
  kind: "orchestrator" | "member" | "worker" | "visitor";
  session: SessionInfo | null;
  unread: number;
  taskId: string | null;
}

/** Options for starting an agent session. */
export interface StartOptions {
  engine?: string;
  model?: string;
  permissions?: PermissionMode;
  prompt?: string;
  taskId?: string | null;
  workspaceId?: string;
}

/** Options for {@link Daemon.open}, used by tests. */
export interface DaemonOptions {
  /** Silence before a session counts as idle. */
  quietMs?: number;
  /** Replaces the OS process list and the CLIs' session stores. */
  scanSources?: ScanSources;
  /** Replaces the GitHub CLI (tests must never reach github.com). */
  github?: GitHubRunner;
}

export class Daemon {
  readonly bus: EventBus;
  readonly gates: GateStore;
  readonly hive: Hive;
  readonly tasks: TaskStore;
  readonly workspaces: WorkspaceStore;
  readonly sessions: SessionManager;
  readonly humanToken: string;
  private cfg: OdConfig;
  private loop: LoopDetector;
  private workers: WorkerSpec[];
  private readonly visitors = new Map<string, VisitorSpec>();
  private readonly external: ExternalScanner;
  private readonly github: GitHubRunner;
  private readonly shipper: Shipper;
  private readonly recent: OdEvent[] = [];
  private readonly timers: NodeJS.Timeout[] = [];

  private constructor(
    readonly root: string,
    readonly dataDir: string,
    opts: DaemonOptions,
  ) {
    this.cfg = loadConfig(root);
    this.external = new ExternalScanner(() => listEngines(this.cfg), () => this.ownSessions(), opts.scanSources);
    mkdirSync(dataDir, { recursive: true });
    this.bus = new EventBus(join(dataDir, "hive", "log.jsonl"), (err) => console.error("[od] listener error", err));
    this.gates = new GateStore(join(dataDir, "gates.json"), this.bus);
    this.hive = new Hive(dataDir, this.bus, this.gates, this.cfg.guards.maxHops);
    this.workspaces = new WorkspaceStore(root, dataDir, this.bus);
    this.github = opts.github ?? realGitHub();
    this.shipper = new Shipper(root, this.workspaces, this.github);
    this.sessions = new SessionManager(this.bus, opts.quietMs ?? 2500);
    this.loop = new LoopDetector(this.cfg.guards.loop.repeats, this.cfg.guards.loop.windowMin);
    this.workers = readJsonStore<WorkerSpec[]>(join(dataDir, "workers.json"), []);
    this.humanToken = newToken();
    this.tasks = new TaskStore(join(dataDir, "tasks.json"), this.bus, {
      gates: this.gates,
      run: runCriteria,
      cwdFor: (t) => (t.workspaceId ? (this.workspaces.find(t.workspaceId)?.path ?? root) : root),
      feedback: (t, text) => this.feedback(t, text),
      settings: () => this.cfg.verification,
      isCoordinator: (id) => id === this.cfg.orchestrator.id,
      workspaceExists: (id) => this.workspaces.find(id) !== undefined,
    });
    for (const spec of allAgents(this.cfg)) this.hive.ensureHome(spec);
    for (const w of this.workers) this.hive.ensureHome(w, `Created for task ${w.taskId}.`);
    this.writeShims();
    this.bus.on((e) => this.onEvent(e));
    this.timers.push(setInterval(() => this.safely(() => this.hive.routeOutboxes()), 1000));
    for (const t of this.timers) t.unref();
  }

  /**
   * Opens the daemon for a project (does not start the HTTP server).
   * @param root Project root containing orca-difflin.json.
   * @param opts Test hooks; the defaults suit real use.
   */
  static async open(root: string, opts: DaemonOptions = {}): Promise<Daemon> {
    const d = new Daemon(root, join(root, ".orca-difflin"), opts);
    await ensureExcluded(root);
    return d;
  }

  /** Stops timers, kills sessions and waits for them to exit. */
  async close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.sessions.shutdown();
  }

  private safely(fn: () => unknown): void {
    try {
      fn();
    } catch (err) {
      console.error("[od]", err);
    }
  }

  /** Current configuration (as on disk). */
  config(): OdConfig {
    return this.cfg;
  }

  /** Effective configuration for the current mode. */
  effective(): OdConfig {
    return effectiveConfig(this.cfg);
  }

  /** Re-reads orca-difflin.json (after an edit on disk) and applies guard settings. */
  reloadConfig(): OdConfig {
    this.cfg = loadConfig(this.root);
    this.loop = new LoopDetector(this.cfg.guards.loop.repeats, this.cfg.guards.loop.windowMin);
    for (const spec of allAgents(this.cfg)) this.hive.ensureHome(spec);
    this.bus.emit("config.changed", { mode: this.cfg.mode });
    return this.cfg;
  }

  /** Switches the lens (rewrites only `mode`). Running agents are untouched (PRD G1). */
  switchMode(mode: Mode): OdConfig {
    this.cfg = setMode(this.root, mode);
    this.bus.emit("config.changed", { mode });
    return this.cfg;
  }

  /** The last events (for the activity feed when a client connects). */
  recentEvents(limit = 100): OdEvent[] {
    return this.recent.slice(-limit);
  }

  private writeShims(): void {
    const bin = join(this.dataDir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "od.cmd"), `@"${process.execPath}" "${CLI_PATH}" %*\r\n`, { encoding: "utf-8" });
    const sh = join(bin, "od");
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${CLI_PATH}" "$@"\n`, { encoding: "utf-8" });
    try {
      chmodSync(sh, 0o755);
    } catch {
      // chmod is meaningless on some Windows filesystems; od.cmd covers Windows.
    }
  }

  // ---------------------------------------------------------------- roster

  /** Finds an agent spec among config agents, the orchestrator, workers and brought-in sessions. */
  spec(agentId: string): AgentSpec | undefined {
    return findAgent(this.cfg, agentId) ?? this.workers.find((w) => w.id === agentId) ?? this.visitors.get(agentId);
  }

  /** Every agent with its live session and unread mail count. */
  agents(): AgentView[] {
    const view = (spec: AgentSpec, kind: AgentView["kind"], taskId: string | null): AgentView => ({
      ...spec,
      kind,
      taskId,
      session: this.sessions.byAgent(spec.id) ?? null,
      unread: this.hive.has(spec.id) ? this.hive.unreadCount(spec.id) : 0,
    });
    return [
      ...allAgents(this.cfg).map((a) => view(a, a.id === this.cfg.orchestrator.id ? "orchestrator" : "member", null)),
      ...this.workers.map((w) => view(w, "worker", w.taskId)),
      // An ended visitor keeps its last terminal on show: that is where "session not found" and the like appear.
      ...[...this.visitors.values()].map(({ adopted: _adopted, ...v }) => ({ ...view(v, "visitor", null), session: this.lastSession(v.id) })),
    ];
  }

  private lastSession(agentId: string): SessionInfo | null {
    return this.sessions.list().find((s) => s.agentId === agentId) ?? null;
  }

  /** Summary for `od status` and the UI header. */
  status(): Record<string, unknown> {
    const eff = this.effective();
    const tasks = this.tasks.list();
    const count = (s: string) => tasks.filter((t) => t.status === s).length;
    return {
      project: this.cfg.project.name,
      root: this.root,
      mode: this.cfg.mode,
      permissions: eff.permissions.default,
      isolation: eff.workspaces.isolation,
      unassigned: eff.tasks.unassigned,
      agents: this.agents().map((a) => ({ id: a.id, name: a.name, kind: a.kind, state: a.session?.state ?? "offline", unread: a.unread })),
      tasks: { total: tasks.length, todo: count("todo"), doing: count("doing"), verifying: count("verifying"), blocked: count("blocked"), done: count("done"), failed: count("failed") },
      openGates: this.gates.openCount(),
    };
  }

  /** Installed engines (for the UI and `od doctor`). */
  engines() {
    return detectEngines(this.cfg);
  }

  // ---------------------------------------------------------------- sessions from outside

  private ownSessions(): OwnSessions {
    const live = this.sessions.list().filter((s) => s.state !== "exited");
    const running = new Set(live.map((s) => s.agentId));
    return {
      pids: new Set([process.pid, ...live.map((s) => s.pid).filter((pid) => pid > 0)]),
      adopted: new Set([...this.visitors.values()].flatMap((v) => (v.adopted && running.has(v.id) ? [v.adopted] : []))),
      live: live.filter((s) => !s.attached).map((s) => ({ engineId: s.engineId, cwd: s.cwd, startedAt: Date.parse(s.startedAt) })),
    };
  }

  /** Agent sessions started outside Orca Difflin: editor extensions, terminals, Auto-Harness. */
  externalSessions(): Promise<ExternalScan> {
    return this.external.list();
  }

  /**
   * Brings an outside session onto the roster: attaches to it, resumes it, or continues a copy (see AdoptAction).
   * The program, conversation and folder come from our own scan, never from the caller, so this cannot be used to
   * run arbitrary commands. Nothing is written into that folder (no Claude hooks): it is not this project's.
   * @param externalId Id from {@link externalSessions}.
   * @param opts Permission mode (default `supervised`: the folder is outside this project's policy) and model.
   */
  async adopt(externalId: string, opts: { permissions?: PermissionMode; model?: string } = {}): Promise<SessionInfo> {
    if (opts.permissions && !PERMISSION_MODES.includes(opts.permissions)) throw new OdError(400, "unknown permission mode");
    const target = await this.external.find(assertId(externalId, "session id"));
    if (!target) throw new OdError(404, "that session is no longer there; refresh the list");
    const { session: s, ref, autoHarnessPort } = target;
    if (!s.action) throw new OdError(409, s.reason ?? "that session cannot be continued here");
    const permissions = opts.permissions ?? "supervised";
    const key = autoHarnessPort === null ? `${s.engineId}:${ref}` : `auto-harness:${ref}`;
    const launch = autoHarnessPort === null ? buildLaunch(this.cfg, s.engineId, { permissions, model: opts.model, resume: { ref, fork: s.action === "copy" } }) : null;
    const attach = autoHarnessPort === null ? undefined : await attachAutoHarness(autoHarnessPort, ref);
    // Checked after the last await: two quick requests may both have seen the session as available.
    if (this.ownSessions().adopted.has(key)) {
      attach?.kill();
      throw new OdError(409, "that session is already here");
    }
    const folder = s.cwd ?? this.root;
    const visitor: VisitorSpec = {
      id: newId("v"),
      name: s.title ?? `${s.engineName} in ${basename(folder)}`,
      role: `${s.engineName}, ${basename(folder)}`,
      engine: s.engineId,
      adopted: s.action === "copy" ? null : key,
    };
    const { session } = this.sessions.spawn({
      agentId: visitor.id,
      engineId: s.engineId,
      // Not a registered workspace: agents may read workspace diffs, and this folder is none of their business.
      workspaceId: visitor.id,
      taskId: null,
      cwd: folder,
      file: launch?.file ?? "",
      args: launch?.args ?? [],
      display: launch ? `${launch.display}  [${permissions}]` : `${s.engineName} in Auto-Harness`,
      env: this.sessionEnv(),
      hooks: false,
      attach,
    });
    this.visitors.set(visitor.id, visitor);
    // Again after session.started: only now does the scan know that this conversation is taken.
    this.external.invalidate();
    return session;
  }

  /** True for a brought-in session, which other agents must not see: its title and folder belong to other work. */
  isVisitor(agentId: string): boolean {
    return this.visitors.has(agentId);
  }

  /** Takes an ended visitor off the roster. */
  removeVisitor(agentId: string): void {
    if (!this.visitors.has(assertId(agentId, "agent id"))) throw new OdError(404, "only sessions brought in from outside can be removed");
    if (this.sessions.byAgent(agentId)) throw new OdError(409, "stop it first");
    // Its ended sessions go first: once it is off the list, nothing marks them as hidden from agents.
    this.sessions.forget(agentId);
    this.visitors.delete(agentId);
    this.external.invalidate();
  }

  // ---------------------------------------------------------------- sessions

  /**
   * Starts a session for an agent. Agents may wake teammates but cannot pick engines or raise permissions:
   * an agent-started session always uses the agent's configured settings.
   * @param agentId Agent to start.
   * @param opts Engine/model/permission overrides (human only), first prompt, task binding.
   * @param actor Who asked.
   */
  async startAgent(agentId: string, opts: StartOptions, actor: Actor): Promise<SessionInfo> {
    const spec = this.spec(assertId(agentId, "agent id"));
    if (!spec || (actor.kind === "agent" && actor.id !== agentId && this.isVisitor(agentId))) throw new OdError(404, "agent not found");
    if (actor.kind === "agent" && (opts.engine || opts.model || opts.permissions)) throw new OdError(403, "agents cannot choose engines, models or permissions");
    if (actor.kind === "agent" && opts.prompt) {
      // An agent never types straight into a teammate's terminal: its words travel as hive mail, which is
      // redacted, hop-counted and logged, and the mail flush types them in when the teammate is idle.
      this.hive.send({ from: actor.id, to: spec.id, act: "request", subject: `Wake-up note from ${actor.id}`, body: opts.prompt });
      opts = { ...opts, prompt: undefined };
    }
    const existing = this.sessions.byAgent(spec.id);
    if (existing) {
      if (opts.prompt) this.sessions.deliver(existing.id, opts.prompt);
      return existing;
    }
    if (this.visitors.has(spec.id)) throw new OdError(409, "this session has ended; bring it in again from the list of sessions outside Orca Difflin");
    const eff = this.effective();
    if (opts.permissions && !PERMISSION_MODES.includes(opts.permissions)) throw new OdError(400, "unknown permission mode");
    const permissions = opts.permissions ?? spec.permissions ?? eff.permissions.default;
    const engineId = opts.engine ?? spec.engine;
    const model = opts.model ?? spec.model;
    const launch = buildLaunch(this.cfg, engineId, { permissions, model });
    const ws = opts.workspaceId
      ? this.workspaces.get(opts.workspaceId)
      : await this.workspaces.create({ id: spec.id, owner: spec.id, taskId: opts.taskId ?? null, isolation: eff.workspaces.isolation, branchPrefix: eff.workspaces.branchPrefix });
    const hooks = getEngine(this.cfg, engineId).hooks === "claude";
    if (hooks) installClaudeHooks(ws.path, process.execPath, CLI_PATH, join(this.dataDir, "backups"));
    const { session } = this.sessions.spawn({
      agentId: spec.id,
      engineId,
      workspaceId: ws.id,
      taskId: opts.taskId ?? null,
      cwd: ws.path,
      file: launch.file,
      args: launch.args,
      display: `${launch.display}  [${permissions}]`,
      env: this.sessionEnv(),
      hooks,
      initialPrompt: opts.prompt,
    });
    return session;
  }

  private sessionEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !PARENT_SESSION_ENV.has(k)) env[k] = v;
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const sep = process.platform === "win32" ? ";" : ":";
    env[pathKey] = `${join(this.dataDir, "bin")}${sep}${env[pathKey] ?? ""}`;
    env.OD_URL = this.url ?? "";
    env.OD_CLI = `"${process.execPath}" "${CLI_PATH}"`;
    env.OD_HIVE = this.hive.root;
    return env;
  }

  /** Base URL, set by the server once it listens. */
  url: string | null = null;

  /** Writes `daemon.json` for the CLI (human token; user-only file permissions where the OS supports them). */
  advertise(url: string): string {
    this.url = url;
    const file = daemonInfoFile(this.root);
    mkdirSync(join(file, ".."), { recursive: true });
    // Created owner-only from the start (no window with default permissions); Windows ignores the mode and the
    // user profile ACL protects the file instead.
    writeJsonAtomic(file, { root: this.root, url, token: this.humanToken, pid: process.pid, startedAt: new Date().toISOString() }, 0o600);
    return file;
  }

  /** Session owned by an agent actor; refuses acting on other agents' sessions. */
  ownSession(actor: Actor, sessionId: string): SessionInfo {
    const s = this.sessions.get(sessionId);
    if (actor.kind === "agent" && s.agentId !== actor.id) throw new OdError(403, "agents can only act on their own session");
    return s;
  }

  // ---------------------------------------------------------------- hooks

  /**
   * Handles a Claude Code hook event from `od hook`. Returns the JSON Claude should read on stdout.
   * The Stop decision is computed before the state changes, so unread mail is handed over through the
   * hook (Claude keeps working) instead of being typed into the terminal a moment later.
   */
  hook(sessionId: string, event: string, payload: Record<string, unknown>): Record<string, unknown> {
    const s = this.sessions.get(sessionId);
    if (event === "Stop") {
      const decision = this.hive.stopHookDecision(s.agentId, payload.stop_hook_active === true);
      if ("decision" in decision) {
        this.sessions.applyHook(sessionId, "UserPromptSubmit", {});
        return decision;
      }
    }
    this.sessions.applyHook(sessionId, event, payload);
    if (event === "PreToolUse" && typeof payload.tool_name === "string") {
      const alert = this.loop.observe(s.agentId, payload.tool_name, payload.tool_input ?? null);
      if (alert) {
        this.bus.emit("guard.loop", { alert, sessionId });
        // One open loop gate per agent: further alerts while the human has not answered would only bury it.
        const pending = this.gates.list("open").some((g) => g.kind === "loop" && g.ref.agentId === s.agentId);
        if (this.cfg.guards.loop.action === "gate" && !pending) {
          this.gates.create({
            kind: "loop",
            title: `${this.spec(s.agentId)?.name ?? s.agentId} repeated ${alert.tool} ${alert.count} times in ${alert.windowMin} min`,
            body: `Repeated call (normalised): ${alert.sample}`,
            from: s.agentId,
            options: ["stop", "continue"],
            ref: { sessionId, agentId: s.agentId },
          });
        }
      }
    }
    return {};
  }

  // ---------------------------------------------------------------- mail

  /**
   * Sends a message as the actor. Agents always send as themselves.
   */
  send(actor: Actor, input: { to: string; act: Act; subject: string; body?: string; inReplyTo?: string | null }) {
    const from = actor.kind === "human" ? "human" : actor.id;
    return this.hive.send({ ...input, from });
  }

  /** Types unread mail into an idle session (engines without a Stop-hook drain, or mail that arrived while idle). */
  private flushMail(agentId: string): void {
    const s = this.sessions.byAgent(agentId);
    if (!s || s.state !== "idle" || !this.hive.has(agentId) || this.hive.unreadCount(agentId) === 0) return;
    const mail = this.hive.inbox(agentId, true);
    // Unparseable files are set aside by inbox(); typing "0 new messages" would wake the agent for nothing.
    if (mail.length > 0) this.sessions.deliver(s.id, formatMail(mail));
  }

  private feedback(task: Task, text: string): void {
    if (!task.assignee || !this.hive.has(task.assignee)) return;
    this.hive.send({ from: "system", to: task.assignee, act: "inform", subject: `Verification feedback for ${task.id}`, body: text });
  }

  // ---------------------------------------------------------------- tasks

  /** Builds the brief typed into a worker or agent for a task. */
  brief(task: Task, agentId: string): string {
    const criteria = task.doneCriteria.length > 0 ? task.doneCriteria : this.cfg.verification.defaultDoneCriteria;
    return [
      `You are ${agentId} in an Orca Difflin team. Read ${join(this.hive.root, "PROTOCOL.md")} once.`,
      `Task ${task.id}: ${task.title}`,
      task.body ? `\n${task.body}\n` : "",
      criteria.length > 0 ? `Done when these pass (the daemon runs them, not you): ${criteria.join(" && ")}` : "No automatic checks: the human reviews the result.",
      `When finished run: od task done ${task.id} --note "<summary>". Questions for the human: od ask --question "...".`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  /**
   * Dispatches a task according to the mode policy (PRD 8.1 / 8.2).
   * - assigned to a team member: mail the task and wake the member's session;
   * - unassigned + "worker": create a worker with its own worktree and start it with the brief;
   * - unassigned + "orchestrator": mail the orchestrator, who decides.
   */
  async dispatch(taskId: string, actor: Actor, opts: { engine?: string } = {}): Promise<{ task: Task; agentId: string; sessionId: string | null }> {
    const task = this.tasks.get(taskId);
    if (task.status !== "todo" && task.status !== "blocked") throw new OdError(409, `task is ${task.status}`);
    if (task.deps.some((d) => this.tasks.get(d).status !== "done")) throw new OdError(409, "dependencies are not done yet");
    if (actor.kind === "agent" && opts.engine) throw new OdError(403, "agents cannot choose engines");
    if (task.assignee && this.visitors.has(task.assignee)) throw new OdError(409, "sessions brought in from outside take prompts, not tasks");
    if (task.status === "blocked") this.tasks.reopen(task.id);
    const eff = this.effective();

    if (task.assignee && findAgent(this.cfg, task.assignee)) {
      const agentId = task.assignee;
      this.hive.send({ from: actor.kind === "human" ? "human" : actor.id, to: agentId, act: "request", subject: `Task ${task.id}: ${task.title}`, body: this.brief(task, agentId) });
      const s = await this.startAgent(agentId, { taskId: task.id, engine: opts.engine }, { kind: "human" });
      // Criteria must run where the member actually works: its session's workspace (a worktree in Orca mode).
      this.tasks.update(task.id, { status: "doing", workspaceId: this.workspaces.find(s.workspaceId) ? s.workspaceId : null }, { kind: "human" });
      this.flushMail(agentId);
      return { task: this.tasks.get(task.id), agentId, sessionId: s.id };
    }

    if (!task.assignee && eff.tasks.unassigned === "orchestrator") {
      const orch = this.cfg.orchestrator.id;
      this.hive.send({ from: actor.kind === "human" ? "human" : actor.id, to: orch, act: "request", subject: `Assign task ${task.id}: ${task.title}`, body: `Pick the right teammate (see od agents), set them as assignee with od task update ${task.id} --assignee <id>, then od task dispatch ${task.id}.\n\n${task.body}` });
      const s = await this.startAgent(orch, {}, { kind: "human" });
      this.flushMail(orch);
      return { task, agentId: orch, sessionId: s.id };
    }

    const workerId = task.assignee ?? `w-${task.id}`.slice(0, 64);
    if (!this.workers.some((w) => w.id === workerId)) {
      const n = this.workers.length + 1;
      const worker: WorkerSpec = { id: workerId, name: `Worker ${n}`, role: "Worker", engine: opts.engine ?? this.cfg.engines.default, taskId: task.id, brief: `Ephemeral worker for task ${task.id}.` };
      this.workers.push(worker);
      writeJsonAtomic(join(this.dataDir, "workers.json"), this.workers);
      this.hive.ensureHome(worker, `Created for task ${task.id}: ${task.title}`);
    }
    // A worker that is still running keeps its worktree; a fresh one gets the task's workspace (created once).
    const live = this.sessions.byAgent(workerId);
    const ws = live
      ? this.workspaces.get(live.workspaceId)
      : await this.workspaces.create({ id: task.id, owner: workerId, taskId: task.id, isolation: eff.workspaces.isolation, branchPrefix: eff.workspaces.branchPrefix });
    this.tasks.update(task.id, { assignee: workerId, status: "doing", workspaceId: ws.id }, { kind: "human" });
    const s = await this.startAgent(workerId, { taskId: task.id, workspaceId: ws.id, prompt: this.brief(this.tasks.get(task.id), workerId) }, { kind: "human" });
    return { task: this.tasks.get(task.id), agentId: workerId, sessionId: s.id };
  }

  /**
   * Sends review notes on diff lines to the workspace owner's session (PRD F-WS-2).
   * @param workspaceId Workspace reviewed.
   * @param notes File, line and comment triples.
   */
  sendReviewNotes(workspaceId: string, notes: Array<{ file: string; line: number; text: string }>): { delivered: boolean; agentId: string | null } {
    const ws = this.workspaces.get(workspaceId);
    if (!Array.isArray(notes) || notes.length === 0 || notes.length > 100) throw new OdError(400, "notes must be 1-100 items");
    const lines = notes.map((n) => {
      if (typeof n.file !== "string" || typeof n.text !== "string" || !Number.isInteger(n.line)) throw new OdError(400, "each note needs file, line and text");
      return `- ${n.file}:${n.line}: ${n.text.slice(0, 2000)}`;
    });
    const text = `Review notes on your changes in ${ws.path}:\n${lines.join("\n")}\nAddress each note, then continue.`;
    if (!ws.owner) return { delivered: false, agentId: null };
    this.hive.send({ from: "human", to: ws.owner, act: "request", subject: `Review notes (${notes.length})`, body: text });
    this.flushMail(ws.owner);
    return { delivered: true, agentId: ws.owner };
  }

  // ---------------------------------------------------------------- shipping (human only, enforced by the server)

  /** Which ship actions a workspace allows now, with reasons. */
  shipStatus(workspaceId: string): Promise<ShipStatus> {
    return this.shipper.status(workspaceId);
  }

  /** Commits everything in a workspace. */
  commitWorkspace(workspaceId: string, message: string): Promise<{ commit: string }> {
    return this.shipper.commit(workspaceId, message);
  }

  /** Merges a worker's branch into the project's current branch and tells the worker. */
  async mergeWorkspace(workspaceId: string): Promise<{ into: string; commit: string }> {
    const ws = this.workspaces.get(workspaceId);
    const res = await this.shipper.merge(workspaceId, this.taskTitle(ws.taskId));
    if (ws.owner) {
      this.hive.send({ from: "human", to: ws.owner, act: "inform", subject: `Merged into ${res.into}`, body: `Your branch ${ws.branch} was merged into ${res.into}. The Changes tab now shows only work after this point.` });
      this.flushMail(ws.owner);
    }
    return res;
  }

  /** Pushes a worker's branch and opens a pull request (title defaults to the task title). */
  openPullRequest(workspaceId: string, pr: { title?: string; body?: string }): Promise<{ url: string; existed: boolean }> {
    const ws = this.workspaces.get(workspaceId);
    return this.shipper.pullRequest(workspaceId, { title: pr.title ?? this.taskTitle(ws.taskId), body: pr.body });
  }

  /** A GitHub issue of this project, to start a task from it. */
  issue(ref: string): Promise<Issue> {
    return readIssue(this.github, this.root, ref);
  }

  private taskTitle(taskId: string | null): string | undefined {
    if (!taskId) return undefined;
    try {
      return this.tasks.get(taskId).title;
    } catch {
      // The task was deleted; the commits still describe the work.
      return undefined;
    }
  }

  // ---------------------------------------------------------------- gates

  /** An agent asks the human a question (becomes a gate; the answer comes back as mail). */
  ask(actor: Actor, question: string): Gate {
    if (actor.kind !== "agent") throw new OdError(400, "only agents ask; the human answers");
    const res = this.hive.send({ from: actor.id, to: "human", act: "query", subject: question.slice(0, 200), body: question });
    if (res.status !== "escalated") throw new OdError(500, "question was not escalated");
    return this.gates.get(res.gateId);
  }

  private onGateAnswered(gate: Gate): void {
    if (gate.ref.taskId) this.tasks.resolveGate(gate);
    if (gate.kind === "loop" && gate.ref.agentId) {
      if (gate.answer === "stop" && gate.ref.sessionId) this.safely(() => this.sessions.interrupt(gate.ref.sessionId!));
      this.loop.reset(gate.ref.agentId);
    }
    if (gate.kind === "message" && gate.answer === "deliver" && gate.ref.messageId) {
      const m = this.hive.escalated(gate.ref.messageId);
      if (m) this.hive.forceDeliver(m);
    }
    if (gate.kind === "question" && this.hive.has(gate.from)) {
      this.hive.send({ from: "human", to: gate.from, act: "inform", subject: `Answer: ${gate.title}`.slice(0, 200), body: gate.answer ?? "", inReplyTo: gate.ref.messageId ?? null });
    }
  }

  private onEvent(e: OdEvent): void {
    if (e.type !== "session.output") {
      this.recent.push(e);
      if (this.recent.length > 500) this.recent.splice(0, this.recent.length - 500);
    }
    // What runs here decides what counts as elsewhere. The UI reloads that list on these same events.
    if (e.type === "session.started" || e.type === "session.exited") this.external.invalidate();
    if (e.type === "gate.answered") this.safely(() => this.onGateAnswered(e.gate as Gate));
    if (e.type === "message.delivered") for (const r of e.recipients as string[]) this.safely(() => this.flushMail(r));
    if (e.type === "session.state" && (e.session as SessionInfo).state === "idle") this.safely(() => this.flushMail((e.session as SessionInfo).agentId));
  }

  /**
   * Waits for an agent to reach a state (herdr `agent wait`).
   * @param timeoutSec Capped at 900 s.
   */
  wait(agentId: string, states: SessionState[], timeoutSec: number) {
    if (!this.spec(assertId(agentId, "agent id"))) throw new OdError(404, "agent not found");
    return this.sessions.wait(agentId, states, Math.min(Math.max(timeoutSec, 1), 900) * 1000);
  }

  /**
   * The daemon already serving a project, if its info file names a process that is still alive.
   * `od serve` uses it to refuse a second daemon; a file left by a killed daemon is reported as stale (null).
   * @param root Project root.
   * @returns The advertised URL and pid, or null when no live daemon is advertised.
   */
  static running(root: string): { url: string; pid: number } | null {
    const file = daemonInfoFile(root);
    if (!existsSync(file)) return null;
    let info: unknown;
    try {
      info = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
    } catch {
      return null;
    }
    if (!isRecord(info) || typeof info.pid !== "number" || typeof info.url !== "string") return null;
    try {
      // Signal 0 checks that the process exists without touching it.
      process.kill(info.pid, 0);
    } catch (err) {
      // EPERM: the process exists but belongs to someone else, so the pid is alive.
      if ((err as NodeJS.ErrnoException).code !== "EPERM") return null;
    }
    return { url: info.url, pid: info.pid };
  }
}
