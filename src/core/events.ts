/**
 * In-process event bus plus the append-only, redacted event log `hive/log.jsonl` (PRD F-HIVE-6).
 *
 * Every state change in the daemon is published here; the WebSocket layer fans events out to UI clients.
 * High-volume events (terminal output) are published but never written to the log.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redactDeep } from "./redact.js";
import { nowIso } from "./util.js";

/** A daemon event. `type` is dotted (`session.state`, `task.updated`, ...); other fields are event data. */
export interface OdEvent {
  type: string;
  ts: string;
  [key: string]: unknown;
}

/** Event types that are too frequent or too large for the persistent log. */
const UNLOGGED = new Set(["session.output"]);

export type Listener = (event: OdEvent) => void;

/** Synchronous fan-out bus. Listener errors are caught so one bad subscriber cannot break the publisher. */
export class EventBus {
  private readonly listeners = new Set<Listener>();

  /**
   * @param logFile Path of the JSONL log, or null to disable persistence (tests).
   * @param onListenerError Reports a listener failure (logged by the daemon).
   */
  constructor(
    private readonly logFile: string | null,
    private readonly onListenerError: (err: unknown) => void = () => {},
  ) {
    if (logFile) mkdirSync(dirname(logFile), { recursive: true });
  }

  /**
   * Subscribes to all events.
   * @returns An unsubscribe function.
   */
  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Publishes an event: stamps it, appends it (redacted) to the log, and notifies listeners.
   * @param type Dotted event type.
   * @param data Event payload.
   */
  emit(type: string, data: Record<string, unknown> = {}): OdEvent {
    const event: OdEvent = { ...data, type, ts: nowIso() };
    if (this.logFile && !UNLOGGED.has(type)) {
      appendFileSync(this.logFile, JSON.stringify(redactDeep(event)) + "\n", { encoding: "utf-8" });
    }
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        this.onListenerError(err);
      }
    }
    return event;
  }
}
