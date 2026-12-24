/**
 * Shipping a workspace's work: commit it, merge its branch into the project's current branch, or push it and open a
 * pull request (the step Conductor, Vibe Kanban, Emdash and Claude Squad end their review flow with).
 *
 * Entry point: {@link Shipper}. The daemon exposes it to the human only; agents never merge or push.
 *
 * Safety rules:
 * - Nothing runs while the project folder has uncommitted changes to tracked files, so a merge never mixes with the
 *   human's own edits.
 * - A merge that conflicts is aborted at once and the conflicting files are named; the project is left as it was.
 * - Push runs with credential prompts off, so a missing login fails instead of hanging the daemon.
 * - Operations are serialised: two merges into one checkout at once would corrupt it.
 */
import { createPullRequest, type GitHubRunner } from "./github.js";
import { OdError } from "./util.js";
import { git, isGitRepo, type Workspace, type WorkspaceStore } from "./workspaces.js";

/** What the Changes tab needs to offer the right actions. */
export interface ShipStatus {
  workspaceId: string;
  kind: Workspace["kind"];
  branch: string | null;
  /** The project folder's current branch: where a merge goes and what a pull request targets. */
  target: string | null;
  /** Commits on the workspace branch that the target does not have. */
  ahead: number;
  /** Files with uncommitted changes in the workspace. */
  uncommitted: number;
  commit: { ok: boolean; reason: string | null };
  merge: { ok: boolean; reason: string | null };
  pr: { ok: boolean; reason: string | null };
}

const PUSH_TIMEOUT_MS = 120_000;
const MAX_MESSAGE = 500;
/** git without prompts: there is no terminal to answer them. */
const NO_PROMPT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

function stderrOf(err: unknown): string {
  return err instanceof OdError && typeof err.cause === "string" ? err.cause : "";
}

/** Commits, merges and opens pull requests for workspaces. */
export class Shipper {
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * @param root Project root (the checkout merges go into).
   * @param store Workspaces.
   * @param gh GitHub CLI runner.
   */
  constructor(
    private readonly root: string,
    private readonly store: WorkspaceStore,
    private readonly gh: GitHubRunner,
  ) {}

  /** Runs `fn` after every earlier operation has finished, whatever their outcome. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async currentBranch(): Promise<string | null> {
    try {
      return (await git(["symbolic-ref", "--short", "-q", "HEAD"], this.root)).trim() || null;
    } catch {
      // Detached HEAD: there is no branch to merge into.
      return null;
    }
  }

  private async changedFiles(dir: string, trackedOnly: boolean): Promise<number> {
    const out = await git(["status", "--porcelain", ...(trackedOnly ? ["--untracked-files=no"] : [])], dir);
    return out.split("\n").filter((l) => l.trim()).length;
  }

  private async hasOrigin(): Promise<boolean> {
    try {
      await git(["remote", "get-url", "origin"], this.root);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * What can be done with a workspace now, with the reason when an action is not possible.
   * @throws OdError(404) for an unknown workspace.
   */
  async status(id: string): Promise<ShipStatus> {
    const ws = this.store.get(id);
    const no = (reason: string) => ({ ok: false, reason });
    const yes = { ok: true, reason: null };
    const base: ShipStatus = { workspaceId: ws.id, kind: ws.kind, branch: ws.branch, target: null, ahead: 0, uncommitted: 0, commit: no("not a git repository"), merge: no("not a git repository"), pr: no("not a git repository") };
    if (!(await isGitRepo(ws.path))) return base;
    const uncommitted = await this.changedFiles(ws.path, false);
    const target = await this.currentBranch();
    const out: ShipStatus = { ...base, target, uncommitted, commit: uncommitted > 0 ? yes : no("nothing to commit") };
    if (ws.kind !== "worktree" || !ws.branch) {
      const reason = "this agent works in the project folder itself, so its commits are already on the project branch";
      return { ...out, merge: no(reason), pr: no(reason) };
    }
    out.ahead = target ? Number((await git(["rev-list", "--count", `${target}..${ws.branch}`], this.root)).trim()) || 0 : 0;
    const rootDirty = (await this.changedFiles(this.root, true)) > 0;
    const blocker =
      !target ? "the project folder is not on a branch"
      : uncommitted > 0 ? "commit the changes first"
      : out.ahead === 0 ? `${target} already has all of this branch's commits`
      : null;
    out.merge = blocker ? no(blocker) : rootDirty ? no("the project folder has uncommitted changes") : yes;
    out.pr = blocker ? no(blocker) : !this.gh.path() ? no("the GitHub CLI (gh) is not installed") : !(await this.hasOrigin()) ? no("this project has no origin remote") : yes;
    return out;
  }

  /**
   * Commits everything in a workspace (new files included; daemon files are excluded by git's info/exclude).
   * @param message Commit message, 1-500 characters.
   * @throws OdError(400) for a bad message, 409 when there is nothing to commit or git has no identity.
   */
  commit(id: string, message: string): Promise<{ commit: string }> {
    const text = typeof message === "string" ? message.trim() : "";
    if (!text || text.length > MAX_MESSAGE || text.includes("\0")) return Promise.reject(new OdError(400, `message must be 1-${MAX_MESSAGE} characters`));
    return this.serial(async () => {
      const ws = this.store.get(id);
      if (!(await isGitRepo(ws.path))) throw new OdError(409, "not a git repository");
      if ((await this.changedFiles(ws.path, false)) === 0) throw new OdError(409, "nothing to commit");
      await git(["add", "-A"], ws.path);
      try {
        await git(["commit", "-q", "-m", text], ws.path);
      } catch (err) {
        if (/user\.email|user\.name|tell me who you are/i.test(stderrOf(err))) throw new OdError(409, 'git does not know who you are: run git config --global user.name "Your Name" and git config --global user.email you@example.com');
        if (/hook/i.test(stderrOf(err))) throw new OdError(409, "a git commit hook refused the commit");
        throw err;
      }
      return { commit: (await git(["rev-parse", "HEAD"], ws.path)).trim() };
    });
  }

  /**
   * Merges the workspace branch into the project's current branch with a merge commit.
   * @param title Shown in the merge commit message (usually the task title).
   * @returns The branch merged into and the merge commit.
   * @throws OdError(409) when the status forbids it or the merge conflicts (then nothing has changed).
   */
  merge(id: string, title?: string): Promise<{ into: string; commit: string }> {
    return this.serial(async () => {
      const st = await this.status(id);
      if (!st.merge.ok) throw new OdError(409, st.merge.reason ?? "cannot merge");
      const ws = this.store.get(id);
      const message = `Merge ${ws.branch}${title ? `: ${title.slice(0, 200)}` : ""}`;
      try {
        await git(["merge", "--no-ff", "--no-edit", "-m", message, ws.branch!], this.root);
      } catch (err) {
        const conflicted = (await git(["diff", "--name-only", "--diff-filter=U"], this.root).catch(() => "")).split("\n").filter(Boolean);
        const merging = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], this.root).then(() => true, () => false);
        if (merging) await git(["merge", "--abort"], this.root);
        if (conflicted.length > 0) throw new OdError(409, `the merge conflicts in ${conflicted.slice(0, 10).join(", ")}${conflicted.length > 10 ? " and more" : ""}; nothing was changed. Ask the agent to merge ${st.target} into its branch first.`);
        if (/would be overwritten/i.test(stderrOf(err))) throw new OdError(409, "files in the project folder would be overwritten by the merge; nothing was changed");
        throw err;
      }
      const tip = (await git(["rev-parse", ws.branch!], this.root)).trim();
      // The diff now starts after the merged work, so the Changes tab shows only what comes next.
      this.store.setBase(ws.id, tip);
      return { into: st.target!, commit: (await git(["rev-parse", "HEAD"], this.root)).trim() };
    });
  }

  /**
   * Pushes the workspace branch to `origin` and opens a pull request into the project's current branch.
   * @param pr Title and body; defaults come from the branch's commits.
   * @throws OdError(409) when the status forbids it, the push is refused or gh is signed out.
   */
  pullRequest(id: string, pr: { title?: string; body?: string } = {}): Promise<{ url: string; existed: boolean }> {
    return this.serial(async () => {
      const st = await this.status(id);
      if (!st.pr.ok) throw new OdError(409, st.pr.reason ?? "cannot open a pull request");
      const ws = this.store.get(id);
      const branch = ws.branch!;
      try {
        await git(["push", "-u", "origin", branch], ws.path, { env: NO_PROMPT_ENV, timeoutMs: PUSH_TIMEOUT_MS });
      } catch (err) {
        const text = stderrOf(err);
        if (/rejected|non-fast-forward/i.test(text)) throw new OdError(409, "the remote refused the push (the branch there has other commits)");
        if (/authentication|could not read username|permission denied|403/i.test(text)) throw new OdError(409, "git could not sign in to the remote: push once from a terminal to store your credentials");
        throw err;
      }
      const subjects = (await git(["log", "--format=%s", `${st.target}..${branch}`], this.root)).split("\n").filter(Boolean);
      const title = (pr.title?.trim() || subjects[subjects.length - 1] || branch).slice(0, 200);
      const body = (pr.body?.trim() || `${subjects.map((s) => `- ${s}`).join("\n")}\n\nOpened from Orca Difflin.`).slice(0, 8000);
      return createPullRequest(this.gh, this.root, { head: branch, base: st.target!, title, body });
    });
  }
}
