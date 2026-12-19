/**
 * The Difflin office floor: a 320x176 pixel-art canvas where every agent is a small figure. Figures sit at
 * their desk when idle, walk to a station when their session uses a matching tool (records shelf for reading,
 * terminal rack for shell commands, web window for fetching, tool corner for anything else, task board for
 * planning), raise a bubble when blocked and show an envelope for unread mail. The orchestrator works in the
 * glass office. All art is drawn here from rectangles; no external sprites.
 *
 * The canvas is decorative for assistive tech: the caption under it carries the same information as text.
 */
import type { AgentView } from "./api.js";

const W = 320;
const H = 176;
const WALL = 30;

type StationId = "shelf" | "terminal" | "portal" | "tools" | "board" | "mailbox";

interface Station {
  id: StationId;
  label: string;
  x: number;
}

const STATIONS: Station[] = [
  { id: "shelf", label: "records shelf", x: 10 },
  { id: "terminal", label: "terminal rack", x: 60 },
  { id: "portal", label: "web window", x: 108 },
  { id: "tools", label: "tool corner", x: 158 },
  { id: "board", label: "task board", x: 208 },
  { id: "mailbox", label: "mailbox", x: 262 },
];

/**
 * Maps a tool name reported by the agent's hooks to the station it walks to. Editing happens at the desk (null).
 * @param tool Tool name such as Read, Bash or mcp__server__tool.
 */
export function stationFor(tool: string | null): StationId | null {
  if (!tool) return null;
  if (/^(Read|Grep|Glob|LS|NotebookRead)$/.test(tool)) return "shelf";
  if (/^(Bash|BashOutput|KillShell|PowerShell)$/.test(tool)) return "terminal";
  if (/^(WebFetch|WebSearch)$/.test(tool)) return "portal";
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return null;
  if (/^(TodoWrite|Task|Agent|TaskCreate|TaskUpdate)$/.test(tool)) return "board";
  return "tools";
}

interface Palette {
  wall: string;
  wallTrim: string;
  floorA: string;
  floorB: string;
  office: string;
  glass: string;
  desk: string;
  deskFront: string;
  screenOff: string;
  screenOn: string;
  ink: string;
  paper: string;
  highlight: string;
  wood: string;
}

const DAY: Palette = {
  wall: "#c9d1d6",
  wallTrim: "#1e2a33",
  floorA: "#b7bfb0",
  floorB: "#adb5a6",
  office: "#cfc9b8",
  glass: "#5f7f8f",
  desk: "#c8a676",
  deskFront: "#8f6d45",
  screenOff: "#2a333a",
  screenOn: "#7fd0c0",
  ink: "#1e2a33",
  paper: "#f5f6f7",
  highlight: "#f2e35b",
  wood: "#7a5a3a",
};

const NIGHT: Palette = {
  wall: "#2f3a44",
  wallTrim: "#0b0f12",
  floorA: "#27313a",
  floorB: "#232c34",
  office: "#2e3640",
  glass: "#7fa3b5",
  desk: "#6b5a44",
  deskFront: "#4a3d2e",
  screenOff: "#12181d",
  screenOn: "#8be0cf",
  ink: "#0b0f12",
  paper: "#dfe5e9",
  highlight: "#f2e35b",
  wood: "#4d3a27",
};

const SKIN = ["#f1c9a5", "#e0ac84", "#c68a5e", "#8d5a3b", "#5e3b26"];
const HAIR = ["#2b211b", "#5a3a22", "#a8743a", "#d8c07a", "#7d7d86", "#9b3d2f"];
const SHIRT = ["#3d6f9e", "#a8553b", "#4b8a5b", "#7a5aa0", "#c28a2b", "#2f7f86", "#8e4a6e", "#5d6b78"];

/** Small stable hash so an agent keeps its look across reloads. */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

interface Figure {
  id: string;
  x: number;
  y: number;
  path: Array<{ x: number; y: number }>;
  look: { skin: string; hair: string; shirt: string };
}

interface Seat {
  deskX: number;
  deskY: number;
  feetX: number;
  feetY: number;
}

const DESK_ROWS = [66, 118];
const DESK_COLS = [14, 70, 126, 182];
const AISLES = [52, 104, 162];
const OFFICE = { x: 236, y: 100, w: 80, h: 72 };

function seatAt(i: number): Seat {
  if (i < 8) {
    const deskX = DESK_COLS[i % 4]!;
    const deskY = DESK_ROWS[Math.floor(i / 4)]!;
    return { deskX, deskY, feetX: deskX + 28, feetY: deskY + 6 };
  }
  // More agents than desks: they wait in the bottom corridor.
  const n = i - 8;
  return { deskX: -1, deskY: -1, feetX: 14 + (n % 10) * 20, feetY: 168 };
}

const MANAGER_SEAT: Seat = { deskX: OFFICE.x + 18, deskY: OFFICE.y + 32, feetX: OFFICE.x + 46, feetY: OFFICE.y + 38 };

/** Canvas renderer and animation loop for the office floor. */
export class Floor {
  private readonly ctx: CanvasRenderingContext2D;
  private agents: AgentView[] = [];
  private openTasks = 0;
  private selected: string | null = null;
  private readonly figures = new Map<string, Figure>();
  private readonly reduced = matchMedia("(prefers-reduced-motion: reduce)");
  private night = false;
  private last = 0;
  private clock = 0;

  /**
   * @param canvas The 320x176 canvas.
   * @param caption Text alternative updated with every change.
   * @param onSelect Called with the agent id when a figure is clicked.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly caption: HTMLElement,
    onSelect: (agentId: string) => void,
  ) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas is not available");
    this.ctx = ctx;
    canvas.addEventListener("click", (e) => {
      const hit = this.hitTest(e);
      if (hit) onSelect(hit);
    });
    requestAnimationFrame((t) => this.frame(t));
  }

  /**
   * Replaces the scene state.
   * @param agents All agents with live sessions.
   * @param openTasks Number of unfinished tasks (pinned notes on the board).
   * @param selected Selected agent id.
   * @param night True for the dark theme.
   */
  update(agents: AgentView[], openTasks: number, selected: string | null, night: boolean): void {
    this.agents = agents;
    this.openTasks = openTasks;
    this.selected = selected;
    this.night = night;
    const live = new Set(agents.map((a) => a.id));
    for (const id of this.figures.keys()) if (!live.has(id)) this.figures.delete(id);
    const members = agents.filter((a) => a.kind !== "orchestrator");
    for (const a of agents) {
      const target = this.targetFor(a, members.indexOf(a));
      let f = this.figures.get(a.id);
      if (!f) {
        const r = hash(a.id);
        f = {
          id: a.id,
          x: target.x,
          y: target.y,
          path: [],
          look: { skin: SKIN[r % SKIN.length]!, hair: HAIR[(r >>> 4) % HAIR.length]!, shirt: SHIRT[(r >>> 9) % SHIRT.length]! },
        };
        this.figures.set(a.id, f);
      }
      this.route(f, target);
    }
    this.updateCaption(members);
  }

  private seatFor(a: AgentView, index: number): Seat {
    return a.kind === "orchestrator" ? MANAGER_SEAT : seatAt(Math.max(0, index));
  }

  private targetFor(a: AgentView, index: number): { x: number; y: number; station: Station | null } {
    const seat = this.seatFor(a, index);
    const s = a.session;
    const stationId = s && s.state === "working" ? stationFor(s.tool) : null;
    const station = stationId && a.kind !== "orchestrator" ? (STATIONS.find((st) => st.id === stationId) ?? null) : null;
    if (station) {
      // Several figures at one station stand side by side.
      const offset = (hash(a.id) % 3) * 6 - 6;
      return { x: station.x + 12 + offset, y: WALL + 14, station };
    }
    return { x: seat.feetX, y: seat.feetY, station: null };
  }

  private route(f: Figure, t: { x: number; y: number }): void {
    const end = f.path.length > 0 ? f.path[f.path.length - 1]! : { x: f.x, y: f.y };
    if (end.x === t.x && end.y === t.y) return;
    if (this.reduced.matches) {
      f.x = t.x;
      f.y = t.y;
      f.path = [];
      return;
    }
    // Walk along the nearest corridor so figures do not cut diagonally through desks.
    const aisle = AISLES.reduce((best, y) => (Math.abs(y - f.y) < Math.abs(best - f.y) ? y : best), AISLES[0]!);
    f.path = Math.abs(f.x - t.x) < 2 ? [{ x: t.x, y: t.y }] : [{ x: f.x, y: aisle }, { x: t.x, y: aisle }, { x: t.x, y: t.y }];
  }

  private frame(t: number): void {
    const dt = Math.min(0.1, (t - (this.last || t)) / 1000);
    this.last = t;
    this.clock += dt;
    if (!document.hidden && this.canvas.offsetParent !== null) {
      this.step(dt);
      this.draw();
    }
    requestAnimationFrame((n) => this.frame(n));
  }

  private step(dt: number): void {
    const speed = 48;
    for (const f of this.figures.values()) {
      let budget = speed * dt;
      while (budget > 0 && f.path.length > 0) {
        const p = f.path[0]!;
        const dx = p.x - f.x;
        const dy = p.y - f.y;
        const dist = Math.hypot(dx, dy);
        if (dist <= budget) {
          f.x = p.x;
          f.y = p.y;
          f.path.shift();
          budget -= dist;
        } else {
          f.x += (dx / dist) * budget;
          f.y += (dy / dist) * budget;
          budget = 0;
        }
      }
    }
  }

  private draw(): void {
    const c = this.ctx;
    const p = this.night ? NIGHT : DAY;
    c.imageSmoothingEnabled = false;
    // Floor tiles.
    for (let y = WALL; y < H; y += 16) for (let x = 0; x < W; x += 16) this.rect(x, y, 16, 16, ((x + y) / 16) % 2 === 0 ? p.floorA : p.floorB);
    this.rect(OFFICE.x, OFFICE.y, OFFICE.w, OFFICE.h, p.office);
    // Wall and trim.
    this.rect(0, 0, W, WALL, p.wall);
    this.rect(0, WALL - 2, W, 2, p.wallTrim);
    for (const st of STATIONS) this.drawStation(st, p);
    this.drawPlant(226, 70, p);

    // Depth-sorted scene: desks and figures by their bottom edge, so desks hide seated legs.
    const items: Array<{ z: number; draw: () => void }> = [];
    const members = this.agents.filter((a) => a.kind !== "orchestrator");
    for (let i = 0; i < 8; i++) {
      const seat = seatAt(i);
      const owner = members[i];
      items.push({ z: seat.deskY + 14, draw: () => this.drawDesk(seat, p, owner) });
    }
    const mgr = this.agents.find((a) => a.kind === "orchestrator");
    items.push({ z: MANAGER_SEAT.deskY + 14, draw: () => this.drawDesk(MANAGER_SEAT, p, mgr) });
    for (const a of this.agents) {
      const f = this.figures.get(a.id);
      if (!f || !a.session || a.session.state === "exited") continue;
      items.push({ z: f.y, draw: () => this.drawFigure(f, a, p) });
    }
    items.sort((x, y) => x.z - y.z);
    for (const it of items) it.draw();

    // Glass office walls on top, with a door gap facing the floor.
    c.globalAlpha = 0.85;
    this.rect(OFFICE.x, OFFICE.y, OFFICE.w, 2, p.glass);
    this.rect(OFFICE.x, OFFICE.y, 2, 40, p.glass);
    this.rect(OFFICE.x, OFFICE.y + 56, 2, OFFICE.h - 56, p.glass);
    c.globalAlpha = 1;
  }

  private rect(x: number, y: number, w: number, h: number, color: string): void {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(Math.round(x), Math.round(y), w, h);
  }

  private drawStation(st: Station, p: Palette): void {
    const x = st.x;
    const blink = !this.reduced.matches && Math.floor(this.clock * 2) % 2 === 0;
    switch (st.id) {
      case "shelf": {
        this.rect(x, 4, 26, 24, p.wood);
        for (let row = 0; row < 3; row++) {
          this.rect(x + 2, 6 + row * 7, 22, 6, p.wallTrim);
          for (let b = 0; b < 6; b++) this.rect(x + 3 + b * 3 + (row % 2), 7 + row * 7, 2, 5, SHIRT[(b + row * 2) % SHIRT.length]!);
        }
        break;
      }
      case "terminal": {
        this.rect(x + 3, 3, 20, 25, "#39424a");
        for (let i = 0; i < 4; i++) {
          this.rect(x + 5, 6 + i * 5, 16, 3, "#232a30");
          this.rect(x + 18, 7 + i * 5, 2, 1, (i + (blink ? 1 : 0)) % 2 === 0 ? "#7fd07f" : "#2f5a35");
        }
        break;
      }
      case "portal": {
        this.rect(x, 5, 28, 20, p.wallTrim);
        this.rect(x + 2, 7, 24, 16, this.night ? "#24365a" : "#8fc4e6");
        this.rect(x + 6, 11, 8, 3, p.paper);
        this.rect(x + 9, 9, 6, 2, p.paper);
        this.rect(x + 16, 17, 7, 2, p.paper);
        this.rect(x + 13, 7, 2, 16, p.wallTrim);
        break;
      }
      case "tools": {
        this.rect(x, 6, 28, 19, "#d7c49a");
        for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) this.rect(x + 3 + i * 7, 8 + j * 6, 1, 1, "#a08a5c");
        this.rect(x + 4, 9, 2, 12, "#5d6b78");
        this.rect(x + 2, 9, 6, 3, "#5d6b78");
        this.rect(x + 13, 10, 2, 11, p.wood);
        this.rect(x + 11, 9, 6, 2, "#9aa3ab");
        this.rect(x + 21, 9, 3, 12, "#a8553b");
        break;
      }
      case "board": {
        this.rect(x, 5, 30, 21, p.wood);
        this.rect(x + 2, 7, 26, 17, "#c9a26b");
        const notes = Math.min(this.openTasks, 9);
        for (let i = 0; i < notes; i++) {
          this.rect(x + 4 + (i % 3) * 8, 9 + Math.floor(i / 3) * 5, 6, 4, i % 2 === 0 ? p.paper : p.highlight);
          this.rect(x + 6 + (i % 3) * 8, 9 + Math.floor(i / 3) * 5, 1, 1, "#b8372f");
        }
        break;
      }
      case "mailbox": {
        this.rect(x, 6, 26, 21, p.wood);
        const unread = this.agents.reduce((n, a) => n + a.unread, 0);
        let shown = Math.min(unread, 9);
        for (let row = 0; row < 3; row++) {
          for (let col = 0; col < 3; col++) {
            this.rect(x + 2 + col * 8, 8 + row * 6, 6, 5, p.wallTrim);
            if (shown > 0) {
              this.rect(x + 3 + col * 8, 10 + row * 6, 4, 3, p.paper);
              shown--;
            }
          }
        }
        break;
      }
    }
  }

  private drawPlant(x: number, y: number, p: Palette): void {
    this.rect(x - 3, y, 7, 6, p.deskFront);
    this.rect(x - 5, y - 8, 4, 8, "#3f7a4a");
    this.rect(x + 1, y - 10, 4, 10, "#4b8a5b");
    this.rect(x - 2, y - 13, 4, 6, "#5c9e68");
  }

  private drawDesk(seat: Seat, p: Palette, owner: AgentView | undefined): void {
    if (seat.deskX < 0) return;
    const { deskX: x, deskY: y } = seat;
    const working = owner?.session?.state === "working";
    // Monitor on the left so the seated figure's face stays visible.
    this.rect(x + 3, y - 9, 12, 9, p.wallTrim);
    this.rect(x + 4, y - 8, 10, 6, working ? p.screenOn : p.screenOff);
    this.rect(x + 8, y - 1, 2, 2, p.wallTrim);
    this.rect(x, y, 40, 4, p.desk);
    this.rect(x, y + 4, 40, 10, p.deskFront);
    this.rect(x + 2, y + 4, 36, 1, p.desk);
  }

  private drawFigure(f: Figure, a: AgentView, p: Palette): void {
    const state = a.session?.state;
    const moving = f.path.length > 0;
    const bob = !this.reduced.matches && (moving || state === "working") ? Math.floor(this.clock * (moving ? 8 : 3)) % 2 : 0;
    const x = Math.round(f.x) - 4;
    const y = Math.round(f.y) - 16 - bob;
    const c = this.ctx;
    if (state === "starting") c.globalAlpha = 0.5;
    if (a.id === this.selected) {
      this.rect(x - 2, Math.round(f.y) - 1, 12, 2, p.highlight);
    }
    // Legs, body, arms, head, hair.
    this.rect(x + 1, y + 12, 2, 4, p.ink);
    this.rect(x + 5, y + 12, 2, 4, p.ink);
    this.rect(x, y + 6, 8, 7, f.look.shirt);
    this.rect(x - 1, y + 7, 1, 5, f.look.skin);
    this.rect(x + 8, y + 7, 1, 5, f.look.skin);
    if (a.kind === "orchestrator") this.rect(x + 3, y + 6, 2, 5, p.ink);
    this.rect(x + 1, y + 1, 6, 5, f.look.skin);
    this.rect(x + 1, y, 6, 2, f.look.hair);
    this.rect(x, y + 1, 1, 3, f.look.hair);
    this.rect(x + 2, y + 3, 1, 1, p.ink);
    this.rect(x + 5, y + 3, 1, 1, p.ink);
    c.globalAlpha = 1;

    if (state === "blocked") {
      // Speech bubble with an exclamation mark: this agent is waiting for the human.
      this.rect(x + 7, y - 10, 9, 9, p.ink);
      this.rect(x + 8, y - 9, 7, 7, p.highlight);
      this.rect(x + 11, y - 8, 1, 3, p.ink);
      this.rect(x + 11, y - 4, 1, 1, p.ink);
      this.rect(x + 8, y - 2, 2, 2, p.ink);
    } else if (state === "working" && !moving) {
      const dots = this.reduced.matches ? 3 : 1 + (Math.floor(this.clock * 3) % 3);
      for (let i = 0; i < dots; i++) this.rect(x + 9 + i * 2, y - 2, 1, 1, p.ink);
    }
    if (a.unread > 0) {
      this.rect(x - 7, y - 6, 7, 5, p.ink);
      this.rect(x - 6, y - 5, 5, 3, p.paper);
      this.rect(x - 5, y - 4, 1, 1, p.ink);
      this.rect(x - 3, y - 4, 1, 1, p.ink);
      this.rect(x - 4, y - 3, 1, 1, p.ink);
    }
  }

  private hitTest(e: MouseEvent): string | null {
    const r = this.canvas.getBoundingClientRect();
    // The canvas keeps its aspect ratio inside its box (object-fit: contain), so undo the letterboxing first.
    const s = Math.min(r.width / W, r.height / H);
    const ox = (r.width - W * s) / 2;
    const oy = (r.height - H * s) / 2;
    const x = (e.clientX - r.left - ox) / s;
    const y = (e.clientY - r.top - oy) / s;
    let best: { id: string; d: number } | null = null;
    for (const f of this.figures.values()) {
      const a = this.agents.find((g) => g.id === f.id);
      if (!a?.session || a.session.state === "exited") continue;
      const d = Math.hypot(x - f.x, y - (f.y - 8));
      if (d < 12 && (!best || d < best.d)) best = { id: f.id, d };
    }
    return best?.id ?? null;
  }

  private updateCaption(members: AgentView[]): void {
    const describe = (a: AgentView): string => {
      const s = a.session;
      const mail = a.unread > 0 ? ` (${a.unread} unread)` : "";
      if (!s || s.state === "exited") return `${a.name} is out${mail}`;
      if (s.state === "starting") return `${a.name} is arriving${mail}`;
      if (s.state === "blocked") return `${a.name} is waiting for you${mail}`;
      const where = a.kind === "orchestrator" ? "in the office" : "at their desk";
      if (s.state === "working") {
        const st = a.kind === "orchestrator" ? null : stationFor(s.tool);
        const label = st ? STATIONS.find((x) => x.id === st)?.label : null;
        return `${a.name} is working ${label ? `at the ${label}` : where}${mail}`;
      }
      return `${a.name} is ${where}, idle${mail}`;
    };
    const mgr = this.agents.filter((a) => a.kind === "orchestrator");
    const text = [...mgr, ...members].map(describe).join(". ") + ".";
    this.caption.textContent = this.agents.length === 0 ? "The office is empty." : text;
  }
}
