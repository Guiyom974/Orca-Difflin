/**
 * "Elsewhere on this PC": agent sessions running or recently used outside Orca Difflin (editor extensions, terminals,
 * Auto-Harness), and the dialog that brings one in.
 *
 * Entry point: {@link Elsewhere}. The list is kept apart from the main refresh because a scan takes about a second
 * on the daemon's side; it reloads on its own slower clock and only while the page is visible.
 */
import { api, type ExternalScan, type ExternalSession, type SessionInfo } from "./api.js";
import { ago, byId, h, replace } from "./dom.js";

/** What the app shell provides. */
export interface ElsewhereHooks {
  toast(msg: string, error?: boolean): void;
  /** Called with the new roster id once a session has been brought in. */
  adopted(agentId: string): void;
}

const RELOAD_MS = 30_000;
const STATE_TEXT: Record<ExternalSession["state"], string> = { blocked: "needs you", working: "working", idle: "idle", open: "open", ended: "closed" };

/** Button label, what happens, and the confirmation, per way of bringing a session in. */
const ACTIONS: Record<NonNullable<ExternalSession["action"]>, { button: string; done: string; explain: (s: ExternalSession) => string }> = {
  attach: {
    button: "Connect",
    done: "Connected",
    explain: () => "You will share its live terminal with Auto-Harness: both windows show and type into the same session. Disconnecting here leaves it running there.",
  },
  copy: {
    button: "Continue a copy here",
    done: "A copy continues here",
    explain: (s) => `It is still open elsewhere (${s.host}). A copy with the whole conversation so far continues here, and the original stays as it is.`,
  },
  takeover: {
    button: "I closed it there, take over",
    done: "Taken over",
    explain: (s) => `${s.engineName} cannot copy a session, so close it there first (${s.host}). Two windows writing to one conversation can damage it.`,
  },
  resume: { button: "Continue here", done: "Continued here", explain: () => "It is closed, so it simply continues here with the whole conversation." },
};

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Owns the list in the roster and the dialog. */
export class Elsewhere {
  private readonly host = byId("elsewhere-list");
  private readonly dialog = byId<HTMLDialogElement>("elsewhere-dialog");
  private readonly submit = byId<HTMLButtonElement>("ew-submit");
  private scan: ExternalScan | null = null;
  private shown: ExternalSession | null = null;
  /** Last rendered data: an unchanged scan must not rebuild rows someone is reading or focusing. */
  private rendered = "";
  private loadedAt = 0;
  private loading = false;
  /** A reload was asked for while one was running, so its result may already be outdated. */
  private again = false;

  /** @param hooks App callbacks. */
  constructor(private readonly hooks: ElsewhereHooks) {
    byId("elsewhere-refresh").addEventListener("click", () => void this.load());
    byId<HTMLFormElement>("elsewhere-form").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.adopt();
    });
    window.setInterval(() => this.reloadIfStale(), 5000);
    document.addEventListener("visibilitychange", () => this.reloadIfStale());
    this.render();
  }

  private reloadIfStale(): void {
    if (!document.hidden && Date.now() - this.loadedAt >= RELOAD_MS) void this.load();
  }

  /** Scans again. Overlapping calls collapse into one extra run. */
  async load(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    byId<HTMLButtonElement>("elsewhere-refresh").disabled = true;
    try {
      this.scan = await api<ExternalScan>("GET", "/api/external");
      this.render();
    } catch (err) {
      // A list that silently goes stale is worse than none: say so and keep the next reload on schedule.
      this.scan = null;
      this.render(`Could not look for other sessions: ${(err as Error).message}`);
    } finally {
      this.loading = false;
      this.loadedAt = Date.now();
      byId<HTMLButtonElement>("elsewhere-refresh").disabled = false;
    }
    if (this.again) {
      this.again = false;
      await this.load();
    }
  }

  private render(problem?: string): void {
    const key = problem ?? JSON.stringify([this.scan?.sessions ?? null, this.scan?.notes ?? null]);
    if (key === this.rendered) return;
    this.rendered = key;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.external : undefined;
    const wasOpen = this.host.querySelector("details")?.open ?? false;
    if (!this.scan) {
      replace(this.host, h("p.hint", {}, problem ?? "Looking for agent sessions..."));
      return;
    }
    const open = this.scan.sessions.filter((s) => s.state !== "ended");
    const closed = this.scan.sessions.filter((s) => s.state === "ended");
    replace(
      this.host,
      open.length > 0 ? h("ul.agent-list", {}, ...open.map((s) => this.row(s))) : h("p.hint", {}, "No agent sessions are open outside Orca Difflin."),
      closed.length > 0 ? h("details.closed", { open: wasOpen }, h("summary", {}, `Closed in the last 24 hours (${closed.length})`), h("ul.agent-list", {}, ...closed.map((s) => this.row(s)))) : null,
      ...this.scan.notes.map((n) => h("p.hint", {}, n)),
    );
    if (focused) this.host.querySelector<HTMLElement>(`[data-external="${CSS.escape(focused)}"]`)?.focus();
  }

  private row(s: ExternalSession): HTMLElement {
    const place = [s.title ? s.engineName : null, s.cwd ? folderName(s.cwd) : null, s.host, s.count > 1 ? `${s.count} windows` : null].filter(Boolean).join(", ");
    const when = s.state === "ended" && s.lastActivity ? `${ago(s.lastActivity)} ago` : STATE_TEXT[s.state];
    return h(
      "li",
      {},
      h(
        "button.agent",
        { type: "button", "aria-haspopup": "dialog", "data-external": s.id, onclick: () => this.open(s) },
        h(`span.dot.${s.state}`, { "aria-hidden": "true" }),
        h("span.who", {}, h("span.name", {}, s.title ?? s.engineName), h("span.role", {}, place)),
        h("span.state-text", {}, when),
      ),
    );
  }

  private open(s: ExternalSession): void {
    this.shown = s;
    byId("ew-title").textContent = s.title ?? s.engineName;
    const facts: Array<[string, string | null]> = [
      ["Program", s.engineName],
      ["Open in", s.host ? (s.count > 1 ? `${s.host} (${s.count} windows)` : s.host) : "Nowhere, it is closed"],
      ["Folder", s.cwd],
      ["State", STATE_TEXT[s.state]],
      ["Last activity", s.lastActivity ? `${ago(s.lastActivity)} ago` : null],
    ];
    replace(byId("ew-facts"), ...facts.flatMap(([k, v]) => (v ? [h("dt", {}, k), h("dd", {}, v)] : [])));
    const action = s.action ? ACTIONS[s.action] : null;
    byId("ew-explain").textContent = action ? action.explain(s) : (s.reason ?? "This session cannot be continued here.");
    // An attached terminal keeps the permissions it was started with.
    byId("ew-permissions-field").hidden = !action || s.action === "attach";
    byId<HTMLSelectElement>("ew-permissions").value = "supervised";
    this.submit.hidden = !action;
    this.submit.disabled = false;
    this.submit.textContent = action?.button ?? "";
    this.dialog.showModal();
  }

  private async adopt(): Promise<void> {
    const s = this.shown;
    if (!s?.action) return;
    const action = ACTIONS[s.action];
    this.submit.disabled = true;
    this.submit.textContent = "Opening...";
    try {
      const permissions = s.action === "attach" ? undefined : byId<HTMLSelectElement>("ew-permissions").value;
      const session = await api<SessionInfo>("POST", `/api/external/${encodeURIComponent(s.id)}/adopt`, { permissions });
      this.dialog.close();
      this.hooks.toast(action.done);
      this.hooks.adopted(session.agentId);
    } catch (err) {
      this.hooks.toast((err as Error).message, true);
      this.dialog.close();
    }
    void this.load();
  }
}
