/**
 * Desktop notifications when an agent needs you and the Orca Difflin tab is not in front: a new question or
 * approval in the gate queue, or a session that stopped on a prompt. Off until the person turns it on with the bell
 * button (browsers only grant the permission after a click), and remembered per browser.
 *
 * Entry point: {@link Notifier}.
 */
import type { Gate, OdEvent, SessionInfo } from "./api.js";
import { byId } from "./dom.js";

const KEY = "od.notify";

/** Owns the #notify-toggle button and shows notifications for events. */
export class Notifier {
  private readonly button = byId<HTMLButtonElement>("notify-toggle");
  private on = false;

  /**
   * @param deps.nameOf Display name of an agent id.
   * @param deps.open Brings the right view forward when a notification is clicked.
   * @param deps.toast Status line, used to explain a refused permission.
   */
  constructor(private readonly deps: { nameOf: (id: string) => string; open: (what: "gates" | { agentId: string }) => void; toast: (msg: string, error?: boolean) => void }) {
    if (!("Notification" in window)) {
      this.button.hidden = true;
      return;
    }
    this.on = localStorage.getItem(KEY) === "1" && Notification.permission === "granted";
    this.render();
    this.button.addEventListener("click", () => void this.toggle());
  }

  private render(): void {
    this.button.setAttribute("aria-pressed", String(this.on));
    const label = this.on ? "Notifications on: you are told when an agent needs you" : "Notify me when an agent needs me";
    this.button.setAttribute("aria-label", label);
    this.button.title = label;
  }

  private async toggle(): Promise<void> {
    if (this.on) {
      this.on = false;
    } else {
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") {
        this.deps.toast("The browser blocks notifications for this page. Allow them in the site settings, then try again.", true);
        return;
      }
      this.on = true;
      this.deps.toast("You will be notified when an agent needs you and this tab is in the background");
    }
    localStorage.setItem(KEY, this.on ? "1" : "0");
    this.render();
  }

  /** Shows a notification for the events that mean someone is waiting for you. */
  onEvent(e: OdEvent): void {
    if (!this.on || document.visibilityState === "visible" || Notification.permission !== "granted") return;
    if (e.type === "gate.created") {
      const g = e.gate as Gate;
      this.show(`${this.deps.nameOf(g.from)} needs you`, g.title, `gate-${g.id}`, () => this.deps.open("gates"));
    } else if (e.type === "session.state") {
      const s = e.session as SessionInfo;
      if (s.state !== "blocked") return;
      this.show(`${this.deps.nameOf(s.agentId)} is waiting for you`, s.message ?? "It stopped on a question in its terminal.", `blocked-${s.id}`, () => this.deps.open({ agentId: s.agentId }));
    }
  }

  private show(title: string, body: string, tag: string, onClick: () => void): void {
    // One notification per gate or session (tag), so a prompt that redraws does not stack up alerts.
    const n = new Notification(title, { body: body.slice(0, 200), tag });
    n.addEventListener("click", () => {
      window.focus();
      onClick();
      n.close();
    });
  }
}
