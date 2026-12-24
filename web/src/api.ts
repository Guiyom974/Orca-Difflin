/**
 * Browser client for the Orca Difflin daemon: typed REST calls (cookie auth, same origin) and a reconnecting
 * WebSocket for events and terminal streams. Types mirror the daemon's JSON shapes.
 */

export type Mode = "orca" | "difflin";
export type SessionState = "starting" | "idle" | "working" | "blocked" | "exited";

export interface SessionInfo {
  id: string;
  agentId: string;
  engineId: string;
  workspaceId: string;
  taskId: string | null;
  cwd: string;
  display: string;
  state: SessionState;
  message: string | null;
  tool: string | null;
  hooks: boolean;
  /** Shared view of a terminal another program owns. */
  attached: boolean;
  startedAt: string;
  updatedAt: string;
  exitCode: number | null;
}

export interface AgentView {
  id: string;
  name: string;
  role: string;
  engine: string;
  model?: string;
  brief?: string;
  /** `visitor`: a session brought in from outside; it takes prompts, but no mail and no tasks. */
  kind: "orchestrator" | "member" | "worker" | "visitor";
  session: SessionInfo | null;
  unread: number;
  taskId: string | null;
}

/** An agent CLI the daemon knows, and whether it is installed. */
export interface EngineStatus {
  id: string;
  name: string;
  installed: boolean;
}

/** A session running or recently used outside Orca Difflin. `action` is null when it cannot be brought in. */
export interface ExternalSession {
  id: string;
  engineId: string;
  engineName: string;
  host: string | null;
  title: string | null;
  cwd: string | null;
  state: "working" | "blocked" | "idle" | "open" | "ended";
  lastActivity: string | null;
  count: number;
  action: "attach" | "copy" | "takeover" | "resume" | null;
  reason: string | null;
}

export interface ExternalScan {
  scannedAt: string;
  sessions: ExternalSession[];
  notes: string[];
}

export interface CriterionResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
}

export interface Task {
  id: string;
  title: string;
  body: string;
  status: "todo" | "doing" | "verifying" | "blocked" | "done" | "failed";
  assignee: string | null;
  deps: string[];
  doneCriteria: string[];
  proposedCriteria: string[];
  verifyRounds: number;
  workspaceId: string | null;
  notes: Array<{ at: string; by: string; text: string }>;
  lastVerification: { at: string; ok: boolean; results: CriterionResult[] } | null;
  updatedAt: string;
}

export interface Gate {
  id: string;
  kind: "question" | "approval" | "loop" | "verification" | "message";
  title: string;
  body: string;
  from: string;
  options: string[];
  status: "open" | "answered";
  createdAt: string;
}

export interface Workspace {
  id: string;
  kind: "worktree" | "folder";
  path: string;
  branch: string | null;
  owner: string | null;
  taskId: string | null;
}

/** One ship action and, when it is not possible now, why. */
export interface ShipAction {
  ok: boolean;
  reason: string | null;
}

/** What can be done with a workspace's work (GET /api/workspaces/:id/ship). */
export interface ShipStatus {
  workspaceId: string;
  kind: "worktree" | "folder";
  branch: string | null;
  target: string | null;
  ahead: number;
  uncommitted: number;
  commit: ShipAction;
  merge: ShipAction;
  pr: ShipAction;
}

/** A GitHub issue, to start a task from (GET /api/github/issues/:n). */
export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

export interface DiffLine {
  type: "add" | "del" | "ctx";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffFile {
  path: string;
  status: string;
  binary: boolean;
  hunks: Array<{ header: string; lines: DiffLine[] }>;
}

export interface Message {
  id: string;
  from: string;
  to: string;
  act: string;
  subject: string;
  body: string;
  createdAt: string;
  read: boolean;
}

export interface Status {
  project: string;
  mode: Mode;
  permissions: string;
  isolation: string;
  openGates: number;
}

export interface OdEvent {
  type: string;
  ts: string;
  [key: string]: unknown;
}

/** Error carrying the daemon's caller-safe message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Calls the daemon API with the session cookie.
 * @param method HTTP method.
 * @param path Path starting with /api/.
 * @param body Optional JSON body.
 */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data: unknown = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

/** Messages the server pushes over the WebSocket. */
export type ServerMessage =
  | { type: "hello"; status: Status }
  | { type: "event"; event: OdEvent }
  | { type: "output"; sessionId: string; data: string }
  | { type: "scrollback"; sessionId: string; data: string }
  | { type: "error"; error: string };

/** Reconnecting WebSocket. Re-sends attachments after a reconnect so terminals resume. */
export class Live {
  private ws: WebSocket | null = null;
  private attached: string | null = null;
  private retry = 500;

  /**
   * @param onMessage Handler for every server message.
   * @param onConnection Called with true/false when the socket opens/closes.
   */
  constructor(
    private readonly onMessage: (m: ServerMessage) => void,
    private readonly onConnection: (up: boolean) => void,
  ) {
    this.connect();
  }

  private connect(): void {
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 500;
      this.onConnection(true);
      if (this.attached) this.send({ type: "attach", sessionId: this.attached });
    };
    ws.onmessage = (e) => {
      try {
        this.onMessage(JSON.parse(String(e.data)) as ServerMessage);
      } catch (err) {
        console.error("bad message from daemon", err);
      }
    };
    ws.onclose = () => {
      this.onConnection(false);
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 8000);
    };
  }

  /** Sends a JSON message if the socket is open. */
  send(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Streams one session's terminal (detaching the previous one). */
  attach(sessionId: string | null): void {
    if (this.attached && this.attached !== sessionId) this.send({ type: "detach", sessionId: this.attached });
    this.attached = sessionId;
    if (sessionId) this.send({ type: "attach", sessionId });
  }
}
