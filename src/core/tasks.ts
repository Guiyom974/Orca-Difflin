/**
 * Task DAG with human-owned done criteria and harness-run verification (PRD F-TASK-1, E-1, E-2).
 *
 * Status flow: todo -> doing -> verifying -> done, with blocked (needs the human) and failed (given up).
 * Agents may create tasks, move their work between todo/doing/blocked and declare done; only the human may set
 * `done`/`failed` directly, edit criteria or approve proposed criteria. Declaring done never marks a task done
 * on the agent's word: the daemon runs the criteria, or asks the human when there are none.
 *
 * Entry points: {@link TaskStore}. Collaborators are injected (gate store, criteria runner, feedback sink,
 * workspace resolver) so the store stays testable without processes or a hive.
 */
import type { EventBus } from "./events.js";
import type { Gate, GateStore } from "./gates.js";
import { redact } from "./redact.js";
import type { CriterionResult } from "./verify.js";
import { OdError, assertId, newId, nowIso, readJsonStore, writeJsonAtomic } from "./util.js";

export const TASK_STATUSES = ["todo", "doing", "verifying", "blocked", "done", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Who is acting: the human (full rights) or an agent (scoped rights, PRD E-10). */
export type Actor = { kind: "human" } | { kind: "agent"; id: string };

/** A unit of work. */
export interface Task {
  id: string;
  title: string;
  body: string;
  status: TaskStatus;
  assignee: string | null;
  deps: string[];
  doneCriteria: string[];
  proposedCriteria: string[];
  verifyRounds: number;
  workspaceId: string | null;
  createdBy: string;
  notes: Array<{ at: string; by: string; text: string }>;
  lastVerification: { at: string; ok: boolean; results: CriterionResult[] } | null;
  createdAt: string;
  updatedAt: string;
}

/** Fields accepted by {@link TaskStore.create}. */
export interface NewTask {
  title: string;
  body?: string;
  assignee?: string | null;
  deps?: string[];
  criteria?: string[];
}

/** Fields accepted by {@link TaskStore.update}. */
export interface TaskPatch {
  title?: string;
  body?: string;
  status?: TaskStatus;
  assignee?: string | null;
  deps?: string[];
  criteria?: string[];
  workspaceId?: string | null;
}

/** Injected collaborators. */
export interface TaskDeps {
  gates: GateStore;
  /** Runs criteria in a directory. */
  run: (commands: string[], cwd: string, timeoutSec: number) => Promise<{ ok: boolean; results: CriterionResult[] }>;
  /** Directory a task's criteria run in (its workspace, or the project root). */
  cwdFor: (task: Task) => string;
  /** Sends feedback to the assignee (the daemon mails it and types it into the session). */
  feedback: (task: Task, text: string) => void;
  /** Current verification settings. */
  settings: () => { maxRounds: number; timeoutSec: number; defaultDoneCriteria: string[] };
  /** True for the agent allowed to (re)assign tasks: the orchestrator. Defaults to nobody. */
  isCoordinator?: (agentId: string) => boolean;
  /** True when a workspace id exists; a task may only point at a real workspace. Defaults to accepting none. */
  workspaceExists?: (workspaceId: string) => boolean;
}

const AGENT_STATUSES: TaskStatus[] = ["todo", "doing", "blocked"];

function cleanCriteria(list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > 10) throw new OdError(400, "criteria must be an array of at most 10 commands");
  return list.map((c) => {
    if (typeof c !== "string" || c.trim().length === 0 || c.length > 500) throw new OdError(400, "each criterion must be a 1-500 character command");
    return c.trim();
  });
}

/** Persistent task graph. */
export class TaskStore {
  private tasks: Task[];
  private readonly running = new Set<string>();

  /**
   * @param file Path of tasks.json.
   * @param bus Event bus (`task.created`, `task.updated`, `task.verified`).
   * @param deps Injected collaborators.
   */
  constructor(
    private readonly file: string,
    private readonly bus: EventBus,
    private readonly deps: TaskDeps,
  ) {
    this.tasks = readJsonStore<Task[]>(file, [], (moved) => bus.emit("store.corrupt", { file, movedTo: moved }));
    // A daemon restart interrupts any criteria run in progress: put those tasks back in the agent's hands.
    // Tasks waiting on a human acceptance gate stay in `verifying`.
    const waitingOnHuman = new Set(deps.gates.list("open").filter((g) => g.kind === "verification").map((g) => g.ref.taskId));
    for (const t of this.tasks) if (t.status === "verifying" && !waitingOnHuman.has(t.id)) t.status = "doing";
  }

  private save(): void {
    writeJsonAtomic(this.file, this.tasks);
  }

  private touch(task: Task, event = "task.updated"): Task {
    task.updatedAt = nowIso();
    this.save();
    this.bus.emit(event, { task });
    return task;
  }

  /** All tasks in creation order. */
  list(): Task[] {
    return [...this.tasks];
  }

  /** @throws OdError(404) for an unknown task. */
  get(id: string): Task {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new OdError(404, "task not found");
    return t;
  }

  /** Tasks in `todo` whose dependencies are all done. */
  ready(): Task[] {
    return this.tasks.filter((t) => t.status === "todo" && t.deps.every((d) => this.tasks.find((x) => x.id === d)?.status === "done"));
  }

  /** True when `taskId` depending on `deps` would close a cycle. */
  private createsCycle(taskId: string, deps: string[]): boolean {
    const seen = new Set<string>();
    const stack = [...deps];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === taskId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(this.tasks.find((t) => t.id === id)?.deps ?? []));
    }
    return false;
  }

  private checkDeps(taskId: string, deps: unknown): string[] {
    if (!Array.isArray(deps) || deps.length > 50) throw new OdError(400, "deps must be an array of at most 50 task ids");
    const out = [...new Set(deps.map((d) => assertId(d, "dependency id")))];
    for (const d of out) if (!this.tasks.some((t) => t.id === d)) throw new OdError(400, `unknown dependency "${d}"`);
    if (this.createsCycle(taskId, out)) throw new OdError(400, "dependencies would create a cycle");
    return out;
  }

  /**
   * Creates a task. Criteria from an agent are stored as proposals (PRD E-2).
   * @param input Task fields.
   * @param actor Who is creating it.
   */
  create(input: NewTask, actor: Actor): Task {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length === 0 || title.length > 200) throw new OdError(400, "title must be 1-200 characters");
    const body = typeof input.body === "string" ? input.body : "";
    if (body.length > 20_000) throw new OdError(400, "body must be at most 20000 characters");
    const id = newId("t");
    const criteria = cleanCriteria(input.criteria);
    const now = nowIso();
    const task: Task = {
      id,
      title: redact(title),
      body: redact(body),
      status: "todo",
      assignee: input.assignee ? assertId(input.assignee, "assignee") : null,
      deps: this.checkDeps(id, input.deps ?? []),
      doneCriteria: actor.kind === "human" ? criteria : [],
      proposedCriteria: actor.kind === "agent" ? criteria : [],
      verifyRounds: 0,
      workspaceId: null,
      createdBy: actor.kind === "human" ? "human" : actor.id,
      notes: [],
      lastVerification: null,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.push(task);
    if (task.proposedCriteria.length > 0) {
      this.deps.gates.create({
        kind: "approval",
        title: `Approve done criteria proposed by ${task.createdBy} for "${task.title}"`,
        body: task.proposedCriteria.map((c) => `$ ${c}`).join("\n"),
        from: task.createdBy,
        ref: { taskId: task.id },
      });
    }
    return this.touch(task, "task.created");
  }

  /**
   * Updates a task within the actor's rights.
   * @throws OdError(403) when an agent tries a human-only change.
   */
  update(id: string, patch: TaskPatch, actor: Actor): Task {
    const task = this.get(id);
    if (actor.kind === "agent") {
      // The orchestrator coordinates the whole board; every other agent may only touch its own tasks, so one
      // agent cannot rewrite the brief another agent will be handed.
      const coordinator = this.deps.isCoordinator?.(actor.id) ?? false;
      if (!coordinator && task.createdBy !== actor.id && task.assignee !== actor.id) throw new OdError(403, "agents can only edit tasks they created or are assigned");
      if (patch.criteria !== undefined) throw new OdError(403, "only the human can change done criteria");
      if (patch.assignee !== undefined && !coordinator) throw new OdError(403, "only the human or the coordinator can assign tasks");
      if (patch.workspaceId !== undefined) throw new OdError(403, "only the human can move a task to another workspace");
      if (patch.status !== undefined && !AGENT_STATUSES.includes(patch.status)) throw new OdError(403, "agents finish tasks with `od task done`, which runs verification");
      if (task.status === "done" || task.status === "failed") throw new OdError(403, "task is closed");
      if (patch.status !== undefined && this.awaitingHuman(task)) throw new OdError(409, "this task is waiting for the human's verification decision");
    }
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string" || !patch.title.trim() || patch.title.length > 200) throw new OdError(400, "title must be 1-200 characters");
      task.title = redact(patch.title.trim());
    }
    if (patch.body !== undefined) {
      if (typeof patch.body !== "string" || patch.body.length > 20_000) throw new OdError(400, "body must be at most 20000 characters");
      task.body = redact(patch.body);
    }
    if (patch.status !== undefined) {
      if (!TASK_STATUSES.includes(patch.status)) throw new OdError(400, `status must be one of ${TASK_STATUSES.join(", ")}`);
      if (patch.status === "doing" && task.deps.some((d) => this.get(d).status !== "done")) throw new OdError(409, "dependencies are not done yet");
      task.status = patch.status;
    }
    if (patch.assignee !== undefined) task.assignee = patch.assignee === null ? null : assertId(patch.assignee, "assignee");
    if (patch.deps !== undefined) task.deps = this.checkDeps(task.id, patch.deps);
    if (patch.criteria !== undefined) task.doneCriteria = cleanCriteria(patch.criteria);
    if (patch.workspaceId !== undefined) {
      if (patch.workspaceId === null) task.workspaceId = null;
      else {
        const wsId = assertId(patch.workspaceId, "workspace id");
        if (!(this.deps.workspaceExists?.(wsId) ?? false)) throw new OdError(400, `unknown workspace "${wsId}"`);
        task.workspaceId = wsId;
      }
    }
    return this.touch(task);
  }

  /** True while the task is in `verifying`, or has an open verification gate the human has not answered. */
  private awaitingHuman(task: Task): boolean {
    return task.status === "verifying" || this.openVerificationGates(task.id).length > 0;
  }

  private openVerificationGates(taskId: string) {
    return this.deps.gates.list("open").filter((g) => g.kind === "verification" && g.ref.taskId === taskId);
  }

  /**
   * Prepares a blocked task to be dispatched again: resets the verification round counter and withdraws any
   * open verification gate, whose question no longer applies.
   * @param id Task id.
   */
  reopen(id: string): Task {
    const task = this.get(id);
    for (const g of this.openVerificationGates(id)) this.deps.gates.withdraw(g.id, "the task was dispatched again");
    task.verifyRounds = 0;
    return this.touch(task);
  }

  /** Human approves an agent's proposed criteria: they become the task's real criteria. */
  approveCriteria(id: string): Task {
    const task = this.get(id);
    task.doneCriteria = [...new Set([...task.doneCriteria, ...task.proposedCriteria])];
    task.proposedCriteria = [];
    return this.touch(task);
  }

  /** Adds a note (redacted) to the task's history. */
  addNote(id: string, by: string, text: string): Task {
    const task = this.get(id);
    const clean = redact(text).trim().slice(0, 5000);
    if (clean) task.notes.push({ at: nowIso(), by, text: clean });
    return this.touch(task);
  }

  /**
   * An agent (or the human) declares the task finished. Starts verification and returns immediately with the
   * task in `verifying`; the outcome arrives as `task.updated` / `task.verified` events.
   * @param id Task id.
   * @param actor Who declared it.
   * @param note Optional summary of the work.
   * @returns The task and a promise that settles when verification finishes (tests await it).
   */
  requestDone(id: string, actor: Actor, note?: string): { task: Task; settled: Promise<Task> } {
    const task = this.get(id);
    if (task.status === "done" || task.status === "failed") throw new OdError(409, "task is already closed");
    if (this.running.has(id) || task.status === "verifying") throw new OdError(409, "verification already in progress");
    if (this.openVerificationGates(id).length > 0) throw new OdError(409, "this task is waiting for the human's verification decision");
    if (actor.kind === "agent" && task.assignee && task.assignee !== actor.id) throw new OdError(403, "only the assignee can declare this task done");
    if (note) this.addNote(id, actor.kind === "human" ? "human" : actor.id, note);
    const settings = this.deps.settings();
    const criteria = task.doneCriteria.length > 0 ? task.doneCriteria : settings.defaultDoneCriteria;
    task.status = "verifying";
    this.touch(task);

    if (criteria.length === 0) {
      this.deps.gates.create({
        kind: "verification",
        title: `Accept "${task.title}"? It has no done criteria, so it cannot be verified automatically.`,
        body: task.notes.map((n) => `${n.by}: ${n.text}`).join("\n"),
        from: task.assignee ?? task.createdBy,
        options: ["accept", "reject"],
        ref: { taskId: task.id },
      });
      return { task, settled: Promise.resolve(task) };
    }

    this.running.add(id);
    const settled = this.deps
      .run(criteria, this.deps.cwdFor(task), settings.timeoutSec)
      .then((outcome) => this.finishVerification(task, outcome, settings.maxRounds))
      .catch((err: unknown) => this.finishVerification(task, { ok: false, results: [{ command: "(runner)", exitCode: null, timedOut: false, output: String(err), durationMs: 0 }] }, settings.maxRounds))
      .finally(() => this.running.delete(id));
    return { task, settled };
  }

  private finishVerification(task: Task, outcome: { ok: boolean; results: CriterionResult[] }, maxRounds: number): Task {
    const results = outcome.results.map((r) => ({ ...r, output: redact(r.output) }));
    task.lastVerification = { at: nowIso(), ok: outcome.ok, results };
    if (outcome.ok) {
      task.status = "done";
      this.touch(task);
      this.bus.emit("task.verified", { task });
      return task;
    }
    task.verifyRounds += 1;
    const failed = results[results.length - 1];
    const report = `Verification of task ${task.id} "${task.title}" failed (round ${task.verifyRounds} of ${maxRounds}).\n$ ${failed?.command}\nexit: ${failed?.timedOut ? "timed out" : failed?.exitCode}\n${failed?.output.slice(-4000) ?? ""}`;
    if (task.verifyRounds >= maxRounds) {
      task.status = "blocked";
      this.touch(task);
      this.deps.gates.create({
        kind: "verification",
        title: `"${task.title}" failed verification ${task.verifyRounds} times`,
        body: report,
        from: task.assignee ?? task.createdBy,
        options: ["retry", "accept", "fail"],
        ref: { taskId: task.id },
      });
    } else {
      task.status = "doing";
      this.touch(task);
      this.deps.feedback(task, `${report}\n\nFix the problem, then run: od task done ${task.id}`);
    }
    return task;
  }

  /**
   * Applies a human's answer to a task-related gate (criteria approval, verification acceptance).
   * @param gate An answered gate whose ref has a taskId.
   */
  resolveGate(gate: Gate): void {
    const taskId = gate.ref.taskId;
    if (!taskId || gate.status !== "answered") return;
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (gate.kind === "approval") {
      if (gate.answer === "approve") this.approveCriteria(task.id);
      else {
        task.proposedCriteria = [];
        this.touch(task);
      }
      return;
    }
    if (gate.kind !== "verification") return;
    // A verification gate asks about the task as it was when the gate opened (verifying with no criteria, or
    // blocked after max rounds). If the task has moved on since, the answer is stale and must not change it.
    if (task.status !== "verifying" && task.status !== "blocked") return;
    switch (gate.answer) {
      case "accept":
        task.status = "done";
        this.touch(task);
        this.bus.emit("task.verified", { task });
        break;
      case "retry":
        task.verifyRounds = 0;
        task.status = "doing";
        this.touch(task);
        this.deps.feedback(task, `The human asked you to try again on task ${task.id}. Fix it, then run: od task done ${task.id}`);
        break;
      case "reject":
        task.status = "doing";
        this.touch(task);
        this.deps.feedback(task, `The human did not accept task ${task.id} yet. Continue, then run: od task done ${task.id}`);
        break;
      case "fail":
        task.status = "failed";
        this.touch(task);
        break;
    }
  }
}
