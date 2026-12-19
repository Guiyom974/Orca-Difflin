/**
 * The hive: agent homes, FIPA-lite messages and the router (PRD F-HIVE-1..6, after Munder Difflin's HIVE.md).
 *
 * Layout under `<data>/hive/`:
 *   PROTOCOL.md                      agent-facing contract
 *   agents/<id>/identity.md          who the agent is (regenerated from config)
 *   agents/<id>/memory.md            long-term memory the agent reads and appends to (redacted on write by us)
 *   agents/<id>/inbox/<msgid>.json   unread mail; inbox/.done/ keeps read mail for audit
 *   agents/<id>/outbox/<any>.json    mail the agent wants to send; the router drains it
 *
 * Invariants: the daemon is the only writer of inboxes (single writer per file); one JSON file per message
 * written atomically; message ids sort by time; replies increment `hops`, and a message past `maxHops` or
 * addressed to the human becomes a gate instead of being delivered.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpec } from "./config.js";
import type { EventBus } from "./events.js";
import type { GateStore } from "./gates.js";
import { redact } from "./redact.js";
import { ID_PATTERN, OdError, assertId, confine, isRecord, newId, nowIso, writeJsonAtomic, writeTextAtomic } from "./util.js";

export const ACTS = ["request", "inform", "propose", "query", "agree", "refuse", "done"] as const;
export type Act = (typeof ACTS)[number];

/** A FIPA-lite message (Munder Difflin HIVE.md section 4). */
export interface Message {
  id: string;
  conversation: string;
  inReplyTo: string | null;
  from: string;
  to: string;
  act: Act;
  subject: string;
  body: string;
  hops: number;
  requiresReply: boolean;
  needsHuman: boolean;
  createdAt: string;
}

/** Input for {@link Hive.send}. */
export interface SendInput {
  from: string;
  to: string;
  act: Act;
  subject: string;
  body?: string;
  inReplyTo?: string | null;
  conversation?: string;
}

/** Outcome of a send: delivered to one or more inboxes, or escalated to a gate. */
export type SendResult = { status: "delivered"; message: Message; recipients: string[] } | { status: "escalated"; message: Message; gateId: string };

const PROTOCOL = `# Orca Difflin hive protocol

You are one agent in a team run by Orca Difflin. The daemon is reachable through the \`od\` command
(the exact command is in the OD_CLI environment variable if \`od\` is not on PATH).

## At the start of every task
1. Read your identity and memory: \`hive/agents/<your id>/identity.md\` and \`memory.md\` (your id is OD_AGENT_ID).
2. Check mail: \`od inbox\`.

## While working
- Report state changes: \`od report --state working|idle|blocked --message "..."\`.
- Ask a teammate: \`od send --to <agent> --act query --subject "..." --body "..."\`.
- Ask the human (only for decisions, spend, deletions or scope changes): \`od ask --question "..."\`.
- Append durable lessons to your memory.md (secrets are redacted automatically, never write them anyway).

## Finishing
- \`od task done <task id> --note "what changed"\`. The daemon runs the task's checks in your workspace.
  If they fail you get the output by mail: fix and run \`od task done\` again.
- Only request, query and propose need a reply. inform and done do not.
`;

/** File-based team memory and mail. */
export class Hive {
  readonly root: string;

  /**
   * @param dataDir Project data dir (`.orca-difflin`).
   * @param bus Event bus.
   * @param gates Gate store used for escalations.
   * @param maxHops Reply-chain cap before a message becomes a gate.
   */
  constructor(
    dataDir: string,
    private readonly bus: EventBus,
    private readonly gates: GateStore,
    private readonly maxHops: number,
  ) {
    this.root = join(dataDir, "hive");
    mkdirSync(join(this.root, "agents"), { recursive: true });
    writeTextAtomic(join(this.root, "PROTOCOL.md"), PROTOCOL);
  }

  /** Absolute path of an agent's home, confined to the hive. */
  home(agentId: string): string {
    return confine(this.root, "agents", assertId(agentId, "agent id"));
  }

  /** True when the agent has a home (is known to the hive). */
  has(agentId: string): boolean {
    return ID_PATTERN.test(agentId) && existsSync(this.home(agentId));
  }

  /** Ids of every agent with a home. */
  agentIds(): string[] {
    const dir = join(this.root, "agents");
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && ID_PATTERN.test(d.name))
      .map((d) => d.name)
      .sort();
  }

  /**
   * Creates or refreshes an agent home. identity.md is regenerated from the spec; memory.md is never overwritten.
   * @param spec Agent definition.
   * @param extra Optional extra identity text (e.g. the task a worker was created for).
   */
  ensureHome(spec: AgentSpec, extra = ""): string {
    const home = this.home(spec.id);
    for (const sub of ["inbox/.done", "outbox"]) mkdirSync(join(home, sub), { recursive: true });
    const identity = [`# ${spec.name} (${spec.id})`, "", `Role: ${spec.role}`, `Engine: ${spec.engine}${spec.model ? ` (${spec.model})` : ""}`, "", spec.brief ?? "", extra].join("\n").trim() + "\n";
    writeTextAtomic(join(home, "identity.md"), identity);
    const memory = join(home, "memory.md");
    if (!existsSync(memory)) writeFileSync(memory, `# Memory of ${spec.name}\n\n`, { encoding: "utf-8" });
    return home;
  }

  /** Reads an agent's memory file. */
  readMemory(agentId: string): string {
    const file = join(this.home(agentId), "memory.md");
    return existsSync(file) ? readFileSync(file, { encoding: "utf-8" }) : "";
  }

  /** Appends a redacted entry to an agent's memory (PRD E-4). */
  appendMemory(agentId: string, text: string): void {
    if (!this.has(agentId)) throw new OdError(404, "agent not found");
    const entry = redact(text).trim().slice(0, 10_000);
    if (!entry) throw new OdError(400, "memory entry is empty");
    appendFileSync(join(this.home(agentId), "memory.md"), `\n- ${nowIso()}: ${entry}\n`, { encoding: "utf-8" });
    this.bus.emit("memory.appended", { agentId });
  }

  /** Finds a message by id in any inbox (unread or read). */
  findMessage(id: string): Message | null {
    if (!/^m-[a-z0-9-]+$/.test(id)) return null;
    for (const agent of this.agentIds()) {
      for (const sub of ["inbox", "inbox/.done"]) {
        const file = join(this.home(agent), sub, `${id}.json`);
        if (existsSync(file)) return JSON.parse(readFileSync(file, { encoding: "utf-8" })) as Message;
      }
    }
    return null;
  }

  /**
   * Validates, redacts and routes a message.
   * @param input Message fields. `from` must be an agent id, "human" or "system".
   * @throws OdError(400) for invalid fields, OdError(404) for an unknown recipient.
   */
  send(input: SendInput): SendResult {
    // "human" is the user; "system" is the daemon itself (verification feedback, gate answers).
    const from = input.from === "human" || input.from === "system" ? input.from : assertId(input.from, "sender");
    const to = input.to;
    if (to !== "human" && to !== "broadcast" && !this.has(to)) throw new OdError(404, `unknown recipient "${String(to)}"`);
    if (!ACTS.includes(input.act)) throw new OdError(400, `act must be one of ${ACTS.join(", ")}`);
    const subject = typeof input.subject === "string" ? input.subject.trim() : "";
    if (subject.length === 0 || subject.length > 200) throw new OdError(400, "subject must be 1-200 characters");
    const body = typeof input.body === "string" ? input.body : "";
    if (body.length > 20_000) throw new OdError(400, "body must be at most 20000 characters");

    const parent = input.inReplyTo ? this.findMessage(input.inReplyTo) : null;
    const message: Message = {
      id: newId("m"),
      conversation: parent?.conversation ?? (input.conversation && /^c-[a-z0-9-]{1,60}$/.test(input.conversation) ? input.conversation : newId("c")),
      inReplyTo: parent ? parent.id : null,
      from,
      to,
      act: input.act,
      subject: redact(subject),
      body: redact(body),
      hops: parent ? parent.hops + 1 : 0,
      requiresReply: ["request", "query", "propose"].includes(input.act),
      needsHuman: to === "human",
      createdAt: nowIso(),
    };

    if (to === "human" || message.hops > this.maxHops) {
      const capped = to !== "human";
      const gate = this.gates.create({
        kind: capped ? "message" : "question",
        title: capped ? `Reply chain reached ${message.hops} hops: ${message.subject}` : message.subject,
        body: message.body,
        from,
        options: capped ? ["deliver", "drop"] : undefined,
        ref: { messageId: message.id, agentId: capped ? to : from },
      });
      this.writeAudit(message);
      this.bus.emit("message.escalated", { message, gateId: gate.id });
      return { status: "escalated", message, gateId: gate.id };
    }

    const recipients = to === "broadcast" ? this.agentIds().filter((a) => a !== from) : [to];
    for (const r of recipients) this.deliver(r, message);
    this.bus.emit("message.delivered", { message, recipients });
    return { status: "delivered", message, recipients };
  }

  /** Delivers a previously escalated message (the human chose "deliver" on a hop-cap gate). */
  forceDeliver(message: Message): void {
    if (message.to === "broadcast" || message.to === "human" || !this.has(message.to)) return;
    this.deliver(message.to, message);
    this.bus.emit("message.delivered", { message, recipients: [message.to] });
  }

  private deliver(agentId: string, message: Message): void {
    writeJsonAtomic(join(this.home(agentId), "inbox", `${message.id}.json`), message);
  }

  /** Escalated messages are kept in `hive/escalated/` for audit and for a later "deliver" decision. */
  private writeAudit(message: Message): void {
    writeJsonAtomic(join(this.root, "escalated", `${message.id}.json`), message);
  }

  /** Reads an escalated message by id. */
  escalated(id: string): Message | null {
    if (!/^m-[a-z0-9-]+$/.test(id)) return null;
    const file = join(this.root, "escalated", `${id}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, { encoding: "utf-8" })) as Message) : null;
  }

  /**
   * Unread mail for an agent, oldest first.
   * @param agentId Agent id.
   * @param markRead Move the returned messages to inbox/.done.
   */
  inbox(agentId: string, markRead = false): Message[] {
    const dir = join(this.home(agentId), "inbox");
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const out: Message[] = [];
    for (const f of files) {
      const file = join(dir, f);
      let message: Message;
      try {
        message = JSON.parse(readFileSync(file, { encoding: "utf-8" })) as Message;
      } catch (err) {
        // Set the file aside: left in the inbox it would count as unread forever and wake the agent in a loop.
        mkdirSync(join(dir, ".bad"), { recursive: true });
        renameSync(file, join(dir, ".bad", f));
        this.bus.emit("hive.bad-message", { agentId, file: f, error: String(err) });
        continue;
      }
      out.push(message);
      if (markRead) renameSync(file, join(dir, ".done", f));
    }
    if (markRead && out.length > 0) this.bus.emit("inbox.read", { agentId, count: out.length });
    return out;
  }

  /** Recent mail (read and unread) for an agent, newest first, for the UI's mail tab. */
  history(agentId: string, limit = 50): Array<Message & { read: boolean }> {
    const home = this.home(agentId);
    const read = (sub: string, isRead: boolean) => {
      const dir = join(home, sub);
      if (!existsSync(dir)) return [];
      const out: Array<Message & { read: boolean }> = [];
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
        try {
          out.push({ ...(JSON.parse(readFileSync(join(dir, f), { encoding: "utf-8" })) as Message), read: isRead });
        } catch {
          // Unreadable files are reported (and set aside) by inbox(); the history view just leaves them out.
        }
      }
      return out;
    };
    return [...read("inbox", false), ...read("inbox/.done", true)].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, limit);
  }

  /** Number of unread messages. */
  unreadCount(agentId: string): number {
    const dir = join(this.home(agentId), "inbox");
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).length : 0;
  }

  /**
   * Drains every agent's outbox: each JSON file becomes a send from that agent (the `from` field in the file is
   * ignored, so an agent cannot impersonate another). Bad files move to `outbox/.rejected/` with a reason.
   * @returns Number of messages routed.
   */
  routeOutboxes(): number {
    let routed = 0;
    for (const agent of this.agentIds()) {
      const dir = join(this.home(agent), "outbox");
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
        const file = join(dir, f);
        try {
          const raw: unknown = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
          if (!isRecord(raw)) throw new OdError(400, "message must be a JSON object");
          this.send({
            from: agent,
            to: String(raw.to ?? ""),
            act: String(raw.act ?? "") as Act,
            subject: String(raw.subject ?? ""),
            body: typeof raw.body === "string" ? raw.body : "",
            inReplyTo: typeof raw.inReplyTo === "string" ? raw.inReplyTo : typeof raw.in_reply_to === "string" ? raw.in_reply_to : null,
          });
          rmSync(file);
          routed++;
        } catch (err) {
          mkdirSync(join(dir, ".rejected"), { recursive: true });
          renameSync(file, join(dir, ".rejected", f));
          writeFileSync(join(dir, ".rejected", `${f}.reason.txt`), err instanceof Error ? err.message : String(err), { encoding: "utf-8" });
          this.bus.emit("hive.outbox-rejected", { agentId: agent, file: f });
        }
      }
    }
    return routed;
  }

  /**
   * Claude Code `Stop` hook decision (PRD F-HIVE-5). With unread mail and no active stop-hook loop, tell
   * Claude to keep going and hand it the mail; otherwise let it stop.
   * @param agentId Agent whose turn ended.
   * @param stopHookActive The hook payload's `stop_hook_active` flag (true when Claude is already continuing
   *   because of a previous block; blocking again could loop forever).
   */
  stopHookDecision(agentId: string, stopHookActive: boolean): { decision: "block"; reason: string } | Record<string, never> {
    if (stopHookActive || !this.has(agentId) || this.unreadCount(agentId) === 0) return {};
    const mail = this.inbox(agentId, true);
    // Only unreadable files were waiting: nothing to hand over, so let the turn end.
    if (mail.length === 0) return {};
    return { decision: "block", reason: formatMail(mail) };
  }
}

/**
 * Renders messages as plain text for an agent (Stop-hook reason or text typed into its terminal).
 * @param messages Messages, oldest first.
 */
export function formatMail(messages: Message[]): string {
  const parts = messages.map((m) => {
    const reply = m.requiresReply ? ` Reply with: od send --to ${m.from} --act inform --reply-to ${m.id} --subject "..."` : "";
    return `[${m.id}] ${m.act.toUpperCase()} from ${m.from}: ${m.subject}\n${m.body}${reply}`;
  });
  return `You have ${messages.length} new message(s) in the Orca Difflin hive:\n\n${parts.join("\n\n")}`;
}
