/**
 * Loop detector (PRD E-3, after Caprock's internal/loop and Munder Difflin's circuit breaker).
 *
 * Rule: at least `repeats` pre-tool events with the same tool and normalised input inside a sliding window of
 * `windowMin` minutes raise exactly one alert per episode. An episode ends when that call pattern has been
 * quiet for a full window, after which a new burst alerts again.
 */

/** Emitted once per loop episode. */
export interface LoopAlert {
  agentId: string;
  tool: string;
  sample: string;
  count: number;
  windowMin: number;
}

interface Track {
  times: number[];
  alerted: boolean;
}

/**
 * Normalises a tool input so trivially different repeats compare equal: stable key order, lowercase,
 * collapsed whitespace and digit runs replaced by "#" (so `sleep 1` and `sleep 2` are the same call).
 * @param input Tool input from a hook payload (any JSON value).
 */
export function normalizeInput(input: unknown): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  const text = typeof input === "string" ? input : JSON.stringify(stable(input) ?? null);
  return text.toLowerCase().replace(/\s+/g, " ").replace(/\d+/g, "#").trim().slice(0, 2000);
}

/** Signature count above which stale entries are swept. */
const MAX_TRACKS = 2000;

/** Tracks repeated calls per agent and tool signature. */
export class LoopDetector {
  private readonly tracks = new Map<string, Track>();

  /**
   * @param repeats Number of identical calls that makes a loop.
   * @param windowMin Sliding window in minutes.
   */
  constructor(
    private readonly repeats: number,
    private readonly windowMin: number,
  ) {}

  /**
   * Records one pre-tool event.
   * @param agentId Agent that made the call.
   * @param tool Tool name.
   * @param input Tool input.
   * @param at Timestamp in ms (defaults to now; tests pass explicit times).
   * @returns An alert when this call starts a new loop episode, otherwise null.
   */
  observe(agentId: string, tool: string, input: unknown, at: number = Date.now()): LoopAlert | null {
    const sig = normalizeInput(input);
    const key = `${agentId}\u0000${tool}\u0000${sig}`;
    const windowMs = this.windowMin * 60_000;
    const track = this.tracks.get(key) ?? { times: [], alerted: false };
    track.times = track.times.filter((t) => at - t <= windowMs);
    if (track.times.length === 0) track.alerted = false;
    track.times.push(at);
    this.tracks.set(key, track);
    if (this.tracks.size > MAX_TRACKS) this.sweep(at, windowMs);
    if (track.times.length >= this.repeats && !track.alerted) {
      track.alerted = true;
      return { agentId, tool, sample: sig.slice(0, 200), count: track.times.length, windowMin: this.windowMin };
    }
    return null;
  }

  /** Drops signatures with no call inside the window, so a long-running daemon does not grow without bound. */
  private sweep(at: number, windowMs: number): void {
    for (const [key, track] of this.tracks) if (track.times.every((t) => at - t > windowMs)) this.tracks.delete(key);
  }

  /** Forgets everything about an agent (after it is stopped or the human lets it continue). */
  reset(agentId: string): void {
    for (const key of this.tracks.keys()) if (key.startsWith(`${agentId}\u0000`)) this.tracks.delete(key);
  }
}
