/**
 * Sessions: engine processes in PTYs, owned by the daemon so they survive the UI closing (PRD F-ENG-2..4, E-7).
 *
 * Each session keeps a capped scrollback for reattaching clients and a state machine
 * (`starting -> idle | working | blocked -> exited`). State comes from three sources, in order of trust:
 *   1. hooks (Claude Code lifecycle events, via `od hook`),
 *   2. reports (`od report`, the herdr-style protocol with per-source increasing `seq`, PRD E-5),
 *   3. a heuristic on terminal output (activity = working, quiet = idle, prompt patterns = blocked) that only
 *      runs until a hook or report has been seen for the session.
 *
 * Prompts are queued and typed into the PTY once the session has been quiet for `quietMs` (PRD F-ENG-3).
 */
import type { EventBus } from "./events.js";
import { spawnPty, type PtyProcess } from "./pty.js";
import { OdError, newId, newToken, nowIso } from "./util.js";

export const SESSION_STATES = ["starting", "idle", "working", "blocked", "exited"] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** Public view of a session (never includes the agent token). */
export interface SessionInfo {
  id: string;
  agentId: string;
  engineId: string;
  workspaceId: string;
  taskId: string | null;
  cwd: string;
  display: string;
  state: SessionState;
  stateSource: "start" | "heuristic" | "report" | "hook" | "exit";
  message: string | null;
  tool: string | null;
  hooks: boolean;
  /** A shared view of a terminal another program owns: stopping it detaches, and the CLI keeps running there. */
  attached: boolean;
  pid: number;
  startedAt: string;
  updatedAt: string;
  exitCode: number | null;
}

interface Session extends SessionInfo {
  token: string;
  pty: PtyProcess;
  scrollback: ScrollbackBuffer;
  /** Output since the last keystroke we sent: prompt detection must not see questions already answered. */
  sinceInput: string;
  /** Output arrived while working and the prompt check was left to the next tick (see `spawn`). */
  checkPending: boolean;
  lastOutputAt: number;
  driven: boolean;
  seqBySource: Map<string, number>;
  queue: string[];
  /** When a prompt was typed into a hook-driven session that has not acknowledged it yet (0: nothing pending). */
  awaitingAck: number;
}

/** Options for {@link SessionManager.spawn}. */
export interface SpawnOptions {
  agentId: string;
  engineId: string;
  workspaceId: string;
  taskId: string | null;
  cwd: string;
  file: string;
  args: string[] | string;
  display: string;
  env: Record<string, string>;
  hooks: boolean;
  initialPrompt?: string;
  cols?: number;
  rows?: number;
  /** An already connected terminal to use instead of starting `file`. */
  attach?: PtyProcess;
}

const SCROLLBACK_MAX = 512 * 1024;
/** How long a hook-driven session may take to acknowledge a typed prompt before the queue moves on anyway. */
const ACK_TIMEOUT_MS = 30_000;
/** Exited sessions kept for the UI (scrollback and exit code); older ones are dropped to bound memory. */
const KEEP_EXITED = 20;
/** Concurrent wait() calls allowed (resource limit for long-polling clients). */
const MAX_WAITERS = 64;
/** Patterns that mean "a CLI is waiting for a human decision" (checked on the visible tail only). */
const BLOCKED_PATTERNS = /(\(y\/n\)|\[y\/n\]|yes\/no|do you want to|allow (this|once|always)|press enter to continue|approve\?)/i;
// Strips CSI/OSC escape sequences so prompt detection sees plain text.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Strips ANSI escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Above this many chunks the buffer joins them into one string, so a stream of one-byte writes stays cheap to read. */
const MAX_PARTS = 8192;

/**
 * Bounded text buffer that keeps the newest `max` characters of a stream.
 *
 * Appending is O(chunk): chunks are kept in a list and the oldest ones are dropped whole. The previous
 * `(buffer + chunk).slice(-max)` copied the full 512 KiB on every chunk, which capped a session at about 12 MB/s
 * with 4 KiB chunks and 1 MB/s with 256 B chunks (measured), enough for a fast build log to stall the daemon.
 */
export class ScrollbackBuffer {
  private parts: string[] = [];
  /** Index of the oldest live chunk; dropped chunks are blanked and the array is compacted now and then. */
  private head = 0;
  private length = 0;

  /** @param max Characters to keep (at least 1). */
  constructor(private readonly max: number) {}

  /** Characters currently held (between `max` and `max` plus one chunk once the buffer has filled). */
  get size(): number {
    return this.length;
  }

  /** Appends a chunk of output. */
  append(chunk: string): void {
    if (chunk.length === 0) return;
    const data = chunk.length > this.max ? chunk.slice(-this.max) : chunk;
    this.parts.push(data);
    this.length += data.length;
    while (this.length - this.parts[this.head]!.length >= this.max) {
      this.length -= this.parts[this.head]!.length;
      this.parts[this.head++] = "";
    }
    if (this.head > 1024 && this.head * 2 > this.parts.length) {
      this.parts = this.parts.slice(this.head);
      this.head = 0;
    }
    if (this.parts.length - this.head > MAX_PARTS) {
      const all = this.text();
      this.parts = [all];
      this.head = 0;
      this.length = all.length;
    }
  }

  /** The newest `max` characters, oldest first. */
  text(): string {
    const all = this.parts.slice(this.head).join("");
    return all.length > this.max ? all.slice(-this.max) : all;
  }
}

/** Owns every running session. */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** Pending wait() calls; each holds a bus listener and an HTTP request open. */
  private waiters = 0;
  private readonly timer: NodeJS.Timeout;

  /**
   * @param bus Event bus (`session.started`, `session.state`, `session.output`, `session.exited`).
   * @param quietMs Silence after which a session counts as idle and queued prompts are typed in.
   * @param maxSessions Upper bound on live sessions (resource limit).
   */
  constructor(
    private readonly bus: EventBus,
    private readonly quietMs = 2500,
    private readonly maxSessions = 32,
  ) {
    this.timer = setInterval(() => this.tick(), 250);
    this.timer.unref();
  }

  /**
   * Stops the heuristic timer, kills every live session and waits (bounded) until they have exited, so the
   * caller can release their working directories (Windows keeps a directory locked while a process uses it).
   * @param timeoutMs Upper bound on the wait.
   */
  async shutdown(timeoutMs = 5000): Promise<void> {
    clearInterval(this.timer);
    const live = [...this.sessions.values()].filter((s) => s.state !== "exited");
    for (const s of live) s.pty.kill();
    const end = Date.now() + timeoutMs;
    while (live.some((s) => s.state !== "exited") && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  private view(s: Session): SessionInfo {
    const { token: _t, pty: _p, scrollback: _s, sinceInput: _i, checkPending: _c, lastOutputAt: _l, driven: _d, seqBySource: _q, queue: _u, awaitingAck: _a, ...info } = s;
    return { ...info };
  }

  /** All sessions (live and exited), newest first. */
  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => this.view(s)).reverse();
  }

  /** @throws OdError(404) for an unknown session. */
  get(id: string): SessionInfo {
    return this.view(this.must(id));
  }

  private must(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new OdError(404, "session not found");
    return s;
  }

  /** The newest live session of an agent, if any. */
  byAgent(agentId: string): SessionInfo | undefined {
    const live = [...this.sessions.values()].filter((s) => s.agentId === agentId && s.state !== "exited");
    const s = live[live.length - 1];
    return s ? this.view(s) : undefined;
  }

  /** Resolves an agent token to its session (used by the HTTP auth layer). */
  byToken(token: string): SessionInfo | undefined {
    for (const s of this.sessions.values()) if (s.token === token && s.state !== "exited") return this.view(s);
    return undefined;
  }

  /** Scrollback for a reattaching client. */
  scrollback(id: string): string {
    return this.must(id).scrollback.text();
  }

  /**
   * Starts an engine process. The agent token is generated here and injected as OD_TOKEN.
   * @returns The public session view and its agent token.
   */
  spawn(opts: SpawnOptions): { session: SessionInfo; token: string } {
    const live = [...this.sessions.values()].filter((s) => s.state !== "exited").length;
    if (live >= this.maxSessions) throw new OdError(429, `at most ${this.maxSessions} live sessions`);
    this.pruneExited();
    const id = newId("s");
    const token = newToken();
    const env = { ...opts.env, OD_SESSION_ID: id, OD_TOKEN: token, OD_AGENT_ID: opts.agentId };
    const pty = opts.attach ?? spawnPty(opts.file, opts.args, { cwd: opts.cwd, env, cols: opts.cols, rows: opts.rows });
    const now = nowIso();
    const s: Session = {
      id,
      agentId: opts.agentId,
      engineId: opts.engineId,
      workspaceId: opts.workspaceId,
      taskId: opts.taskId,
      cwd: opts.cwd,
      display: opts.display,
      state: "starting",
      stateSource: "start",
      message: null,
      tool: null,
      hooks: opts.hooks,
      attached: opts.attach !== undefined,
      pid: pty.pid,
      startedAt: now,
      updatedAt: now,
      exitCode: null,
      token,
      pty,
      scrollback: new ScrollbackBuffer(SCROLLBACK_MAX),
      sinceInput: "",
      checkPending: false,
      lastOutputAt: 0,
      driven: false,
      seqBySource: new Map(),
      queue: opts.initialPrompt ? [opts.initialPrompt] : [],
      awaitingAck: 0,
    };
    this.sessions.set(id, s);
    pty.onData((data) => {
      s.scrollback.append(data);
      s.sinceInput = (s.sinceInput + data).slice(-2000);
      s.lastOutputAt = Date.now();
      this.bus.emit("session.output", { id, data });
      if (!s.driven && s.state !== "exited") {
        // A session that is already working stays working on more output; only a question can change that, and
        // the 250 ms tick finds it. Checking every chunk cost 3.3 s of CPU per 64 MB of small writes (measured).
        if (s.state === "working") s.checkPending = true;
        else this.checkPrompt(s);
      }
    });
    pty.onExit((code) => {
      s.exitCode = code;
      this.setState(s, "exited", "exit", code === 0 || code === null ? null : `exit code ${code}`);
      this.bus.emit("session.exited", { session: this.view(s) });
    });
    this.bus.emit("session.started", { session: this.view(s) });
    return { session: this.view(s), token };
  }

  /** Heuristic state from the visible tail of the output since the last keystroke: a question means blocked. */
  private checkPrompt(s: Session): void {
    s.checkPending = false;
    const tail = stripAnsi(s.sinceInput).slice(-400);
    this.setState(s, BLOCKED_PATTERNS.test(tail) ? "blocked" : "working", "heuristic", null);
  }

  /** Drops the oldest exited sessions beyond {@link KEEP_EXITED} (each holds up to 512 KiB of scrollback). */
  private pruneExited(): void {
    const exited = [...this.sessions.values()].filter((s) => s.state === "exited");
    for (const s of exited.slice(0, Math.max(0, exited.length - KEEP_EXITED))) this.sessions.delete(s.id);
  }

  /** Drops an agent's exited sessions and their scrollback. */
  forget(agentId: string): void {
    for (const s of [...this.sessions.values()]) if (s.agentId === agentId && s.state === "exited") this.sessions.delete(s.id);
  }

  private setState(s: Session, state: SessionState, source: SessionInfo["stateSource"], message: string | null): void {
    if (s.state === "exited") return;
    if (s.state === state && s.message === message && s.stateSource === source) return;
    s.state = state;
    s.stateSource = source;
    s.message = message;
    s.updatedAt = nowIso();
    this.bus.emit("session.state", { session: this.view(s) });
  }

  /** Heuristic idle detection and prompt delivery, run every 250 ms. */
  private tick(): void {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.state === "exited") continue;
      if (s.checkPending && !s.driven && s.state === "working") this.checkPrompt(s);
      const quiet =s.lastOutputAt > 0 && now - s.lastOutputAt >= this.quietMs;
      if (!s.driven && quiet && s.state !== "blocked" && s.state !== "idle") this.setState(s, "idle", "heuristic", null);
      if (s.awaitingAck > 0 && now - s.awaitingAck > ACK_TIMEOUT_MS) s.awaitingAck = 0;
      // Hook-driven sessions follow the engine's own state, one prompt at a time; silence means nothing there.
      const ready = s.driven
        ? s.state === "idle" && s.awaitingAck === 0
        : s.state === "idle" || (quiet && s.state !== "blocked") || (s.lastOutputAt === 0 && now - Date.parse(s.startedAt) > 15_000);
      if (ready && s.queue.length > 0) {
        const text = s.queue.shift()!;
        this.type(s, text);
      }
    }
  }

  private type(s: Session, text: string): void {
    // Text and Enter go in separate writes: several TUIs treat a CR inside a paste as a newline, not a submit.
    s.sinceInput = "";
    s.pty.write(text);
    setTimeout(() => {
      if (s.state !== "exited") s.pty.write("\r");
    }, 120);
    s.lastOutputAt = Date.now();
    if (s.driven) s.awaitingAck = Date.now();
    else this.setState(s, "working", "heuristic", null);
  }

  /**
   * Queues a prompt; it is typed in as soon as the session is ready (immediately if it is idle).
   * @param id Session id.
   * @param text Prompt text (not interpreted by any shell).
   */
  deliver(id: string, text: string): void {
    const s = this.must(id);
    if (s.state === "exited") throw new OdError(409, "session has exited");
    if (text.length === 0 || text.length > 100_000) throw new OdError(400, "prompt must be 1-100000 characters");
    s.queue.push(text);
    if (s.state === "idle" && s.awaitingAck === 0 && s.queue.length === 1) this.type(s, s.queue.shift()!);
  }

  /** Raw keystrokes from an attached terminal (xterm.js). */
  input(id: string, data: string): void {
    const s = this.must(id);
    if (s.state !== "exited" && data.length <= 64 * 1024) {
      s.sinceInput = "";
      s.pty.write(data);
    }
  }

  /** Resizes the PTY to the attached terminal's size. */
  resize(id: string, cols: number, rows: number): void {
    const s = this.must(id);
    if (s.state !== "exited" && Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols < 1000 && rows < 500) s.pty.resize(cols, rows);
  }

  /** Sends Escape, the interrupt key of Claude Code and Codex. */
  interrupt(id: string): void {
    this.input(id, "\u001b");
  }

  /** Kills the process. */
  stop(id: string): void {
    const s = this.must(id);
    if (s.state !== "exited") s.pty.kill();
  }

  /**
   * State report from `od report` (PRD E-5). Reports whose seq is not greater than the last accepted seq of the
   * same source are ignored, so late or out-of-order reports cannot overwrite newer state.
   * @returns true when the report was applied.
   */
  report(id: string, input: { state: SessionState; source: string; seq?: number; message?: string | null }): boolean {
    const s = this.must(id);
    if (!["idle", "working", "blocked"].includes(input.state)) throw new OdError(400, "state must be idle, working or blocked");
    const last = s.seqBySource.get(input.source) ?? -Infinity;
    const seq = input.seq ?? (Number.isFinite(last) ? last + 1 : 0);
    if (!Number.isFinite(seq) || seq <= last) return false;
    s.seqBySource.set(input.source, seq);
    s.driven = true;
    s.awaitingAck = 0;
    this.setState(s, input.state, "report", input.message ? input.message.slice(0, 300) : null);
    return true;
  }

  /**
   * Applies a Claude Code hook event to the session state (the event plane).
   * @param id Session id.
   * @param event Hook event name.
   * @param payload Hook JSON from stdin.
   */
  applyHook(id: string, event: string, payload: Record<string, unknown>): void {
    const s = this.must(id);
    s.driven = true;
    const tool = typeof payload.tool_name === "string" ? payload.tool_name.slice(0, 100) : null;
    switch (event) {
      case "SessionStart":
      case "Stop":
        s.tool = null;
        s.awaitingAck = 0;
        this.setState(s, "idle", "hook", null);
        break;
      case "UserPromptSubmit":
        s.awaitingAck = 0;
        this.setState(s, "working", "hook", null);
        break;
      case "PreToolUse":
        s.tool = tool;
        this.setState(s, "working", "hook", tool);
        this.bus.emit("session.tool", { id, agentId: s.agentId, tool });
        break;
      case "PostToolUse":
        this.setState(s, "working", "hook", tool);
        break;
      case "Notification": {
        const msg = typeof payload.message === "string" ? payload.message.slice(0, 300) : "";
        // Claude also notifies after 60 s of idle input; only permission requests are real blocks.
        this.setState(s, /permission|approve|needs your/i.test(msg) ? "blocked" : "idle", "hook", msg || null);
        break;
      }
      default:
        break;
    }
  }

  /**
   * Resolves when the agent's newest session reaches one of `states`, or with null after `timeoutMs`
   * (herdr's `agent wait`, PRD E-6).
   */
  wait(agentId: string, states: SessionState[], timeoutMs: number): Promise<SessionInfo | null> {
    const current = this.byAgent(agentId);
    if (current && states.includes(current.state)) return Promise.resolve(current);
    if (this.waiters >= MAX_WAITERS) throw new OdError(429, `at most ${MAX_WAITERS} waits at a time`);
    this.waiters += 1;
    return new Promise((resolvePromise) => {
      const finish = (value: SessionInfo | null) => {
        clearTimeout(timer);
        off();
        this.waiters -= 1;
        resolvePromise(value);
      };
      const off = this.bus.on((e) => {
        if (e.type !== "session.state") return;
        const info = e.session as SessionInfo;
        if (info.agentId === agentId && states.includes(info.state)) finish(info);
      });
      const timer = setTimeout(() => finish(null), timeoutMs);
    });
  }
}
