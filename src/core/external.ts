/**
 * Sessions that were started outside Orca Difflin: in editor extensions, terminals or Auto-Harness.
 *
 * Entry points: {@link ExternalScanner} (cached scan used by the daemon and `od external`) and {@link correlate}
 * (pure: turns processes plus stored conversations into the list people see).
 *
 * How liveness is decided: Claude Code names the process that owns a session, so that is exact. Other CLIs only
 * timestamp their conversations, so one counts as open when its CLI is running and was started before the last
 * message. That can mistake a conversation closed minutes ago for an open one, which is the safe direction: an open
 * session is copied rather than resumed, so two programs never write to the same transcript.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { autoHarnessPorts, listAutoHarness, type AutoHarnessSession } from "./auto-harness.js";
import { SESSION_REF, findEngine, type EngineDef } from "./engines.js";
import { findAgentProcesses, hasAutoHarness, listProcesses, windowsScanMethod, type AgentProcess, type Proc } from "./processes.js";
import { redact } from "./redact.js";
import { readStores, type StoreScan, type StoredSession } from "./session-stores.js";

/**
 * How a session can be brought in:
 * - `attach`: same live terminal, shared with Auto-Harness;
 * - `copy`: it is still open elsewhere, so a copy continues here;
 * - `takeover`: still open elsewhere and the CLI cannot copy, so the human must stop using the other window;
 * - `resume`: it is closed, so it simply continues here.
 */
export type AdoptAction = "attach" | "copy" | "takeover" | "resume";

/** A session running or recently used outside Orca Difflin, as shown to the human. */
export interface ExternalSession {
  id: string;
  engineId: string;
  engineName: string;
  /** Where it runs ("VS Code extension"), or null when it is closed. */
  host: string | null;
  title: string | null;
  cwd: string | null;
  /** `open`: the program runs but says nothing about its state. `ended`: no program has it open. */
  state: "working" | "blocked" | "idle" | "open" | "ended";
  lastActivity: string | null;
  /** Programs this row stands for (several editor windows with nothing in flight share one row). */
  count: number;
  action: AdoptAction | null;
  /** Why `action` is null. */
  reason: string | null;
}

/** What a scan returns. `notes` explains anything that could not be read. */
export interface ExternalScan {
  scannedAt: string;
  sessions: ExternalSession[];
  notes: string[];
}

/** Server-side details of a session that the UI does not get. */
export interface AdoptTarget {
  session: ExternalSession;
  ref: string;
  autoHarnessPort: number | null;
}

/** How far back closed conversations are listed. */
const WINDOW_MS = 24 * 3600_000;
const MAX_SESSIONS = 60;
/** A running scan is shared and its result reused this long: each one starts a PowerShell on Windows. */
const CACHE_MS = 5000;
/** Stores write timestamps slightly before the process list is read. */
const SKEW_MS = 5000;

const idFor = (...parts: string[]) => `x-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)}`;

function isDirectory(path: string): boolean {
  // Device paths (\\?\, \\.\) and network shares come from other programs' files: not worth the surprise.
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** What this daemon runs itself, so that it is not offered again. */
export interface OwnSessions {
  pids: ReadonlySet<number>;
  /** Conversations brought in and still running (`engine:ref`, or `auto-harness:id`). */
  adopted: ReadonlySet<string>;
  /** Live sessions: a conversation created in the same folder after one started is that session's. */
  live: ReadonlyArray<{ engineId: string; cwd: string; startedAt: number }>;
}

const NOTHING_OWN: OwnSessions = { pids: new Set([process.pid]), adopted: new Set(), live: [] };

/** Same folder, ignoring the separator and letter-case differences between the stores on Windows. */
function sameFolder(a: string | null, b: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/").toLowerCase() : p).replace(/\/+$/, "");
  return a !== null && norm(a) === norm(b);
}

/** Inputs of {@link correlate}. */
export interface CorrelateInput {
  engines: EngineDef[];
  agents: AgentProcess[];
  stored: StoredSession[];
  harness: AutoHarnessSession[];
  own: OwnSessions;
  /** Engine ids whose command is installed. */
  installed: ReadonlySet<string>;
  folderExists: (path: string) => boolean;
}

/**
 * Combines running processes, stored conversations and Auto-Harness sessions.
 * @returns Adoptable targets, most relevant first: open sessions, then closed ones, newest first.
 */
export function correlate(input: CorrelateInput): AdoptTarget[] {
  const { engines, agents, stored, harness, own, installed, folderExists } = input;
  const engineById = new Map(engines.map((e) => [e.id, e]));
  const out: AdoptTarget[] = [];
  const row = (engineId: string, ref: string, s: Omit<ExternalSession, "id" | "engineId" | "engineName" | "count"> & { count?: number }, port: number | null = null) =>
    out.push({
      session: { id: idFor(engineId, ref), engineId, engineName: engineById.get(engineId)?.name ?? engineId, ...s, title: s.title ? redact(s.title).replace(/\s+/g, " ").slice(0, 120) : null, count: s.count ?? 1 },
      ref,
      autoHarnessPort: port,
    });

  for (const h of harness) {
    if (own.adopted.has(`auto-harness:${h.id}`)) continue;
    row(h.engineId, h.id, { host: "Auto-Harness", title: null, cwd: h.cwd, state: "open", lastActivity: null, action: "attach", reason: null }, h.port);
  }
  // Auto-Harness gives live control, so its own list replaces whatever the process scan saw inside it.
  const others = harness.length > 0 ? agents.filter((a) => a.host !== "Auto-Harness") : agents;

  /** Programs that already have at least one conversation listed. */
  const explained = new Set<string>();
  for (const s of stored) {
    if (own.adopted.has(`${s.engineId}:${s.ref}`)) continue;
    if (own.live.some((l) => l.engineId === s.engineId && s.createdAt !== undefined && s.createdAt >= l.startedAt - SKEW_MS && sameFolder(s.cwd, l.cwd))) continue;
    const running = others.filter((a) => a.engineId === s.engineId && (s.tracksPid ? a.pid === s.pid : a.startedAt <= s.lastActivity + SKEW_MS));
    if (running.length > 0 && running.every((a) => a.own)) continue;
    const hosts = [...new Set(running.filter((a) => !a.own).map((a) => a.host))];
    for (const host of hosts) explained.add(`${s.engineId}:${host}`);
    const live = hosts.length > 0;
    const engine = engineById.get(s.engineId);
    let action: AdoptAction | null = live ? (engine?.resume?.fork ? "copy" : "takeover") : "resume";
    let reason: string | null = null;
    if (!engine?.resume || !SESSION_REF.test(s.ref)) reason = "This program cannot continue a session from the command line.";
    else if (!installed.has(s.engineId)) reason = `Install the ${engine.name} command first: ${engine.installHint}.`;
    else if (!s.cwd || !folderExists(s.cwd)) reason = "Its folder no longer exists.";
    else if (action === "takeover" && s.turn !== "idle") reason = `${engine.name} is busy with it and cannot copy a session. Wait until it is idle.`;
    if (reason) action = null;
    row(s.engineId, s.ref, { host: live ? hosts.join(" or ") : null, title: s.title, cwd: s.cwd, state: live ? s.turn : "ended", lastActivity: new Date(s.lastActivity).toISOString(), action, reason });
  }

  // Programs with nothing in flight: one row per program and host instead of one per editor window.
  const quiet = new Map<string, AgentProcess[]>();
  for (const a of others) {
    const key = `${a.engineId}:${a.host}`;
    if (!a.own && a.host !== "Orca Difflin" && !explained.has(key)) quiet.set(key, [...(quiet.get(key) ?? []), a]);
  }
  for (const [key, list] of quiet) {
    const a = list[0]!;
    row(a.engineId, key, { host: a.host, title: null, cwd: null, state: "open", lastActivity: null, count: list.length, action: null, reason: "It is running, but has no conversation from the last 24 hours to continue." });
  }

  const rank = { blocked: 0, working: 1, open: 2, idle: 2, ended: 4 } as const;
  const order = (t: AdoptTarget) => rank[t.session.state] + (t.session.action === null && t.session.state === "open" ? 1 : 0);
  return out.sort((a, b) => order(a) - order(b) || (b.session.lastActivity ?? "").localeCompare(a.session.lastActivity ?? "")).slice(0, MAX_SESSIONS);
}

/** Data sources, replaceable in tests. */
export interface ScanSources {
  processes: (engines: EngineDef[]) => Promise<Proc[]>;
  stores: (since: number) => Promise<StoreScan>;
  harness: () => Promise<AutoHarnessSession[]>;
}

const realSources: ScanSources = {
  processes: listProcesses,
  stores: (since) => readStores(homedir(), since),
  harness: async () => (await Promise.all(autoHarnessPorts().map(listAutoHarness))).flat(),
};

interface CachedScan {
  at: number;
  generation: number;
  notes: string[];
  targets: AdoptTarget[];
}

/** Scans on demand, sharing one scan between callers and caching it briefly. */
export class ExternalScanner {
  private cache: CachedScan | null = null;
  /** Grows with every {@link invalidate}, so a scan that was already running then is recognised as outdated. */
  private generation = 0;
  private running: Promise<void> | null = null;

  /**
   * @param engines Engines to recognise.
   * @param own What this daemon runs itself.
   * @param sources Replaced in tests.
   */
  constructor(
    private readonly engines: () => EngineDef[],
    private readonly own: () => OwnSessions = () => NOTHING_OWN,
    private readonly sources: ScanSources = realSources,
  ) {}

  private async scan(): Promise<void> {
    const generation = this.generation;
    const engines = this.engines();
    const notes: string[] = [];
    const [procs, store] = await Promise.all([
      this.sources.processes(engines).catch(() => {
        notes.push("Could not list running programs, so every session is shown as closed.");
        return null;
      }),
      this.sources.stores(Date.now() - WINDOW_MS),
    ]);
    if (procs && this.sources === realSources && windowsScanMethod() === "powershell" && process.env.OD_PROCESS_SCAN !== "powershell") {
      notes.push("Running programs were listed through PowerShell, which takes 1-2 s. Run npm install in the Orca Difflin folder to add the optional koffi package and make this scan about 50 times faster.");
    }
    // The port is only probed when its backend is seen running, so no unrelated local service gets a connection.
    const harness = procs && hasAutoHarness(procs) ? await this.sources.harness() : [];
    const own = this.own();
    let targets = correlate({
      engines,
      agents: procs ? findAgentProcesses(procs, engines, own.pids) : [],
      stored: store.sessions,
      harness,
      own,
      installed: new Set(engines.filter((e) => findEngine(e) !== null).map((e) => e.id)),
      folderExists: isDirectory,
    });
    if (!procs) {
      // Without the process list nothing proves a session is closed, so continuing one could give it two writers.
      targets = targets.map((t) => ({ ...t, session: { ...t.session, action: null, reason: "Could not check whether it is still open." } }));
    }
    this.cache = { at: Date.now(), generation, notes: [...notes, ...store.notes], targets };
  }

  private rescan(): Promise<void> {
    this.running ??= this.scan().finally(() => (this.running = null));
    return this.running;
  }

  private async fresh(maxAge: number): Promise<CachedScan> {
    if (!this.cache || this.cache.generation !== this.generation || Date.now() - this.cache.at > maxAge) {
      await this.rescan();
      // We may have joined a scan that began before the last change; one more is certain to include it.
      if (this.cache!.generation !== this.generation) await this.rescan();
    }
    return this.cache!;
  }

  /** Sessions outside Orca Difflin. */
  async list(): Promise<ExternalScan> {
    const c = await this.fresh(CACHE_MS);
    return { scannedAt: new Date(c.at).toISOString(), sessions: c.targets.map((t) => t.session), notes: c.notes };
  }

  /** Looks a session up in a fresh scan, so adopting acts on what is true now and not on what the page showed. */
  async find(id: string): Promise<AdoptTarget | undefined> {
    return (await this.fresh(0)).targets.find((t) => t.session.id === id);
  }

  /** Marks every scan so far as outdated (after a session here started, ended or was removed). */
  invalidate(): void {
    this.generation += 1;
  }
}
