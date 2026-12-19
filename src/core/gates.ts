/**
 * Gates: decisions only the human makes (PRD F-GATE-1; Orca decision gates, Munder Difflin "Ask me").
 *
 * Stored in `.orca-difflin/gates.json`, written only by the daemon. Answering is authorised at the HTTP layer
 * (human token only, PRD E-10); this module only records state and publishes events. The daemon subscribes
 * to `gate.answered` to deliver the answer back to whoever asked.
 */
import type { EventBus } from "./events.js";
import { redact } from "./redact.js";
import { OdError, newId, nowIso, readJsonStore, writeJsonAtomic } from "./util.js";

export const GATE_KINDS = ["question", "approval", "loop", "verification", "message"] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** A pending or answered human decision. */
export interface Gate {
  id: string;
  kind: GateKind;
  title: string;
  body: string;
  from: string;
  options: string[];
  status: "open" | "answered";
  answer?: string;
  createdAt: string;
  answeredAt?: string;
  ref: { taskId?: string; messageId?: string; sessionId?: string; agentId?: string };
}

/** Input for {@link GateStore.create}. */
export interface NewGate {
  kind: GateKind;
  title: string;
  body?: string;
  from: string;
  options?: string[];
  ref?: Gate["ref"];
}

/** Persistent list of gates with open/answer operations. */
export class GateStore {
  private gates: Gate[];

  /**
   * @param file Path of gates.json.
   * @param bus Event bus for `gate.created` / `gate.answered`.
   */
  constructor(
    private readonly file: string,
    private readonly bus: EventBus,
  ) {
    this.gates = readJsonStore<Gate[]>(file, [], (moved) => bus.emit("store.corrupt", { file, movedTo: moved }));
  }

  private save(): void {
    writeJsonAtomic(this.file, this.gates);
  }

  /** Opens a gate. Title and body are redacted because they often quote agent output. */
  create(input: NewGate): Gate {
    const gate: Gate = {
      id: newId("g"),
      kind: input.kind,
      title: redact(input.title).slice(0, 200),
      body: redact(input.body ?? "").slice(0, 20_000),
      from: input.from,
      options: input.options && input.options.length > 0 ? input.options.slice(0, 6) : ["approve", "deny"],
      status: "open",
      createdAt: nowIso(),
      ref: input.ref ?? {},
    };
    this.gates.push(gate);
    this.save();
    this.bus.emit("gate.created", { gate });
    return gate;
  }

  /** Lists gates, newest first, optionally filtered by status. */
  list(status?: Gate["status"]): Gate[] {
    return this.gates.filter((g) => !status || g.status === status).slice().reverse();
  }

  /** @throws OdError(404) when the gate does not exist. */
  get(id: string): Gate {
    const g = this.gates.find((x) => x.id === id);
    if (!g) throw new OdError(404, "gate not found");
    return g;
  }

  /**
   * Records the human's answer.
   * @param id Gate id.
   * @param answer One of the gate's options, or free text for questions.
   * @throws OdError(409) if the gate is already answered, OdError(400) for an answer outside the options.
   */
  answer(id: string, answer: string): Gate {
    const g = this.get(id);
    if (g.status !== "open") throw new OdError(409, "gate already answered");
    const text = answer.trim();
    if (text.length === 0 || text.length > 5000) throw new OdError(400, "answer must be 1-5000 characters");
    if (g.kind !== "question" && !g.options.includes(text)) throw new OdError(400, `answer must be one of: ${g.options.join(", ")}`);
    g.status = "answered";
    g.answer = text;
    g.answeredAt = nowIso();
    this.save();
    this.bus.emit("gate.answered", { gate: g });
    return g;
  }

  /**
   * Closes an open gate whose question no longer applies (for example a verification gate after the human
   * re-dispatched the task). It is recorded as answered with a "withdrawn" note but does not emit
   * `gate.answered`, so nothing acts on it.
   * @param id Gate id.
   * @param reason Short explanation kept in the answer.
   */
  withdraw(id: string, reason: string): Gate {
    const g = this.get(id);
    if (g.status !== "open") return g;
    g.status = "answered";
    g.answer = `withdrawn: ${reason}`;
    g.answeredAt = nowIso();
    this.save();
    this.bus.emit("gate.withdrawn", { gate: g });
    return g;
  }

  /** Number of open gates (the "Needs you" counter). */
  openCount(): number {
    return this.gates.filter((g) => g.status === "open").length;
  }
}
