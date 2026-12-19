/**
 * Installs Orca Difflin's Claude Code hooks into a workspace's `.claude/settings.local.json` (PRD E-22).
 *
 * Rules: only the per-checkout local settings file is touched (never the user's global settings), the previous
 * file is backed up first, existing hooks are kept, and our entries are recognisable by the CLI path in their
 * command so they can be found and removed. The hook command is inert outside Orca Difflin sessions: without
 * OD_TOKEN in the environment `od hook` exits immediately with no output.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, writeJsonAtomic } from "./util.js";

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"] as const;

interface HookEntry {
  type: "command";
  command: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks: HookEntry[];
}

/**
 * Builds the shell command Claude Code runs for one event. Paths are quoted because Windows paths often
 * contain spaces; neither path comes from untrusted input.
 */
export function hookCommand(nodePath: string, cliPath: string, event: string): string {
  return `"${nodePath}" "${cliPath}" hook ${event}`;
}

/**
 * Merges our hooks into `<cwd>/.claude/settings.local.json`.
 * @param cwd Workspace directory the Claude session runs in.
 * @param nodePath Node executable.
 * @param cliPath Absolute path of `od.js`.
 * @param backupDir Where the previous settings file is copied before writing.
 * @returns true when the file changed.
 */
export function installClaudeHooks(cwd: string, nodePath: string, cliPath: string, backupDir: string): boolean {
  const file = join(cwd, ".claude", "settings.local.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
      if (isRecord(parsed)) settings = parsed;
    } catch {
      // An unreadable file is backed up below and replaced, never silently merged into.
    }
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(file, join(backupDir, `settings.local.${Date.now()}.json`));
  }
  const hooks: Record<string, HookGroup[]> = isRecord(settings.hooks) ? (settings.hooks as Record<string, HookGroup[]>) : {};
  let changed = false;
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? hooks[event]! : [];
    const ours = groups.some((g) => Array.isArray(g.hooks) && g.hooks.some((h) => typeof h.command === "string" && h.command.includes(cliPath)));
    if (!ours) {
      const group: HookGroup = { hooks: [{ type: "command", command: hookCommand(nodePath, cliPath, event), timeout: 30 }] };
      if (event === "PreToolUse" || event === "PostToolUse") group.matcher = "*";
      groups.push(group);
      changed = true;
    }
    hooks[event] = groups;
  }
  if (changed) writeJsonAtomic(file, { ...settings, hooks });
  return changed;
}

/**
 * Removes our hook entries (recognised by `cliPath`) and keeps everything else.
 * @returns true when the file changed.
 */
export function uninstallClaudeHooks(cwd: string, cliPath: string): boolean {
  const file = join(cwd, ".claude", "settings.local.json");
  if (!existsSync(file)) return false;
  const settings: unknown = JSON.parse(readFileSync(file, { encoding: "utf-8" }));
  if (!isRecord(settings) || !isRecord(settings.hooks)) return false;
  const hooks = settings.hooks as Record<string, HookGroup[]>;
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !(Array.isArray(g.hooks) && g.hooks.some((h) => typeof h.command === "string" && h.command.includes(cliPath))));
    if (kept.length !== groups.length) changed = true;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (changed) writeJsonAtomic(file, settings);
  return changed;
}
