/**
 * Changes panel: shows a workspace's diff against its base and lets the human attach notes to lines, then send
 * them to the agent that owns the workspace as one review message (PRD F-WS-4).
 */
import { api, type DiffFile, type Workspace } from "./api.js";
import { byId, h, replace } from "./dom.js";

interface Note {
  file: string;
  line: number;
  text: string;
}

/** Owns the workspace picker, the rendered diff and the pending notes. */
export class DiffView {
  private readonly select = byId<HTMLSelectElement>("ws-select");
  private readonly host = byId("diff");
  private readonly sendBtn = byId<HTMLButtonElement>("send-notes");
  private readonly count = byId("notes-count");
  private notes = new Map<string, Note>();
  private workspaces: Workspace[] = [];

  /**
   * @param toast Shows a status or error message to the user.
   * @param onLoad Called with the workspace being shown (null for none), e.g. to load its ship state.
   */
  constructor(
    private readonly toast: (msg: string, error?: boolean) => void,
    private readonly onLoad: (workspaceId: string | null) => void = () => undefined,
  ) {
    this.select.addEventListener("change", () => void this.load());
    this.sendBtn.addEventListener("click", () => void this.send());
  }

  /** Updates the workspace list, keeping the current selection when it still exists. */
  setWorkspaces(list: Workspace[], preferId?: string | null): void {
    this.workspaces = list;
    const keep = preferId ?? this.select.value;
    replace(
      this.select,
      ...list.map((w) => h("option", { value: w.id }, w.kind === "worktree" ? `${w.id} (${w.branch ?? "worktree"})` : `${w.id} (project folder)`)),
    );
    if (list.length === 0) replace(this.select, h("option", { value: "" }, "No workspaces yet"));
    if (keep && list.some((w) => w.id === keep)) this.select.value = keep;
  }

  /** Loads and renders the diff of the selected workspace. */
  async load(): Promise<void> {
    const id = this.select.value;
    this.notes.clear();
    this.updateCount();
    this.onLoad(id || null);
    if (!id) {
      replace(this.host, h("p.empty", {}, "Start an agent and its workspace appears here with everything it changed."));
      return;
    }
    replace(this.host, h("p.empty", {}, "Loading changes..."));
    try {
      const files = await api<DiffFile[]>("GET", `/api/workspaces/${encodeURIComponent(id)}/diff`);
      this.render(files);
    } catch (err) {
      replace(this.host, h("p.empty", {}, `Could not load the diff: ${(err as Error).message}`));
    }
  }

  private render(files: DiffFile[]): void {
    if (files.length === 0) {
      replace(this.host, h("p.empty", {}, "No changes in this workspace yet."));
      return;
    }
    replace(this.host, ...files.map((f) => this.renderFile(f)));
  }

  private renderFile(f: DiffFile): HTMLElement {
    const section = h("section.diff-file", {}, h("h3", {}, `${f.path} (${f.status})`));
    if (f.binary) {
      section.append(h("p.empty", {}, "Binary or large file; not shown."));
      return section;
    }
    for (const hunk of f.hunks) {
      section.append(h("div.diff-line.ctx", { "aria-hidden": "true" }, h("span.no", {}), h("span.no", {}), h("span.muted", {}, hunk.header)));
      for (const line of hunk.lines) {
        const lineNo = line.newNo ?? line.oldNo ?? 0;
        const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
        const btn = h(
          `button.diff-line.${line.type}`,
          { type: "button", "aria-label": `Add a note on ${f.path} line ${lineNo}` },
          h("span.no", {}, line.oldNo ?? ""),
          h("span.no", {}, line.newNo ?? ""),
          h("span", {}, `${sign}${line.text}`),
        );
        btn.addEventListener("click", () => this.openNote(btn, f.path, lineNo));
        section.append(btn);
      }
    }
    return section;
  }

  private openNote(anchor: HTMLElement, file: string, line: number): void {
    const key = `${file}:${line}`;
    const next = anchor.nextElementSibling;
    if (next instanceof HTMLElement && next.classList.contains("note")) {
      next.querySelector("textarea")?.focus();
      return;
    }
    const area = h("textarea", { "aria-label": `Note for ${file} line ${line}`, maxlength: 4000, rows: 2 });
    area.value = this.notes.get(key)?.text ?? "";
    area.addEventListener("input", () => {
      const text = area.value.trim();
      if (text) this.notes.set(key, { file, line, text });
      else this.notes.delete(key);
      this.updateCount();
    });
    anchor.after(h("div.note", {}, area));
    area.focus();
  }

  private updateCount(): void {
    const n = this.notes.size;
    this.count.textContent = n === 0 ? "" : `${n} note${n === 1 ? "" : "s"}`;
    this.sendBtn.disabled = n === 0;
  }

  private async send(): Promise<void> {
    const id = this.select.value;
    if (!id || this.notes.size === 0) return;
    try {
      const res = await api<{ delivered: boolean; agentId: string | null }>("POST", `/api/workspaces/${encodeURIComponent(id)}/notes`, { notes: [...this.notes.values()] });
      this.toast(res.agentId ? `Notes sent to ${res.agentId}` : "Notes saved; no agent owns this workspace");
      this.notes.clear();
      this.updateCount();
      for (const n of this.host.querySelectorAll(".note")) n.remove();
    } catch (err) {
      this.toast((err as Error).message, true);
    }
  }

  /** The workspace list as last set (used to pick an agent's workspace). */
  get list(): Workspace[] {
    return this.workspaces;
  }
}
