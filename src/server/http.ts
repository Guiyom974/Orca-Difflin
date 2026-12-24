/**
 * HTTP API, static UI and WebSocket for the Orca Difflin daemon (PRD section 10, E-10, E-11).
 *
 * Security controls, in request order:
 *   1. Host header allow-list (loopback name + our port) against DNS rebinding.
 *   2. Security headers on every response (CSP, nosniff, frame-ancestors, referrer, COOP).
 *   3. Auth: human = cookie `od_ui` or Bearer human token; agent = Bearer per-session token.
 *      Cookie-authenticated mutations and every WebSocket upgrade must carry our exact Origin (CSRF).
 *   4. Request body cap (1 MiB, 413) enforced while reading, before parsing.
 *   5. Route-level scope: human-only routes refuse agent tokens with 403.
 *   6. JSON errors with caller-safe messages; internal causes go to the daemon log only.
 * Static files come from an explicit allow-list; the project directory is never served.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { Daemon, Actor } from "../core/daemon.js";
import { MODES, type Mode, type PermissionMode } from "../core/config.js";
import type { SessionState } from "../core/sessions.js";
import { OdError, isRecord } from "../core/util.js";
import { OutputPump } from "./output-pump.js";

export const BODY_LIMIT = 1024 * 1024;
/** Oversized bodies up to this size are drained so the client sees the 413; beyond it the connection is closed. */
const DRAIN_LIMIT = 16 * 1024 * 1024;

/** Project root of the package (two levels above dist/src/server). */
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** URL path -> absolute file. Built once at startup from known locations only. */
function staticAllowList(): Map<string, string> {
  const map = new Map<string, string>();
  const web = join(PKG_ROOT, "web");
  map.set("/", join(web, "index.html"));
  map.set("/app.css", join(web, "app.css"));
  map.set("/favicon.svg", join(web, "favicon.svg"));
  const dist = join(web, "dist");
  if (existsSync(dist)) for (const f of readdirSync(dist)) if (f.endsWith(".js")) map.set(`/js/${f}`, join(dist, f));
  const nm = join(PKG_ROOT, "node_modules", "@xterm");
  map.set("/vendor/xterm.mjs", join(nm, "xterm", "lib", "xterm.mjs"));
  map.set("/vendor/xterm.css", join(nm, "xterm", "css", "xterm.css"));
  map.set("/vendor/addon-fit.mjs", join(nm, "addon-fit", "lib", "addon-fit.mjs"));
  return map;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/** A matched route handler. */
type Handler = (ctx: Ctx) => Promise<unknown> | unknown;
interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  actor: Actor;
  params: string[];
  query: URLSearchParams;
  body: Record<string, unknown>;
  sessionId: string | null;
}
interface Route {
  method: string;
  pattern: RegExp;
  scope: "human" | "any";
  handler: Handler;
}

function str(body: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = body[key];
  if (v === undefined && !required) return undefined;
  if (typeof v !== "string") throw new OdError(400, `${key} must be a string`);
  return v;
}

function agentOnly(ctx: Ctx): { id: string } {
  if (ctx.actor.kind !== "agent") throw new OdError(400, "this endpoint is for agent sessions");
  return ctx.actor;
}

/** Builds the route table. Patterns capture ids as groups; ids are validated by the daemon. */
function routes(d: Daemon): Route[] {
  const r = (method: string, path: string, scope: Route["scope"], handler: Handler): Route => ({
    method,
    pattern: new RegExp(`^${path.replace(/:[a-z]+/g, "([a-z0-9-]{1,64})")}$`),
    scope,
    handler,
  });
  /** Brought-in sessions exist for the human (and themselves) only. */
  const visible = (ctx: Ctx, agentId: string) => ctx.actor.kind === "human" || ctx.actor.id === agentId || !d.isVisitor(agentId);
  const actorAgentId = (ctx: Ctx) => (ctx.actor.kind === "agent" ? ctx.actor.id : null);
  return [
    r("GET", "/api/whoami", "any", (c) => ({ actor: c.actor, sessionId: c.sessionId, mode: d.config().mode })),
    r("GET", "/api/status", "any", (c) => {
      const s = d.status();
      return { ...s, agents: (s.agents as Array<{ id: string }>).filter((a) => visible(c, a.id)) };
    }),
    r("GET", "/api/config", "human", () => ({ config: d.config(), effective: d.effective() })),
    r("PUT", "/api/mode", "human", (c) => {
      const mode = str(c.body, "mode") as Mode;
      if (!MODES.includes(mode)) throw new OdError(400, "mode must be orca or difflin");
      return { config: d.switchMode(mode) };
    }),
    r("POST", "/api/config/reload", "human", () => ({ config: d.reloadConfig() })),
    r("GET", "/api/engines", "any", () => d.engines()),
    r("GET", "/api/agents", "any", (c) => d.agents().filter((a) => visible(c, a.id))),
    r("POST", "/api/agents/:id/start", "any", (c) =>
      d.startAgent(
        c.params[0]!,
        { engine: str(c.body, "engine", false), model: str(c.body, "model", false), permissions: str(c.body, "permissions", false) as PermissionMode | undefined, prompt: str(c.body, "prompt", false) },
        c.actor,
      ),
    ),
    r("DELETE", "/api/agents/:id", "human", (c) => {
      d.removeVisitor(c.params[0]!);
      return { ok: true };
    }),
    // Human only: titles and folders of unrelated projects are none of an agent's business.
    r("GET", "/api/external", "human", () => d.externalSessions()),
    r("POST", "/api/external/:id/adopt", "human", (c) =>
      d.adopt(c.params[0]!, { permissions: str(c.body, "permissions", false) as PermissionMode | undefined, model: str(c.body, "model", false) }),
    ),
    r("GET", "/api/sessions", "any", (c) => d.sessions.list().filter((s) => visible(c, s.agentId))),
    r("GET", "/api/sessions/:id", "any", (c) => {
      const s = d.sessions.get(c.params[0]!);
      if (!visible(c, s.agentId)) throw new OdError(404, "session not found");
      return s;
    }),
    r("POST", "/api/sessions/:id/prompt", "human", (c) => {
      d.sessions.deliver(c.params[0]!, str(c.body, "text")!);
      return { ok: true };
    }),
    r("POST", "/api/sessions/:id/interrupt", "human", (c) => {
      d.sessions.interrupt(c.params[0]!);
      return { ok: true };
    }),
    r("POST", "/api/sessions/:id/stop", "any", (c) => {
      d.ownSession(c.actor, c.params[0]!);
      d.sessions.stop(c.params[0]!);
      return { ok: true };
    }),
    r("POST", "/api/report", "any", (c) => {
      agentOnly(c);
      const state = str(c.body, "state") as SessionState;
      const seq = c.body.seq === undefined ? undefined : Number(c.body.seq);
      if (seq !== undefined && !Number.isFinite(seq)) throw new OdError(400, "seq must be a number");
      const source = str(c.body, "source", false) ?? "od-report";
      if (!/^[a-z0-9][a-z0-9:_-]{0,63}$/i.test(source)) throw new OdError(400, "invalid source");
      return { applied: d.sessions.report(c.sessionId!, { state, seq, source, message: str(c.body, "message", false) ?? null }) };
    }),
    r("POST", "/api/hook/:event", "any", (c) => {
      agentOnly(c);
      const event = c.params[0]!;
      return d.hook(c.sessionId!, event.replace(/(^|-)([a-z])/g, (_m, _d, ch: string) => ch.toUpperCase()), c.body);
    }),
    r("GET", "/api/wait/:id", "any", async (c) => {
      const states = (c.query.get("until") ?? "idle").split(",") as SessionState[];
      for (const s of states) if (!["idle", "working", "blocked", "exited"].includes(s)) throw new OdError(400, "until must list idle, working, blocked or exited");
      if (!visible(c, c.params[0]!)) throw new OdError(404, "agent not found");
      const res = await d.wait(c.params[0]!, states, Number(c.query.get("timeout") ?? "600"));
      return { reached: res !== null, session: res };
    }),
    r("GET", "/api/tasks", "any", (c) => (c.query.get("ready") ? d.tasks.ready() : d.tasks.list())),
    r("POST", "/api/tasks", "any", (c) =>
      d.tasks.create(
        { title: str(c.body, "title")!, body: str(c.body, "body", false), assignee: (c.body.assignee as string | null | undefined) ?? null, deps: (c.body.deps as string[] | undefined) ?? [], criteria: c.body.criteria as string[] | undefined },
        c.actor,
      ),
    ),
    r("GET", "/api/tasks/:id", "any", (c) => d.tasks.get(c.params[0]!)),
    r("PATCH", "/api/tasks/:id", "any", (c) => d.tasks.update(c.params[0]!, c.body as never, c.actor)),
    r("POST", "/api/tasks/:id/done", "any", (c) => d.tasks.requestDone(c.params[0]!, c.actor, str(c.body, "note", false)).task),
    r("POST", "/api/tasks/:id/dispatch", "any", (c) => d.dispatch(c.params[0]!, c.actor, { engine: str(c.body, "engine", false) })),
    r("POST", "/api/tasks/:id/approve-criteria", "human", (c) => d.tasks.approveCriteria(c.params[0]!)),
    r("GET", "/api/messages/:id", "any", (c) => {
      const me = actorAgentId(c);
      if (me && me !== c.params[0]) throw new OdError(403, "agents can only read their own mail");
      return d.hive.history(c.params[0]!, Math.min(Number(c.query.get("limit") ?? "50") || 50, 200));
    }),
    r("POST", "/api/messages", "any", (c) =>
      d.send(c.actor, { to: str(c.body, "to")!, act: str(c.body, "act") as never, subject: str(c.body, "subject")!, body: str(c.body, "body", false), inReplyTo: str(c.body, "inReplyTo", false) ?? null }),
    ),
    r("GET", "/api/inbox", "any", (c) => d.hive.inbox(agentOnly(c).id, true)),
    r("POST", "/api/ask", "any", (c) => d.ask(c.actor, str(c.body, "question")!)),
    r("GET", "/api/gates", "human", (c) => d.gates.list((c.query.get("status") as "open" | "answered" | null) ?? undefined)),
    r("POST", "/api/gates/:id/answer", "human", (c) => d.gates.answer(c.params[0]!, str(c.body, "answer")!)),
    r("GET", "/api/workspaces", "any", () => d.workspaces.list()),
    r("GET", "/api/workspaces/:id/diff", "any", (c) => d.workspaces.diff(c.params[0]!)),
    r("DELETE", "/api/workspaces/:id", "human", async (c) => {
      await d.workspaces.remove(c.params[0]!, c.query.get("force") === "1");
      return { ok: true };
    }),
    r("POST", "/api/workspaces/:id/notes", "human", (c) => d.sendReviewNotes(c.params[0]!, c.body.notes as never)),
    // Shipping changes the project branch or publishes code: the human decides, never an agent.
    r("GET", "/api/workspaces/:id/ship", "human", (c) => d.shipStatus(c.params[0]!)),
    r("POST", "/api/workspaces/:id/commit", "human", (c) => d.commitWorkspace(c.params[0]!, str(c.body, "message")!)),
    r("POST", "/api/workspaces/:id/merge", "human", (c) => d.mergeWorkspace(c.params[0]!)),
    r("POST", "/api/workspaces/:id/pr", "human", (c) => d.openPullRequest(c.params[0]!, { title: str(c.body, "title", false), body: str(c.body, "body", false) })),
    r("GET", "/api/github/issues/:id", "human", (c) => d.issue(c.params[0]!)),
    r("GET", "/api/memory/:id", "any", (c) => {
      const me = actorAgentId(c);
      if (me && me !== c.params[0]) throw new OdError(403, "agents can only read their own memory file through the API");
      return { agentId: c.params[0], memory: d.hive.readMemory(c.params[0]!) };
    }),
    r("POST", "/api/memory", "any", (c) => {
      d.hive.appendMemory(agentOnly(c).id, str(c.body, "text")!);
      return { ok: true };
    }),
    r("GET", "/api/events", "human", (c) => d.recentEvents(Math.min(Number(c.query.get("limit") ?? "100") || 100, 500))),
  ];
}

/**
 * Requests whose oversized body is too big to drain: the 413 response closes their connection instead.
 * Smaller excess is read and discarded, because closing while the client still uploads makes most clients report
 * a network error instead of the 413.
 */
const closeAfterReply = new WeakSet<IncomingMessage>();

/** Reads the body with a hard cap; rejects with 413 as soon as the cap is crossed (declared or streamed). */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const declared = Number(req.headers["content-length"] ?? "0");
    if (declared > BODY_LIMIT) {
      reject(new OdError(413, "request body too large"));
      if (declared > DRAIN_LIMIT) closeAfterReply.add(req);
      else req.resume();
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (tooLarge) {
        // Chunked uploads have no declared length: discard up to the drain limit, then give up on the socket.
        if (size > DRAIN_LIMIT) req.destroy();
        return;
      }
      if (size > BODY_LIMIT) {
        tooLarge = true;
        chunks.length = 0;
        reject(new OdError(413, "request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

/** The running server plus helpers tests use. */
export interface OdServer {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Starts the HTTP + WebSocket server on 127.0.0.1.
 * @param d Daemon to expose.
 * @param port TCP port (0 = any free port).
 */
export function startServer(d: Daemon, port: number): Promise<OdServer> {
  const table = routes(d);
  const files = staticAllowList();
  let origin = "";
  let allowedHosts = new Set<string>();

  const headers = (res: ServerResponse) => {
    const wsOrigin = origin.replace(/^http/, "ws");
    res.setHeader(
      "Content-Security-Policy",
      // style-src 'unsafe-inline' is required by xterm.js, which injects its theme as a <style> element.
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${wsOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
  };
  const json = (res: ServerResponse, status: number, data: unknown) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(data));
  };

  /** Returns the actor for a request, or null when unauthenticated. */
  const authenticate = (req: IncomingMessage): { actor: Actor; sessionId: string | null; viaCookie: boolean } | null => {
    const auth = req.headers.authorization ?? "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
    if (bearer) {
      if (safeEqual(bearer, d.humanToken)) return { actor: { kind: "human" }, sessionId: null, viaCookie: false };
      const s = d.sessions.byToken(bearer);
      if (s) return { actor: { kind: "agent", id: s.agentId }, sessionId: s.id, viaCookie: false };
      return null;
    }
    const c = cookie(req, "od_ui");
    if (c && safeEqual(c, d.humanToken)) return { actor: { kind: "human" }, sessionId: null, viaCookie: true };
    return null;
  };

  const server = createServer(async (req, res) => {
    headers(res);
    try {
      if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) throw new OdError(403, "host not allowed");
      const url = new URL(req.url ?? "/", origin);
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/auth") {
        const t = url.searchParams.get("t") ?? "";
        if (!safeEqual(t, d.humanToken)) throw new OdError(401, "invalid sign-in link");
        res.setHeader("Set-Cookie", `od_ui=${encodeURIComponent(d.humanToken)}; HttpOnly; SameSite=Strict; Path=/`);
        res.statusCode = 302;
        res.setHeader("Location", "/");
        res.end();
        return;
      }

      if (!url.pathname.startsWith("/api/")) {
        if (method !== "GET") throw new OdError(405, "method not allowed");
        const file = files.get(url.pathname);
        if (!file || !existsSync(file)) throw new OdError(404, "not found");
        if (url.pathname === "/" && !authenticate(req)) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("Open the sign-in link printed by `od serve` (or run `od open`).");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", MIME[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream");
        res.end(readFileSync(file));
        return;
      }

      const auth = authenticate(req);
      if (!auth) throw new OdError(401, "missing or invalid token");
      const reqOrigin = req.headers.origin;
      if (method !== "GET" && (auth.viaCookie || reqOrigin !== undefined) && reqOrigin !== origin) throw new OdError(403, "origin not allowed");

      const route = table.find((rt) => rt.method === method && rt.pattern.test(url.pathname));
      if (!route) throw new OdError(404, "no such endpoint");
      if (route.scope === "human" && auth.actor.kind !== "human") throw new OdError(403, "this action is reserved for the human");
      let body: Record<string, unknown> = {};
      if (method !== "GET" && method !== "DELETE") {
        const raw = await readBody(req);
        if (raw.trim().length > 0) {
          if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new OdError(415, "content-type must be application/json");
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            throw new OdError(400, "body is not valid JSON");
          }
          if (!isRecord(parsed)) throw new OdError(400, "body must be a JSON object");
          body = parsed;
        }
      }
      const params = (route.pattern.exec(url.pathname) ?? []).slice(1);
      const result = await route.handler({ req, res, actor: auth.actor, params, query: url.searchParams, body, sessionId: auth.sessionId });
      json(res, 200, result ?? { ok: true });
    } catch (err) {
      const status = err instanceof OdError ? err.status : 500;
      if (status >= 500) console.error("[od] request failed", req.method, req.url, err instanceof OdError ? err.cause ?? err.message : err);
      if (closeAfterReply.has(req) && !res.headersSent) res.setHeader("Connection", "close");
      if (!res.headersSent) json(res, status, { error: err instanceof OdError && status < 500 ? err.message : "internal error" });
      else res.end();
    }
  });

  // ------------------------------------------------------------ WebSocket (human UI only)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const ok = allowedHosts.has((req.headers.host ?? "").toLowerCase()) && req.headers.origin === origin && authenticate(req)?.actor.kind === "human" && (req.url ?? "").startsWith("/ws");
    if (!ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachClient(d, ws));
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      origin = `http://127.0.0.1:${actualPort}`;
      allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
      resolvePromise({
        server,
        port: actualPort,
        url: origin,
        close: () =>
          new Promise<void>((done) => {
            for (const c of wss.clients) c.terminate();
            wss.close();
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * Streams events to one UI client; terminal output only for sessions the client attached, batched per frame and
 * throttled when the client falls behind (see {@link OutputPump}).
 */
function attachClient(d: Daemon, ws: WebSocket): void {
  const attached = new Set<string>();
  const send = (msg: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const pump = new OutputPump({
    send,
    buffered: () => ws.bufferedAmount,
    snapshot: (id) => {
      try {
        return d.sessions.scrollback(id);
      } catch {
        // The session was pruned while the client lagged: nothing left to show.
        return null;
      }
    },
  });
  const off = d.bus.on((e) => {
    if (e.type === "session.output") {
      const id = e.id as string;
      if (attached.has(id)) pump.push(id, e.data as string);
      return;
    }
    send({ type: "event", event: e });
  });
  ws.on("message", (raw) => {
    try {
      const msg: unknown = JSON.parse(String(raw));
      if (!isRecord(msg) || typeof msg.sessionId !== "string") return;
      const id = msg.sessionId;
      if (msg.type === "attach") {
        attached.add(id);
        // The snapshot already holds anything queued for this session.
        pump.drop(id);
        send({ type: "scrollback", sessionId: id, data: d.sessions.scrollback(id) });
      } else if (msg.type === "detach") {
        attached.delete(id);
        pump.drop(id);
      }
      else if (msg.type === "input" && typeof msg.data === "string") d.sessions.input(id, msg.data);
      else if (msg.type === "resize") d.sessions.resize(id, Number(msg.cols), Number(msg.rows));
    } catch (err) {
      send({ type: "error", error: err instanceof OdError && err.status < 500 ? err.message : "bad message" });
    }
  });
  ws.on("close", () => {
    off();
    pump.close();
  });
  send({ type: "hello", status: d.status() });
}
