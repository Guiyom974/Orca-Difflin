/**
 * Mail panel (Difflin) and activity feed (both lenses). Mail shows the selected agent's conversation history and
 * lets the human write to any agent; the feed turns daemon events into one readable line each.
 */
import { api, type AgentView, type Message, type OdEvent } from "./api.js";
import { h, replace } from "./dom.js";

const ACTS = ["request", "inform", "query", "propose"] as const;

/**
 * Renders the compose form and the selected agent's mail.
 * @param host Mail container.
 * @param agents Agents for the recipient list.
 * @param selected Agent whose history to show (null: compose only).
 * @param toast Status/error reporter.
 */
export async function renderMail(host: HTMLElement, agents: AgentView[], selected: string | null, toast: (m: string, e?: boolean) => void): Promise<void> {
  const to = h("select", { id: "m-to", name: "to" }, ...agents.map((a) => h("option", { value: a.id }, `${a.name} (${a.role})`)));
  if (selected) to.value = selected;
  const act = h("select", { id: "m-act", name: "act" }, ...ACTS.map((a) => h("option", { value: a }, a)));
  const subject = h("input", { id: "m-subject", name: "subject", required: true, maxlength: 200 });
  const body = h("textarea", { id: "m-body", name: "body", rows: 3, maxlength: 20000 });
  const form = h(
    "form",
    { "aria-label": "Write to an agent" },
    h("label", { for: "m-to" }, "To"),
    to,
    h("label", { for: "m-act" }, "Kind"),
    act,
    h("label", { for: "m-subject" }, "Subject"),
    subject,
    h("label", { for: "m-body" }, "Message"),
    body,
    h("div", {}, h("button.btn.primary", { type: "submit" }, "Send message")),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void api("POST", "/api/messages", { to: to.value, act: act.value, subject: subject.value.trim(), body: body.value })
      .then(() => {
        toast(`Message sent to ${to.value}`);
        subject.value = "";
        body.value = "";
        void renderMail(host, agents, to.value, toast);
      })
      .catch((err: Error) => toast(err.message, true));
  });

  let history: HTMLElement;
  if (!selected) history = h("p.empty", {}, "Pick someone on the team to read their mail.");
  else {
    try {
      const items = await api<Message[]>("GET", `/api/messages/${encodeURIComponent(selected)}?limit=50`);
      history =
        items.length === 0
          ? h("p.empty", {}, "No mail yet.")
          : h(
              "div",
              {},
              ...items.map((m) =>
                h(
                  m.read ? "article.message" : "article.message.unread",
                  {},
                  h("div.head", {}, `${m.from} to ${m.to}, ${m.act}, ${new Date(m.createdAt).toLocaleTimeString()}`),
                  h("p.subject", {}, m.subject),
                  m.body ? h("p.body", {}, m.body) : null,
                ),
              ),
            );
    } catch (err) {
      history = h("p.empty", {}, `Could not load mail: ${(err as Error).message}`);
    }
  }
  // Reading is the common case, so the conversation comes first and the compose form stays folded.
  replace(host, h("details.compose", {}, h("summary.btn", {}, "Write a message"), form), history);
}

/** One readable line for a daemon event, or null for events not worth showing. */
export function describeEvent(e: OdEvent): string | null {
  const s = e.session as { agentId?: string; state?: string; message?: string | null } | undefined;
  const t = e.task as { id?: string; title?: string; status?: string } | undefined;
  const g = e.gate as { title?: string; from?: string; answer?: string } | undefined;
  const m = e.message as { from?: string; to?: string; subject?: string } | undefined;
  switch (e.type) {
    case "session.started":
      return `${s?.agentId} started`;
    case "session.state":
      return `${s?.agentId} is ${s?.state}${s?.message ? `: ${s.message}` : ""}`;
    case "session.exited":
      return `${s?.agentId} stopped`;
    case "session.tool":
      return `${String(e.agentId)} uses ${String(e.tool)}`;
    case "task.created":
      return `Task ${t?.id} created: ${t?.title}`;
    case "task.updated":
      return `Task ${t?.id} is ${t?.status}`;
    case "task.verified":
      return `Task ${t?.id} checked: ${t?.status}`;
    case "gate.created":
      return `${g?.from} needs you: ${g?.title}`;
    case "gate.answered":
      return `You answered "${g?.title}" with ${g?.answer}`;
    case "gate.withdrawn":
      return `No longer needed: "${g?.title}"`;
    case "message.delivered":
      return `${m?.from} to ${m?.to}: ${m?.subject}`;
    case "message.escalated":
      return `Held message from ${m?.from}: ${m?.subject}`;
    case "workspace.created":
      return `Workspace ${(e.workspace as { id?: string } | undefined)?.id} created`;
    case "config.changed":
      return `Mode is now ${String(e.mode)}`;
    case "guard.loop":
      return "Possible loop detected";
    default:
      return null;
  }
}

/**
 * Prepends events to the activity list (newest first), keeping at most 200 rows.
 * @param host The ordered list.
 * @param events Events oldest first.
 */
export function addActivity(host: HTMLElement, events: OdEvent[]): void {
  for (const e of events) {
    const text = describeEvent(e);
    if (!text) continue;
    host.prepend(h("li", {}, h("time", { datetime: e.ts }, new Date(e.ts).toLocaleTimeString()), text));
  }
  while (host.childElementCount > 200) host.lastElementChild?.remove();
}
