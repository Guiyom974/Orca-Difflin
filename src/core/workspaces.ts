/**
 * Workspaces: where an agent works (PRD F-WS-1..3). A workspace is either a git worktree on its own branch
 * (`<prefix><id>`, under `.orca-difflin/worktrees/<id>`) or the project folder itself (Orca's "folder
 * workspace", Munder Difflin's shared office). Git is always invoked with execFile and an argument array.
 *
 * Entry points: {@link WorkspaceStore}, {@link git}, {@link isGitRepo}, {@link ensureExcluded}, and the diff
 * helpers {@link parseUnifiedDiff} / {@link WorkspaceStore.diff}.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { EventBus } from "./events.js";
import type { Isolation } from "./config.js";
import { OdError, assertId, confine, nowIso, readJsonStore, writeJsonAtomic } from "./util.js";

/** A place an agent works in. */
export interface Workspace {
  id: string;
  kind: "worktree" | "folder";
  path: string;
  branch: string | null;
  base: string | null;
  owner: string | null;
  taskId: string | null;
  createdAt: string;
}

/**
 * Runs git with an argument array (no shell).
 * @param args Git arguments.
 * @param cwd Working directory.
 * @param opts Optional environment and timeout (network commands such as push need both).
 * @returns stdout as UTF-8.
 * @throws OdError(500) with git's stderr as the internal cause.
 */
export function git(args: string[], cwd: string, opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, env: opts.env, timeout: opts.timeoutMs ?? 0, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf-8" }, (err, stdout, stderr) => {
      if (err) reject(new OdError(500, `git ${args[0]} failed`, `${err.message}\n${stderr}`));
      else resolvePromise(stdout);
    });
  });
}

/** True when `dir` is inside a git work tree with at least one commit. */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await git(["rev-parse", "--verify", "HEAD"], dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds `.orca-difflin/` and `.claude/settings.local.json` to the repository's `info/exclude` so daemon state,
 * worktrees and installed session hooks never show up as untracked files or get committed. Uses `info/exclude` rather than `.gitignore` to leave the repo untouched.
 */
export async function ensureExcluded(root: string): Promise<void> {
  if (!(await isGitRepo(root))) return;
  const common = (await git(["rev-parse", "--git-common-dir"], root)).trim();
  const gitDir = isAbsolute(common) ? common : resolve(root, common);
  const file = join(gitDir, "info", "exclude");
  // Daemon state, plus the per-checkout Claude Code settings where session hooks are installed.
  const wanted = ["/.orca-difflin/", ".claude/settings.local.json"];
  const current = existsSync(file) ? readFileSync(file, { encoding: "utf-8" }) : "";
  const missing = wanted.filter((l) => !current.split(/\r?\n/).includes(l));
  if (missing.length > 0) {
    mkdirSync(join(gitDir, "info"), { recursive: true });
    appendFileSync(file, `${current.endsWith("\n") || current === "" ? "" : "\n"}${missing.join("\n")}\n`, { encoding: "utf-8" });
  }
}

/** One line of a parsed diff hunk. */
export interface DiffLine {
  type: "add" | "del" | "ctx";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** One file of a parsed diff. */
export interface DiffFile {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  hunks: Array<{ header: string; lines: DiffLine[] }>;
  binary: boolean;
}

const MAX_DIFF_LINES = 6000;

/**
 * Parses `git diff` unified output into files, hunks and numbered lines.
 * @param text Raw unified diff.
 */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffFile["hunks"][number] | null = null;
  let oldNo = 0;
  let newNo = 0;
  let total = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      file = { path: m?.[2] ?? line.slice(11), status: "modified", hunks: [], binary: false };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename to ")) file.status = "renamed";
    else if (line.startsWith("Binary files ")) file.binary = true;
    else if (line.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldNo = Number(m?.[1] ?? 0);
      newNo = Number(m?.[2] ?? 0);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
    } else if (hunk && total < MAX_DIFF_LINES) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        hunk.lines.push({ type: "add", oldNo: null, newNo: newNo++, text: line.slice(1) });
        total++;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        hunk.lines.push({ type: "del", oldNo: oldNo++, newNo: null, text: line.slice(1) });
        total++;
      } else if (line.startsWith(" ")) {
        hunk.lines.push({ type: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
        total++;
      }
    }
  }
  return files;
}

/** Persistent list of workspaces plus git operations on them. */
export class WorkspaceStore {
  private items: Workspace[];
  private readonly file: string;

  /**
   * @param root Project root.
   * @param dataDir `.orca-difflin` directory.
   * @param bus Event bus (`workspace.created`, `workspace.removed`).
   */
  constructor(
    private readonly root: string,
    private readonly dataDir: string,
    private readonly bus: EventBus,
  ) {
    this.file = join(dataDir, "workspaces.json");
    this.items = readJsonStore<Workspace[]>(this.file, [], (moved) => bus.emit("store.corrupt", { file: this.file, movedTo: moved }));
  }

  private save(): void {
    writeJsonAtomic(this.file, this.items);
  }

  /** All workspaces. */
  list(): Workspace[] {
    return [...this.items];
  }

  /** @throws OdError(404) for an unknown workspace. */
  get(id: string): Workspace {
    const w = this.items.find((x) => x.id === id);
    if (!w) throw new OdError(404, "workspace not found");
    return w;
  }

  /** Returns the workspace with this id, or undefined. */
  find(id: string): Workspace | undefined {
    return this.items.find((x) => x.id === id);
  }

  /**
   * Creates (or returns the existing) workspace.
   * @param opts id, owner, task, isolation and branch prefix. A worktree request on a project that is not a
   *   git repository with a commit falls back to a folder workspace.
   */
  async create(opts: { id: string; owner: string | null; taskId: string | null; isolation: Isolation; branchPrefix: string }): Promise<Workspace> {
    const id = assertId(opts.id, "workspace id");
    const existing = this.find(id);
    if (existing) return existing;
    let ws: Workspace = { id, kind: "folder", path: this.root, branch: null, base: null, owner: opts.owner, taskId: opts.taskId, createdAt: nowIso() };
    if (opts.isolation === "worktree" && (await isGitRepo(this.root))) {
      await ensureExcluded(this.root);
      const path = confine(this.dataDir, "worktrees", id);
      const branch = `${opts.branchPrefix}${id}`;
      const base = (await git(["rev-parse", "HEAD"], this.root)).trim();
      if (!existsSync(path)) await git(["worktree", "add", "-b", branch, path, base], this.root);
      ws = { ...ws, kind: "worktree", path, branch, base };
    } else if (await isGitRepo(this.root)) {
      ws.base = (await git(["rev-parse", "HEAD"], this.root)).trim();
    }
    this.items.push(ws);
    this.save();
    this.bus.emit("workspace.created", { workspace: ws });
    return ws;
  }

  /**
   * Moves a workspace's base commit, so its diff starts from there (used after its branch was merged).
   * @throws OdError(404) for an unknown workspace.
   */
  setBase(id: string, base: string): Workspace {
    const ws = this.get(id);
    ws.base = base;
    this.save();
    this.bus.emit("workspace.updated", { workspace: ws });
    return ws;
  }

  /** True when a git working tree has uncommitted or untracked changes. */
  async isDirty(ws: Workspace): Promise<boolean> {
    if (!(await isGitRepo(ws.path))) return false;
    return (await git(["status", "--porcelain"], ws.path)).trim().length > 0;
  }

  /**
   * Removes a workspace. Worktrees with changes are kept unless `force` (human only, enforced by the server).
   * The branch is kept so committed work is never lost.
   */
  async remove(id: string, force: boolean): Promise<void> {
    const ws = this.get(id);
    if (ws.kind === "worktree") {
      if (!force && (await this.isDirty(ws))) throw new OdError(409, "workspace has uncommitted changes; commit them or remove with force");
      if (existsSync(ws.path)) await git(["worktree", "remove", ...(force ? ["--force"] : []), ws.path], this.root);
    }
    this.items = this.items.filter((x) => x.id !== id);
    this.save();
    this.bus.emit("workspace.removed", { id });
  }

  /**
   * Diff of a workspace against its base commit, including untracked files (shown as added).
   * @returns Parsed files; empty when the workspace is not a git checkout.
   */
  async diff(id: string): Promise<DiffFile[]> {
    const ws = this.get(id);
    if (!(await isGitRepo(ws.path))) return [];
    const raw = await git(["diff", "--no-color", "--no-ext-diff", ws.base ?? "HEAD", "--"], ws.path);
    const files = parseUnifiedDiff(raw);
    const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"], ws.path)).split("\0").filter(Boolean);
    const realRoot = realpathSync(ws.path);
    for (const rel of untracked.slice(0, 200)) {
      const abs = confine(ws.path, rel);
      let content = "";
      let binary = false;
      try {
        // Resolve links before reading: a symlink or junction in the worktree must not expose files outside it
        // (for example the daemon token file) through the diff API.
        const real = realpathSync(abs);
        const inside = relative(realRoot, real);
        if (inside.startsWith("..") || isAbsolute(inside)) continue;
        const st = lstatSync(real);
        if (!st.isFile()) continue;
        if (st.size > 256 * 1024) binary = true;
        else {
          content = readFileSync(real, { encoding: "utf-8" });
          binary = content.includes("\u0000");
        }
      } catch {
        continue;
      }
      const lines = binary ? [] : content.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      files.push({
        path: rel,
        status: "untracked",
        binary,
        hunks: binary ? [] : [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: lines.map((text, i) => ({ type: "add" as const, oldNo: null, newNo: i + 1, text })) }],
      });
    }
    return files;
  }
}
