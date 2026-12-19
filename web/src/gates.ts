/**
 * "Needs you" / "Ask me" sheet: every open gate (questions, approvals, loop alerts, verification reviews,
 * escalated messages) with one button per allowed answer, or a text box for free-form questions.
 */
import { api, type Gate } from "./api.js";
import { h, replace } from "./dom.js";

const KIND_LABEL: Record<Gate["kind"], string> = {
  question: "Question",
  approval: "Approval",
  loop: "Possible loop",
  verification: "Review result",
  message: "Held message",
};

/**
 * Renders the open gates.
 * @param host Container inside the dialog.
 * @param gates Open gates, newest first.
 * @param done Called after an answer was accepted (refresh), or with an error message.
 * @param nameOf Display name for an agent id (gates record ids).
 */
export function renderGates(host: HTMLElement, gates: Gate[], done: (error?: string) => void, nameOf: (id: string) => string = (id) => id): void {
  if (gates.length === 0) {
    replace(host, h("p.empty", {}, "Nothing is waiting for you. Agents ask here when they need a decision."));
    return;
  }
  const answer = async (gate: Gate, value: string) => {
    try {
      await api("POST", `/api/gates/${gate.id}/answer`, { answer: value });
      done();
    } catch (err) {
      done((err as Error).message);
    }
  };
  replace(
    host,
    ...gates.map((g) => {
      const actions = h("div.actions", {});
      if (g.kind === "question") {
        const id = `answer-${g.id}`;
        const area = h("textarea", { id, rows: 3, maxlength: 20000 });
        const form = h(
          "form",
          { class: "answer" },
          h("label", { for: id }, "Your answer"),
          area,
          h("div.actions", {}, h("button.btn.small.primary", { type: "submit" }, "Send answer")),
        );
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const text = area.value.trim();
          if (text) void answer(g, text);
        });
        actions.append(form);
      } else {
        for (const opt of g.options) {
          const primary = opt === "approve" || opt === "accept" || opt === "deliver" || opt === "retry";
          actions.append(h(primary ? "button.btn.small.primary" : "button.btn.small", { type: "button", onclick: () => void answer(g, opt) }, opt[0]!.toUpperCase() + opt.slice(1)));
        }
      }
      return h(
        "article.gate",
        { "aria-label": g.title },
        h("div.kind", {}, `${KIND_LABEL[g.kind]} from ${nameOf(g.from)}`),
        h("p.title", {}, g.title),
        g.body && g.body.trim() !== g.title.trim() ? h("pre", {}, g.body) : null,
        actions,
      );
    }),
  );
}
