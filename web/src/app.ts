/**
 * Orca Difflin web UI entry point. Loads daemon state, keeps it fresh from the event stream, and renders the
 * two lenses over the same objects: Orca (worker roster, terminal, changes, tasks) and Difflin (office floor,
 * team roster, mail, board). Switching the lens switches the daemon's mode, since mode and lens are one setting.
 */
import { api, Live, type AgentView, type Gate, type Mode, type OdEvent, type ServerMessage, type Status, type Task, type Workspace } from "./api.js";
import { renderBoard } from "./board.js";
import { DiffView } from "./diff.js";
import { byId, h, replace } from "./dom.js";
import { Floor } from "./floor.js";
import { renderGates } from "./gates.js";
import { addActivity, renderMail } from "./mail.js";
import { TerminalView } from "./terminal.js";

type Tab = "terminal" | "changes" | "board" | "mail" | "activity";

/** Words and panels per lens: the same objects, named the way each audience thinks about them. */
const LENS: Record<Mode, { roster: string; gates: string; tabs: Array<[Tab, string]>; groups: Record<AgentView["kind"], string> }> = {
  orca: {
    roster: "Workers",
    gates: "Needs you",
    tabs: [
      ["terminal", "Terminal"],
      ["changes", "Changes"],
      ["board", "Tasks"],
      ["activity", "Activity"],
    ],
    groups: { worker: "On tasks", member: "Standing agents", orchestrator: "Standing agents" },
  },
  difflin: {
    roster: "Team",
    gates: "In-tray",
    tabs: [
      ["terminal", "Terminal"],
      ["mail", "Mail"],
      ["board", "Board"],
      ["changes", "Changes"],
      ["activity", "Activity"],
    ],
    groups: { orchestrator: "Manager", member: "Team", worker: "Temps" },
  },
};

const STATE_TEXT: Record<string, string> = { starting: "starting", idle: "idle", working: "working", blocked: "needs you", exited: "stopped", offline: "offline" };

const root = document.documentElement;
const state = {
  mode: "orca" as Mode,
  status: null as Status | null,
  agents: [] as AgentView[],
  tasks: [] as Task[],
  gates: [] as Gate[],
  workspaces: [] as Workspace[],
  selected: null as string | null,
  tab: "terminal" as Tab,
};

const toastEl = byId("toast");
let toastTimer = 0;
/** Shows a short status line; errors stay longer and use the danger colour. */
function toast(msg: string, error = false): void {
  toastEl.textContent = msg;
  toastEl.classList.toggle("error", error);
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("show"), error ? 6000 : 2500);
}

const live = new Live(onServerMessage, (up) => {
  if (!up) toast("Lost the connection to the daemon. Reconnecting...", true);
  else void refresh();
});
const terminal = new TerminalView(byId("terminal"), live);
const diff = new DiffView(toast);
const floor = new Floor(byId<HTMLCanvasElement>("floor"), byId("floor-caption"), (id) => select(id));

// ------------------------------------------------------------------ theme and lens

function themeKey(mode: Mode): string {
  return `od-theme-${mode}`;
}

/** The office is a daytime place, the console a night one, unless the user picked otherwise. */
function themeFor(mode: Mode): "light" | "dark" {
  const saved = localStorage.getItem(themeKey(mode));
  if (saved === "light" || saved === "dark") return saved;
  return mode === "difflin" ? "light" : "dark";
}

function applyTheme(theme: "light" | "dark"): void {
  root.dataset.theme = theme;
  byId("theme-toggle").setAttribute("aria-label", theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
  terminal.retheme();
  renderFloor();
}

function applyLens(mode: Mode): void {
  state.mode = mode;
  root.dataset.lens = mode;
  for (const b of document.querySelectorAll<HTMLButtonElement>(".lens-switch [data-mode]")) {
    const on = b.dataset.mode === mode;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  const words = LENS[mode];
  byId("roster-title").textContent = words.roster;
  byId("gates-label").textContent = words.gates;
  byId("gates-title").textContent = mode === "difflin" ? "Your in-tray" : "Needs you";
  if (!words.tabs.some(([t]) => t === state.tab)) state.tab = "terminal";
  renderTabs();
  applyTheme(themeFor(mode));
  renderRoster();
}

async function switchLens(mode: Mode): Promise<void> {
  if (mode === state.mode) return;
  applyLens(mode);
  try {
    await api("PUT", "/api/mode", { mode });
    toast(mode === "difflin" ? "Difflin mode: the team works from one folder and asks before acting" : "Orca mode: each task gets its own worker and worktree");
  } catch (err) {
    toast((err as Error).message, true);
  }
}

// ------------------------------------------------------------------ tabs

function renderTabs(): void {
  const host = byId("tabs");
  const tabs = LENS[state.mode].tabs;
  replace(
    host,
    ...tabs.map(([id, label]) =>
      h(
        "button",
        {
          type: "button",
          role: "tab",
          id: `tab-${id}`,
          "aria-controls": `panel-${id}`,
          "aria-selected": String(id === state.tab),
          tabindex: id === state.tab ? 0 : -1,
          onclick: () => showTab(id),
        },
        label,
      ),
    ),
  );
  for (const panel of document.querySelectorAll<HTMLElement>(".work .panel")) {
    const id = panel.id.replace("panel-", "") as Tab;
    panel.hidden = id !== state.tab;
    const label = tabs.find(([t]) => t === id);
    if (label) panel.setAttribute("aria-labelledby", `tab-${id}`);
  }
}

function showTab(tab: Tab): void {
  state.tab = tab;
  renderTabs();
  byId(`tab-${tab}`).focus();
  if (tab === "changes") void diff.load();
  if (tab === "mail") void renderMail(byId("mail"), state.agents.filter((a) => a.kind !== "worker"), state.selected, toast);
  if (tab === "board") renderBoardPanel();
}

byId("tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const tabs = LENS[state.mode].tabs.map(([t]) => t);
  const i = tabs.indexOf(state.tab);
  const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
  showTab(next);
});

// ------------------------------------------------------------------ roster and selection

function renderRoster(): void {
  const host = byId("agent-list");
  const groups = LENS[state.mode].groups;
  const order: AgentView["kind"][] = state.mode === "orca" ? ["worker", "orchestrator", "member"] : ["orchestrator", "member", "worker"];
  const row = (a: AgentView): HTMLElement => {
    const st = a.session?.state ?? "offline";
    return h(
      "li",
      {},
      h(
        "button.agent",
        { type: "button", "aria-current": String(a.id === state.selected), onclick: () => select(a.id) },
        h(`span.dot.${st}`, { "aria-hidden": "true" }),
        h("span.who", {}, h("span.name", {}, a.name), h("span.role", {}, a.kind === "worker" && a.taskId ? `${a.role}, task ${a.taskId}` : a.role)),
        h("span.state-text", {}, STATE_TEXT[st] ?? st, a.unread > 0 ? h("span.mail-badge", { "aria-label": `${a.unread} unread` }, ` ${a.unread}`) : null),
      ),
    );
  };
  // One heading and one list per group (some groups share a label, e.g. Orca's standing agents).
  const sections: HTMLElement[] = [];
  const seen = new Set<string>();
  for (const kind of order) {
    const label = groups[kind];
    if (seen.has(label)) continue;
    seen.add(label);
    const members = order.filter((k) => groups[k] === label).flatMap((k) => state.agents.filter((x) => x.kind === k));
    if (members.length === 0) continue;
    sections.push(h("section.roster-group", {}, h("h3", {}, label), h("ul.agent-list", {}, ...members.map(row))));
  }
  if (sections.length === 0) sections.push(h("p.empty", {}, state.mode === "orca" ? "No workers yet. Create a task and start it." : "No team members configured."));
  replace(host, ...sections);
}

function selectedAgent(): AgentView | undefined {
  return state.agents.find((a) => a.id === state.selected);
}

/** Display name for an agent id; "human" and "system" stay as they are. */
function nameOf(id: string): string {
  return state.agents.find((a) => a.id === id)?.name ?? id;
}

function select(id: string): void {
  state.selected = id;
  renderRoster();
  renderSelection();
  renderFloor();
  const ws = state.workspaces.find((w) => w.owner === id);
  if (ws) diff.setWorkspaces(state.workspaces, ws.id);
  if (state.tab === "mail") void renderMail(byId("mail"), state.agents.filter((a) => a.kind !== "worker"), id, toast);
  if (state.tab !== "terminal" && state.tab !== "mail") showTab("terminal");
}

function renderSelection(): void {
  const a = selectedAgent();
  const session = a?.session ?? null;
  const liveSession = session && session.state !== "exited" ? session : null;
  byId("term-title").textContent = a
    ? `${a.name}, ${a.role}${liveSession ? ` on ${liveSession.engineId}, ${STATE_TEXT[liveSession.state]}` : ", not running"}`
    : "Select an agent to see its terminal";
  byId<HTMLButtonElement>("term-start").hidden = !a || liveSession !== null;
  byId<HTMLButtonElement>("term-interrupt").disabled = !liveSession;
  byId<HTMLButtonElement>("term-stop").disabled = !liveSession;
  byId<HTMLInputElement>("prompt-input").disabled = !liveSession;
  byId<HTMLButtonElement>("prompt-send").disabled = !liveSession;
  terminal.show(liveSession);
}

byId("term-start").addEventListener("click", () => {
  const a = selectedAgent();
  if (!a) return;
  void api("POST", `/api/agents/${encodeURIComponent(a.id)}/start`, {})
    .then(() => {
      toast(`${a.name} is starting`);
      return refresh();
    })
    .catch((err: Error) => toast(err.message, true));
});

function sessionAction(action: "interrupt" | "stop", done: string): void {
  const s = selectedAgent()?.session;
  if (!s) return;
  void api("POST", `/api/sessions/${s.id}/${action}`)
    .then(() => toast(done))
    .catch((err: Error) => toast(err.message, true));
}
byId("term-interrupt").addEventListener("click", () => sessionAction("interrupt", "Interrupt sent"));
byId("term-stop").addEventListener("click", () => sessionAction("stop", "Agent stopped"));

byId<HTMLFormElement>("prompt-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = byId<HTMLInputElement>("prompt-input");
  const s = selectedAgent()?.session;
  const text = input.value.trim();
  if (!s || !text) return;
  void api("POST", `/api/sessions/${s.id}/prompt`, { text })
    .then(() => {
      input.value = "";
      toast("Prompt queued; it is typed in when the agent is ready");
    })
    .catch((err: Error) => toast(err.message, true));
});

// ------------------------------------------------------------------ board, floor, gates

function renderBoardPanel(): void {
  renderBoard(byId("board"), state.tasks, state.agents, { toast, selectAgent: select, openGates, refresh: () => void refresh() });
}

function renderFloor(): void {
  const open = state.tasks.filter((t) => t.status !== "done" && t.status !== "failed").length;
  floor.update(state.agents, open, state.selected, root.dataset.theme === "dark");
}

function renderGateCount(): void {
  const n = state.gates.length;
  byId("gates-count").textContent = String(n);
  byId("open-gates").classList.toggle("has-items", n > 0);
  byId("open-gates").setAttribute("aria-label", `${LENS[state.mode].gates}: ${n} waiting`);
}

const gatesDialog = byId<HTMLDialogElement>("gates-dialog");
function openGates(): void {
  renderGates(byId("gates"), state.gates, onGateAnswered, nameOf);
  if (!gatesDialog.open) gatesDialog.showModal();
}
function onGateAnswered(error?: string): void {
  if (error) toast(error, true);
  else toast("Answer sent");
  void refresh().then(() => {
    renderGates(byId("gates"), state.gates, onGateAnswered, nameOf);
    if (state.gates.length === 0) gatesDialog.close();
  });
}
byId("open-gates").addEventListener("click", openGates);

for (const dlg of document.querySelectorAll<HTMLDialogElement>("dialog")) {
  dlg.querySelector("[data-close]")?.addEventListener("click", () => dlg.close());
}

// ------------------------------------------------------------------ new task

const taskDialog = byId<HTMLDialogElement>("task-dialog");
byId("new-task").addEventListener("click", () => {
  const assignee = byId<HTMLSelectElement>("t-assignee");
  const auto = state.mode === "orca" ? "A new worker (own worktree)" : "The manager decides";
  replace(
    assignee,
    h("option", { value: "" }, auto),
    ...state.agents.filter((a) => a.kind !== "worker").map((a) => h("option", { value: a.id }, `${a.name} (${a.role})`)),
  );
  byId<HTMLFormElement>("task-form").reset();
  taskDialog.showModal();
  byId("t-title").focus();
});

byId<HTMLFormElement>("task-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const submitter = (e as SubmitEvent).submitter as HTMLButtonElement | null;
  const dispatch = submitter?.value === "dispatch";
  const title = byId<HTMLInputElement>("t-title").value.trim();
  if (!title) return;
  const criteria = byId<HTMLTextAreaElement>("t-criteria")
    .value.split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const body = {
    title,
    body: byId<HTMLTextAreaElement>("t-body").value,
    assignee: byId<HTMLSelectElement>("t-assignee").value || null,
    criteria,
  };
  void (async () => {
    try {
      const task = await api<Task>("POST", "/api/tasks", body);
      if (dispatch) await api("POST", `/api/tasks/${task.id}/dispatch`, {});
      taskDialog.close();
      toast(dispatch ? `Task ${task.id} started` : `Task ${task.id} created`);
      await refresh();
    } catch (err) {
      toast((err as Error).message, true);
    }
  })();
});

// ------------------------------------------------------------------ data

let refreshing: Promise<void> | null = null;
let again = false;

/** Reloads everything the views need. Overlapping calls collapse into one extra run. */
async function refresh(): Promise<void> {
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const [status, agents, tasks, gates, workspaces] = await Promise.all([
        api<Status>("GET", "/api/status"),
        api<AgentView[]>("GET", "/api/agents"),
        api<Task[]>("GET", "/api/tasks"),
        api<Gate[]>("GET", "/api/gates?status=open"),
        api<Workspace[]>("GET", "/api/workspaces"),
      ]);
      Object.assign(state, { status, agents, tasks, gates, workspaces });
      byId("project-name").textContent = status.project;
      if (status.mode !== state.mode) applyLens(status.mode);
      if (state.selected && !agents.some((a) => a.id === state.selected)) state.selected = null;
      if (!state.selected && agents.length > 0) state.selected = (agents.find((a) => a.session && a.session.state !== "exited") ?? agents[0]!).id;
      diff.setWorkspaces(workspaces);
      renderRoster();
      renderSelection();
      renderGateCount();
      renderFloor();
      if (state.tab === "board") renderBoardPanel();
    } catch (err) {
      toast(`Could not load state: ${(err as Error).message}`, true);
    } finally {
      refreshing = null;
    }
    if (again) {
      again = false;
      await refresh();
    }
  })();
  return refreshing;
}

let refreshTimer = 0;
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => void refresh(), 150);
}

function onServerMessage(m: ServerMessage): void {
  switch (m.type) {
    case "hello":
      if (m.status.mode !== state.mode) applyLens(m.status.mode);
      break;
    case "output":
      terminal.write(m.sessionId, m.data);
      break;
    case "scrollback":
      terminal.write(m.sessionId, m.data, true);
      break;
    case "event":
      onEvent(m.event);
      break;
    case "error":
      toast(m.error, true);
      break;
  }
}

function onEvent(e: OdEvent): void {
  addActivity(byId("activity"), [e]);
  if (e.type === "gate.created") {
    const g = e.gate as Gate;
    toast(`${g.from} needs you: ${g.title}`);
  }
  if (/^(session|task|gate|message|workspace|config|inbox)\./.test(e.type)) scheduleRefresh();
}

// ------------------------------------------------------------------ boot

for (const b of document.querySelectorAll<HTMLButtonElement>(".lens-switch [data-mode]")) {
  b.addEventListener("click", () => void switchLens(b.dataset.mode as Mode));
  b.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const next: Mode = state.mode === "orca" ? "difflin" : "orca";
      void switchLens(next).then(() => document.querySelector<HTMLButtonElement>(`.lens-switch [data-mode="${next}"]`)?.focus());
    }
  });
}

byId("theme-toggle").addEventListener("click", () => {
  const next = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem(themeKey(state.mode), next);
  applyTheme(next);
});

applyLens(state.mode);
void (async () => {
  await refresh();
  try {
    addActivity(byId("activity"), await api<OdEvent[]>("GET", "/api/events?limit=100"));
  } catch (err) {
    toast(`Could not load activity: ${(err as Error).message}`, true);
  }
})();
