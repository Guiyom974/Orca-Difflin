/**
 * Task board: six status columns with the actions that make sense for each card (start, approve proposed
 * checks, open the agent's terminal, inspect the last verification run).
 */
import { api, type AgentView, type Task } from "./api.js";
import { h, replace } from "./dom.js";

const COLUMNS: Array<{ status: Task["status"]; label: string }> = [
  { status: "todo", label: "To do" },
  { status: "doing", label: "In progress" },
  { status: "verifying", label: "Checking" },
  { status: "blocked", label: "Blocked" },
  { status: "done", label: "Done" },
  { status: "failed", label: "Failed" },
];

/** Callbacks the board needs from the app shell. */
export interface BoardHooks {
  toast(msg: string, error?: boolean): void;
  selectAgent(agentId: string): void;
  openGates(): void;
  refresh(): void;
}

/**
 * Renders the board.
 * @param host Board container.
 * @param tasks All tasks.
 * @param agents Agents, for display names.
 * @param hooks App callbacks.
 */
export function renderBoard(host: HTMLElement, tasks: Task[], agents: AgentView[], hooks: BoardHooks): void {
  const nameOf = (id: string | null) => (id ? (agents.find((a) => a.id === id)?.name ?? id) : "Unassigned");
  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      hooks.toast(label);
      hooks.refresh();
    } catch (err) {
      hooks.toast((err as Error).message, true);
    }
  };

  const card = (t: Task): HTMLElement => {
    const actions = h("div.actions", {});
    if (t.status === "todo") {
      actions.append(h("button.btn.small.primary", { type: "button", onclick: () => void act("Task started", () => api("POST", `/api/tasks/${t.id}/dispatch`, {})) }, "Start"));
    }
    if (t.proposedCriteria.length > 0) {
      actions.append(h("button.btn.small", { type: "button", onclick: () => void act("Checks approved", () => api("POST", `/api/tasks/${t.id}/approve-criteria`)) }, "Approve checks"));
    }
    if (t.assignee && (t.status === "doing" || t.status === "blocked" || t.status === "verifying")) {
      const assignee = t.assignee;
      actions.append(h("button.btn.small", { type: "button", onclick: () => hooks.selectAgent(assignee) }, "Open terminal"));
    }
    if (t.status === "verifying" && t.doneCriteria.length === 0) {
      actions.append(h("button.btn.small", { type: "button", onclick: () => hooks.openGates() }, "Review"));
    }
    const checks = t.doneCriteria.length > 0 ? `${t.doneCriteria.length} check${t.doneCriteria.length === 1 ? "" : "s"}` : "you review";
    const verification = t.lastVerification
      ? h(
          "details",
          {},
          h("summary", {}, `Last check ${t.lastVerification.ok ? "passed" : "failed"} (round ${t.verifyRounds})`),
          ...t.lastVerification.results.map((r) => h("pre", {}, `$ ${r.command}\nexit ${r.timedOut ? "timeout" : r.exitCode}\n${r.output}`)),
        )
      : null;
    const proposed = t.proposedCriteria.length > 0 ? h("p.meta", {}, `Proposed checks: ${t.proposedCriteria.join(", ")}`) : null;
    return h(
      "article.card",
      { "aria-label": t.title },
      h("p.title", {}, t.title),
      h("p.meta", {}, `${t.id} for ${nameOf(t.assignee)}, ${checks}`),
      proposed,
      verification,
      actions.childElementCount > 0 ? actions : null,
    );
  };

  replace(
    host,
    ...COLUMNS.map(({ status, label }) => {
      const items = tasks.filter((t) => t.status === status);
      return h(
        "section.column",
        { "aria-label": label },
        h("h3", {}, h("span", {}, label), h("span.muted", {}, items.length)),
        ...(items.length > 0 ? items.map(card) : status === "todo" ? [h("p.empty", {}, "No tasks yet. Use New task to add one.")] : []),
      );
    }),
  );
}
