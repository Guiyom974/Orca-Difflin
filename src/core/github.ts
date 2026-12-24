/**
 * GitHub through the user's own `gh` CLI: read an issue to start a task from it, and open a pull request.
 *
 * Entry points: {@link realGitHub} (the installed `gh`), {@link readIssue}, {@link createPullRequest}. Tests pass
 * their own {@link GitHubRunner}, because nothing here may reach github.com from a test.
 *
 * `gh` runs with execFile and an argument array (no shell). A `gh.cmd` or `gh.bat` shim is not used, because Node can
 * run those only through cmd.exe, where a pull request title would be parsed as shell syntax.
 */
import { execFile } from "node:child_process";
import { resolveExecutable } from "./engines.js";
import { OdError, isRecord } from "./util.js";

/** Runs `gh`; replaced in tests. */
export interface GitHubRunner {
  /** Absolute path of `gh`, or null when it is not installed (callers then explain how to get it). */
  path(): string | null;
  /**
   * @returns stdout.
   * @throws OdError carrying gh's stderr as the internal cause.
   */
  run(args: string[], cwd: string): Promise<string>;
}

const GH_TIMEOUT_MS = 120_000;

/** The installed `gh`, found on PATH when first needed. */
export function realGitHub(env: NodeJS.ProcessEnv = process.env): GitHubRunner {
  let found: string | null | undefined;
  const path = () => {
    if (found === undefined) {
      const p = resolveExecutable("gh", env);
      found = p && !/\.(cmd|bat)$/i.test(p) ? p : null;
    }
    return found;
  };
  return {
    path,
    run: (args, cwd) =>
      new Promise((resolvePromise, reject) => {
        const file = path();
        if (!file) return reject(new OdError(409, "the GitHub CLI (gh) is not installed: see https://cli.github.com"));
        // No prompts: a daemon has no terminal to answer them, and a waiting gh would hold the request open.
        execFile(file, args, { cwd, timeout: GH_TIMEOUT_MS, windowsHide: true, encoding: "utf-8", maxBuffer: 8 * 1024 * 1024, env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } }, (err, stdout, stderr) => {
          if (err) reject(new OdError(500, `gh ${args[0]} failed`, `${err.message}\n${stderr}`));
          else resolvePromise(stdout);
        });
      }),
  };
}

/** Text of an OdError's internal cause, for mapping known gh failures to clear messages. */
function causeText(err: unknown): string {
  return err instanceof OdError && typeof err.cause === "string" ? err.cause : "";
}

/** Turns gh failures the user can fix into 409s that say how; anything else stays a generic error. */
function explain(err: unknown): never {
  const text = causeText(err);
  if (/gh auth login|not logged in|authentication/i.test(text)) throw new OdError(409, "gh is not signed in: run gh auth login");
  if (/no git remotes|not a git repository|could not determine/i.test(text)) throw new OdError(409, "this project has no GitHub remote");
  throw err;
}

/** A GitHub issue, trimmed for use as a task. */
export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

const MAX_BODY = 20_000;

/**
 * Reads an issue of the project's GitHub repository.
 * @param gh Runner.
 * @param root Project root (gh finds the repository from its remotes).
 * @param ref Issue number.
 * @throws OdError(400) for a bad number, 404 when gh finds no such issue, 409 when gh is missing or signed out.
 */
export async function readIssue(gh: GitHubRunner, root: string, ref: string): Promise<Issue> {
  if (!/^[1-9]\d{0,8}$/.test(ref)) throw new OdError(400, "issue must be a number");
  let raw: string;
  try {
    raw = await gh.run(["issue", "view", ref, "--json", "number,title,body,url"], root);
  } catch (err) {
    if (/could not resolve to an issue|not found/i.test(causeText(err))) throw new OdError(404, `issue #${ref} not found`);
    explain(err);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new OdError(502, "gh returned something that is not JSON");
  }
  if (!isRecord(data) || typeof data.number !== "number" || typeof data.title !== "string" || typeof data.url !== "string") throw new OdError(502, "gh returned an unexpected issue shape");
  const body = typeof data.body === "string" ? data.body : "";
  return { number: data.number, title: data.title.slice(0, 200), body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n[cut]` : body, url: data.url };
}

/**
 * Opens a pull request for a branch that is already pushed.
 * @returns The pull request URL, and whether it already existed.
 * @throws OdError(409) when gh is missing or signed out, 502 when gh printed no URL.
 */
export async function createPullRequest(gh: GitHubRunner, cwd: string, pr: { head: string; base: string; title: string; body: string }): Promise<{ url: string; existed: boolean }> {
  let out: string;
  try {
    out = await gh.run(["pr", "create", "--head", pr.head, "--base", pr.base, "--title", pr.title, "--body", pr.body], cwd);
  } catch (err) {
    // gh refuses a second PR for the same branch and names the first one: that is the one the user wants.
    const existing = /already exists[^\n]*\n?\s*(https:\/\/\S+)/i.exec(causeText(err));
    if (existing) return { url: existing[1]!, existed: true };
    explain(err);
  }
  const url = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => /^https:\/\/\S+$/.test(l));
  if (!url) throw new OdError(502, "gh did not print a pull request URL");
  return { url, existed: false };
}
