/**
 * Shared test helpers: temporary project roots with a valid config, and a git-initialised variant.
 * Each helper returns an absolute path inside the OS temp dir; tests clean up with {@link rmTemp}.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { defaultConfig, saveConfig, type OdConfig } from "../src/core/config.js";

/**
 * Creates a temporary project root containing a default config.
 * @param mutate Optional edit applied to the default config before saving.
 */
export function tempProject(mutate?: (c: OdConfig) => void): string {
  const root = mkdtempSync(join(tmpdir(), "od-test-"));
  const cfg = defaultConfig("test");
  mutate?.(cfg);
  saveConfig(root, cfg);
  return root;
}

/** Same as {@link tempProject} but `git init` with one commit, so worktrees can be created. */
export function tempGitProject(mutate?: (c: OdConfig) => void): string {
  const root = tempProject(mutate);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "od test");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return root;
}

/** Removes a temp directory, tolerating Windows file locks from just-exited processes. */
export function rmTemp(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
