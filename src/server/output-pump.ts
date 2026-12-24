/**
 * Terminal output for one UI client: batched per animation frame, with backpressure.
 *
 * Output of the sessions a client has attached is merged per session and sent at most once per frame. When the
 * client reads more slowly than the agents write (a background tab, a slow link), the WebSocket send buffer grows;
 * past `maxBuffered` bytes the pump stops queueing output for that client and, once the buffer has drained, sends one
 * scrollback snapshot per affected session instead of the frames it skipped. Memory per client stays bounded and
 * the terminal still ends up showing the right text.
 *
 * Entry point: {@link OutputPump}.
 */

/** Messages the pump sends; the caller serialises them. */
export type PumpMessage = { type: "output"; sessionId: string; data: string } | { type: "scrollback"; sessionId: string; data: string };

/** What the pump needs from the connection and the daemon. */
export interface PumpDeps {
  send(msg: PumpMessage): void;
  /** Bytes queued on the connection and not yet written to the socket. */
  buffered(): number;
  /** Current scrollback of a session, or null when it no longer exists. */
  snapshot(sessionId: string): string | null;
  /** Send-buffer size past which output is skipped (default 4 MiB). */
  maxBuffered?: number;
  /** Batching delay (default 16 ms, one frame). */
  frameMs?: number;
  /** How often a lagging client is checked for a drained buffer (default 200 ms). */
  retryMs?: number;
}

/** Batches and throttles terminal output for one client. */
export class OutputPump {
  private readonly pending = new Map<string, string>();
  /** Sessions whose output was skipped: they get a snapshot instead once the client catches up. */
  private readonly lagging = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private readonly maxBuffered: number;
  private readonly frameMs: number;
  private readonly retryMs: number;

  constructor(private readonly deps: PumpDeps) {
    this.maxBuffered = deps.maxBuffered ?? 4 * 1024 * 1024;
    this.frameMs = deps.frameMs ?? 16;
    this.retryMs = deps.retryMs ?? 200;
  }

  /** Output of an attached session. */
  push(sessionId: string, data: string): void {
    // The snapshot sent on recovery already contains this output.
    if (this.lagging.has(sessionId)) return;
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? "") + data);
    this.schedule(this.frameMs);
  }

  /** Forgets a session the client detached. */
  drop(sessionId: string): void {
    this.pending.delete(sessionId);
    this.lagging.delete(sessionId);
  }

  /** Stops the timer (connection closed). */
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    this.lagging.clear();
  }

  private schedule(ms: number): void {
    if (!this.timer) this.timer = setTimeout(() => this.flush(), ms);
  }

  private flush(): void {
    this.timer = null;
    if (this.deps.buffered() > this.maxBuffered) {
      for (const id of this.pending.keys()) this.lagging.add(id);
      this.pending.clear();
      this.schedule(this.retryMs);
      return;
    }
    for (const id of this.lagging) {
      const data = this.deps.snapshot(id);
      if (data !== null) this.deps.send({ type: "scrollback", sessionId: id, data });
    }
    this.lagging.clear();
    for (const [id, data] of this.pending) this.deps.send({ type: "output", sessionId: id, data });
    this.pending.clear();
  }
}
