/**
 * Client for Auto-Harness, a local app that runs agent CLIs in its own terminals and answers their prompts.
 *
 * Entry points: {@link listAutoHarness} (which sessions it has) and {@link attachAutoHarness} (a live view of one of
 * them that behaves like a PTY, so the session manager and the terminal UI need no special case).
 *
 * Protocol (Auto-Harness backend.py): JSON text frames on ws://127.0.0.1:<port>/ws. The server announces its
 * sessions on connect; `select_session` streams one of them per socket; `input` and `resize` act on it. Orca
 * Difflin never sends `close_session`, `restart` or anything that changes rules: stopping an attached session only
 * closes our socket, and the CLI keeps running in Auto-Harness.
 */
import { WebSocket } from "ws";
import type { PtyProcess } from "./pty.js";
import { OdError, isRecord } from "./util.js";

/** A session reported by Auto-Harness. */
export interface AutoHarnessSession {
  port: number;
  id: string;
  engineId: string;
  cwd: string | null;
}

/** Auto-Harness profile names that differ from our engine ids. */
const ENGINE_IDS: Record<string, string> = { antigravity: "agy", kilocode: "kilo" };
const CONNECT_MS = 1500;
const ATTACH_MS = 4000;
/** Replays hold at most 24,000 characters; a frame far beyond that is not Auto-Harness. */
const MAX_FRAME = 4 * 1024 * 1024;

/** Ports to try: launch.bat uses 8560, backend.py alone 8765, and AUTOHARNESS_PORT overrides both. */
export function autoHarnessPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const own = Number(env.AUTOHARNESS_PORT);
  return [...new Set([...(Number.isInteger(own) && own > 0 && own < 65536 ? [own] : []), 8560, 8765])];
}

function connect(port: number): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}/ws`, { handshakeTimeout: CONNECT_MS, maxPayload: MAX_FRAME, perMessageDeflate: false });
}

function parse(data: unknown): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(String(data));
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Lists the live sessions of the Auto-Harness listening on `port`.
 * @returns An empty list when nothing there speaks the protocol.
 */
export function listAutoHarness(port: number): Promise<AutoHarnessSession[]> {
  return new Promise((resolve) => {
    const ws = connect(port);
    const finish = (list: AutoHarnessSession[]) => {
      clearTimeout(timer);
      ws.terminate();
      resolve(list);
    };
    const timer = setTimeout(() => finish([]), CONNECT_MS);
    ws.on("error", () => finish([]));
    ws.on("message", (data) => {
      const m = parse(data);
      if (m.type !== "sessions" || !Array.isArray(m.sessions)) return;
      finish(
        m.sessions.filter(isRecord).flatMap((s) =>
          typeof s.id === "string" && /^[0-9a-f]{4,32}$/.test(s.id) && typeof s.cli === "string" && s.alive !== false
            ? [{ port, id: s.id, engineId: ENGINE_IDS[s.cli] ?? s.cli, cwd: typeof s.cwd === "string" ? s.cwd : null }]
            : [],
        ),
      );
    });
  });
}

/**
 * Attaches to a session inside Auto-Harness.
 * @param port Port from {@link listAutoHarness}.
 * @param id Session id from {@link listAutoHarness}.
 * @returns A PTY-like handle whose `kill` detaches instead of ending the CLI.
 * @throws OdError(502) when the session does not answer in time.
 */
export function attachAutoHarness(port: number, id: string): Promise<PtyProcess> {
  return new Promise((resolve, reject) => {
    const ws = connect(port);
    const dataCbs: Array<(d: string) => void> = [];
    const exitCbs: Array<(code: number | null) => void> = [];
    /** Output that arrives before the session manager has subscribed. */
    let early = "";
    let attached = false;
    let ended = false;
    const emit = (d: string) => {
      if (dataCbs.length === 0) early += d;
      else for (const cb of dataCbs) cb(d);
    };
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      ws.close();
      if (!attached) reject(new OdError(502, "Auto-Harness did not answer for that session"));
      for (const cb of exitCbs) cb(null);
    };
    const timer = setTimeout(end, ATTACH_MS);
    const send = (msg: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...msg, session_id: id }));
    };
    const pty: PtyProcess = {
      // Not our process: 0 keeps it out of everything that acts on pids.
      pid: 0,
      write: (data) => send({ type: "input", data }),
      // The last viewer to resize wins, as between two Auto-Harness browser tabs; without it our view is garbled.
      resize: (cols, rows) => send({ type: "resize", cols, rows }),
      kill: end,
      onData: (cb) => {
        dataCbs.push(cb);
        if (early) cb(early);
        early = "";
      },
      onExit: (cb) => {
        exitCbs.push(cb);
        if (ended) cb(null);
      },
    };
    ws.on("open", () => send({ type: "select_session" }));
    ws.on("error", end);
    ws.on("close", end);
    ws.on("message", (raw) => {
      const m = parse(raw);
      if (m.session_id !== id) return;
      if (m.type === "output_replay" && typeof m.data === "string") {
        // The server may replay twice (it selects its first session by itself), so each replay starts from a
        // reset terminal.
        emit(`\u001bc${m.data}`);
        if (!attached) {
          attached = true;
          clearTimeout(timer);
          resolve(pty);
        }
      } else if (m.type === "output" && typeof m.data === "string") emit(m.data);
      else if (m.type === "exit" || (m.type === "status" && m.alive === false)) end();
    });
  });
}
