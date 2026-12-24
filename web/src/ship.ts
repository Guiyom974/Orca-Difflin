/**
 * Ship bar of the Changes panel: says where a workspace's work stands and offers the next step (commit it, merge
 * it into the project's branch, or push it and open a pull request). Merging and opening a pull request are asked
 * for in a dialog that says what will happen, because both change things outside the workspace.
 *
 * Entry point: {@link ShipBar}.
 */
import { api, type ShipAction, type ShipStatus } from "./api.js";
import { byId, h, replace } from "./dom.js";

type Confirmable = "merge" | "pr";

/** Owns #ship-bar and #ship-dialog. */
export class ShipBar {
  private readonly bar = byId("ship-bar");
  private readonly stateLine = byId("ship-state");
  private readonly reasons = byId("ship-reasons");
  private readonly form = byId<HTMLFormElement>("ship-commit");
  private readonly message = byId<HTMLInputElement>("ship-message");
  private readonly commitBtn = byId<HTMLButtonElement>("ship-commit-btn");
  private readonly mergeBtn = byId<HTMLButtonElement>("ship-merge");
  private readonly prBtn = byId<HTMLButtonElement>("ship-pr");
  private readonly dialog = byId<HTMLDialogElement>("ship-dialog");
  private readonly result = byId("ship-result");
  private status: ShipStatus | null = null;
  private shownId: string | null = null;
  /** Increases with every load; a response for an older load is dropped so it cannot paint stale state. */
  private loadSeq = 0;
  private busy = false;

  /**
   * @param deps.toast Status or error line.
   * @param deps.merged Called after a merge, so the diff reloads.
   * @param deps.defaultMessage Suggested commit message for a workspace (its task title).
   */
  constructor(private readonly deps: { toast: (msg: string, error?: boolean) => void; merged: () => void; defaultMessage: (workspaceId: string) => string }) {
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.commit();
    });
    this.mergeBtn.addEventListener("click", () => this.confirm("merge"));
    this.prBtn.addEventListener("click", () => this.confirm("pr"));
    this.dialog.addEventListener("close", () => {
      const v = this.dialog.returnValue;
      if (v === "merge" || v === "pr") void this.run(v);
    });
  }

  /** Loads the state of a workspace (or hides the bar when there is none). */
  async load(workspaceId: string | null): Promise<void> {
    const seq = ++this.loadSeq;
    if (workspaceId !== this.shownId) {
      // Another workspace: its own suggested message, and no pull request link from the previous one.
      this.shownId = workspaceId;
      this.message.value = workspaceId ? this.deps.defaultMessage(workspaceId) : "";
      replace(this.result);
    }
    if (!workspaceId) {
      this.status = null;
      this.bar.hidden = true;
      return;
    }
    try {
      const st = await api<ShipStatus>("GET", `/api/workspaces/${encodeURIComponent(workspaceId)}/ship`);
      if (seq !== this.loadSeq) return;
      this.status = st;
      this.render(st);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.status = null;
      this.bar.hidden = false;
      this.stateLine.textContent = `Could not read the git state: ${(err as Error).message}`;
      replace(this.reasons);
      this.setEnabled(false);
    }
  }

  private render(st: ShipStatus): void {
    this.bar.hidden = false;
    const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
    this.stateLine.textContent =
      st.kind === "folder"
        ? `Project folder: ${plural(st.uncommitted, "file")} not committed.`
        : `Branch ${st.branch}: ${plural(st.ahead, "commit")} not in ${st.target ?? "the project branch"}, ${plural(st.uncommitted, "file")} not committed.`;
    this.mergeBtn.textContent = st.target ? `Merge into ${st.target}` : "Merge";
    this.mergeBtn.hidden = st.kind === "folder";
    this.prBtn.hidden = st.kind === "folder";
    const why = (name: string, a: ShipAction) => (!a.ok && a.reason ? h("li", {}, `${name}: ${a.reason}`) : null);
    // Only the reasons that explain a disabled button the user can see.
    replace(this.reasons, why("Commit", st.commit), st.kind === "worktree" ? why("Merge", st.merge) : null, st.kind === "worktree" ? why("Pull request", st.pr) : null);
    this.setEnabled(true);
  }

  private setEnabled(on: boolean): void {
    const st = this.status;
    this.commitBtn.disabled = !on || this.busy || !st?.commit.ok;
    this.message.disabled = !on || this.busy || !st?.commit.ok;
    this.mergeBtn.disabled = !on || this.busy || !st?.merge.ok;
    this.prBtn.disabled = !on || this.busy || !st?.pr.ok;
  }

  private async commit(): Promise<void> {
    const st = this.status;
    const message = this.message.value.trim();
    if (!st || !message) return;
    await this.guard(async () => {
      await api("POST", `/api/workspaces/${encodeURIComponent(st.workspaceId)}/commit`, { message });
      this.deps.toast("Committed");
    });
  }

  private confirm(action: Confirmable): void {
    const st = this.status;
    if (!st) return;
    const target = st.target ?? "the project branch";
    const title = action === "merge" ? `Merge ${st.branch} into ${target}?` : `Push ${st.branch} and open a pull request?`;
    const text =
      action === "merge"
        ? `This adds a merge commit to ${target} in your project folder. If the two branches conflict, nothing is changed and you are told which files.`
        : `This pushes ${st.branch} to the origin remote and opens a pull request into ${target} on GitHub with your gh login. Everyone who can see the repository can see it.`;
    byId("ship-dialog-title").textContent = title;
    byId("ship-dialog-text").textContent = text;
    const ok = byId<HTMLButtonElement>("ship-dialog-ok");
    ok.value = action;
    ok.textContent = action === "merge" ? "Merge" : "Push and open pull request";
    this.dialog.returnValue = "";
    this.dialog.showModal();
    ok.focus();
  }

  private async run(action: Confirmable): Promise<void> {
    const st = this.status;
    if (!st) return;
    const path = `/api/workspaces/${encodeURIComponent(st.workspaceId)}/${action}`;
    await this.guard(async () => {
      if (action === "merge") {
        const r = await api<{ into: string }>("POST", path, {});
        this.deps.toast(`Merged into ${r.into}`);
        // The diff now starts after the merged work; nothing else changes it (a commit keeps the same diff).
        this.deps.merged();
      } else {
        const r = await api<{ url: string; existed: boolean }>("POST", path, {});
        const label = r.existed ? "Pull request already open" : "Pull request opened";
        this.deps.toast(label);
        // A link, not window.open: after an await the browser treats a new window as a popup and blocks it.
        const safe = /^https:\/\//.test(r.url) ? r.url : null;
        replace(this.result, `${label}: `, safe ? h("a", { href: safe, target: "_blank", rel: "noopener noreferrer" }, safe) : r.url);
      }
    });
  }

  /** Runs one action at a time, then reloads the state whatever the outcome. */
  private async guard(fn: () => Promise<void>): Promise<void> {
    if (this.busy || !this.status) return;
    const id = this.status.workspaceId;
    this.busy = true;
    this.setEnabled(true);
    try {
      await fn();
    } catch (err) {
      this.deps.toast((err as Error).message, true);
    } finally {
      this.busy = false;
      await this.load(id);
    }
  }
}
