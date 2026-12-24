# Orca Difflin reference

Everyday use, configuration, agent protocol, security model, performance notes and known issues for v0.1. New here?
Start with the [README](../README.md).

## Everyday use

| You want to | UI | CLI |
| --- | --- | --- |
| Start a standing agent | Select it, then **Start** | `od start builder` |
| Give work to the team | **New task**, then **Create and start** | `od task create "Fix login" --criteria "npm test"` then `od task dispatch <id>` |
| Watch or type into an agent | Terminal tab | `od sessions` |
| Review what a worker changed | Changes tab: click a line to leave a note, then **Send notes** | |
| Answer questions and approvals | **Needs you** (Orca) / **In-tray** (Difflin) | `od gate list`, `od gate answer <id> <text>` |
| Switch the lens | Orca / Difflin switch | `od mode difflin` |
| Pick another agent CLI | The list next to **Start**, or **Run with** in a new task | `od start builder --engine kilo` |
| Continue a session you started elsewhere | **Elsewhere on this PC**: select it | `od external`, then `od adopt <id>` |
| Ship a worker's branch | Changes tab: **Commit all**, then **Merge into main** or **Open pull request** | `od ship <workspace> --commit "msg" --merge` (or `--pr`) |
| Start a task from a GitHub issue | **New task**, type the issue number, press Enter | `od task create --issue 42` |
| Hear when an agent needs you | The bell button (asks for browser notifications) | |

### Agent CLIs

`od doctor` looks for these on PATH, most widely used first: Claude Code, Codex, Gemini CLI, GitHub Copilot CLI, Cursor
CLI, OpenCode, Kilo Code, Qwen Code, Antigravity CLI, Cline, Aider, Amp, Goose, Crush, Factory Droid, Kiro CLI, Auggie,
Kimi Code, MiMo Code and Z.ai CLI. `od doctor --all` adds how to install the missing ones. Anything else goes in
`engines.custom`.

The five permission modes are translated into each CLI's own flags. Where a CLI cannot express a mode, it asks you more
often, never less, and `plan` is refused if the CLI has no read-only start. The flags of Cursor, Cline, Aider, Amp, Goose,
Crush, Droid, Kiro and Auggie come from their documentation and have not been tried against an installed copy.

### Sessions started elsewhere

**Elsewhere on this PC** (and `od external`) lists agent sessions that are open in VS Code extensions, terminals or
Auto-Harness, plus those closed in the last 24 hours. What you can do depends on the session, because two programs
writing to one conversation can damage it:

| The session is | You can | What happens |
| --- | --- | --- |
| Open in Auto-Harness | Connect | You share its live terminal. Disconnecting leaves it running there |
| Open elsewhere, in a CLI that can copy a session (Claude Code, Codex, Kilo Code, OpenCode, Qwen Code, MiMo Code) | Continue a copy | The copy has the whole conversation so far; the original stays as it is |
| Open elsewhere, in a CLI that cannot copy (Gemini CLI, Copilot, Antigravity) | Take over, once it is idle | Close it there first |
| Closed | Continue | It reopens here with its history |

A session you bring in runs in its own folder, not in this project. It asks before acting unless you choose otherwise, it
takes prompts but no mail or tasks, and nothing is written to its folder by Orca Difflin. It leaves the roster when the
daemon stops, and its conversation stays with its own CLI.

Conversations are read for Claude Code, Codex, Gemini CLI, Copilot, Kilo Code, OpenCode, Qwen Code, Antigravity and MiMo
Code. The other CLIs are only shown as running.

On Windows, running programs are read straight from the Win32 API through koffi, an optional dependency that
`npm install` adds (about 20-60 ms per scan). Without it, or with `OD_PROCESS_SCAN=powershell`, the scan goes
through PowerShell and takes 1-2 s; the list then says so.

Limits: a session inside an editor extension can be copied but not controlled in place, because extensions keep that
channel private. Windows is the only system this was tested on. Claude Code records which process owns a session; for
other CLIs, a conversation counts as open when the CLI was already running at its last message, so one you just closed
can still show as open for as long as another window of that CLI is running.

### Done means verified

When a task has done criteria (shell commands such as `npm test`), the agent's `od task done` does not close it. The
daemon runs the commands in the agent's workspace. Pass: the task is done. Fail: the output goes back to the agent
as mail and the task returns to "in progress". After `verification.maxRounds` failed rounds you get a gate (retry,
accept anyway, or fail). Criteria that an agent proposes need your approval before they ever run. A task without
criteria waits for you to review it.

### Shipping a branch

The bar above the diff in the Changes tab shows the workspace's branch, how many commits it has that the base branch
lacks, and how many files are not committed yet. Each button says why when it is unavailable.

- **Commit all** stages and commits everything in the workspace with your message (1-500 characters).
- **Merge into main** (the base branch the workspace was made from) runs `git merge --no-ff` in the project folder. It
  refuses while the project folder has uncommitted changes to tracked files. If the merge conflicts, it is aborted,
  nothing changes, and the conflicted files are listed. After a merge the diff starts again from the new tip.
- **Open pull request** pushes the branch to `origin` and runs `gh pr create`. It needs the
  [GitHub CLI](https://cli.github.com) signed in (`gh auth login`). If a pull request already exists for the branch,
  you get its link.

`od ship <workspace>` prints the same status; `--commit`, `--merge` and `--pr [--title T] [--body B]` do the same
actions. `od task create --issue 42` (or the issue field in **New task**) reads issue #42 through `gh` and fills the
title and description.

The bell button turns on browser notifications for new gates and for agents that become blocked. They appear only
while the Orca Difflin tab is in the background; clicking one opens the gate or the agent's terminal.

## Configuration

`orca-difflin.json` is validated strictly on load, and errors name the JSON path. The main fields:

| Field | Meaning |
| --- | --- |
| `mode` | `orca` or `difflin` |
| `engines.default`, `engines.custom[]` | Default engine; extra engines as `{ id, name, command, args }` (no shell metacharacters) |
| `permissions.default` | `supervised`, `auto-edits`, `auto`, `full` or `plan`, mapped to each engine's own flags |
| `workspaces.isolation` | `worktree` (one git worktree per agent/task on `<branchPrefix><id>`) or `folder` |
| `tasks.unassigned` | `worker` (spawn a worker per task) or `orchestrator` (mail it to the manager) |
| `orchestrator`, `agents[]` | The standing team: `{ id, name, role, engine, model?, brief? }` |
| `verification` | `maxRounds`, `timeoutSec`, `defaultDoneCriteria[]` |
| `guards` | `maxHops` (message chains longer than this go to you), `loop` (`repeats` identical tool calls within `windowMin` minutes raise one gate) |
| `modes.orca`, `modes.difflin` | Overrides deep-merged over the fields above when that mode is active |

Defaults: Orca runs `auto-edits` with worktrees and spawns workers; Difflin runs `supervised` in the project folder and
routes unassigned tasks to the manager.

## Agent protocol

Every session gets `OD_URL`, `OD_TOKEN` (scoped to that agent), `OD_SESSION_ID`, `OD_AGENT_ID`, `OD_CLI` (the full
command line that runs the CLI, quoted, for when `od` is not on PATH) and a PATH that includes `.orca-difflin/bin/od`.
Agents use the same `od` commands as you, within agent scope: `od inbox`, `od send <agent|human|broadcast> --act ...`,
`od ask --question ...`, `od task done <id>`, `od report --state ...`, `od memory [text]`. Each agent home under
`.orca-difflin/hive/agents/<id>/` holds `identity.md`, `memory.md`, `inbox/` and `outbox/`, and `.orca-difflin/hive/PROTOCOL.md`
explains the message format.

For Claude Code, `od` installs hooks into the workspace's `.claude/settings.local.json` (backed up first and
excluded from git). They report state and tool use in real time, and at Stop they deliver unread mail before the
agent goes idle. Other engines are tracked from their terminal output, or report state themselves with `od report`.
Set `OD_DEBUG=1` to make `od hook` print its errors on stderr; by default a hook never fails the agent.

## Security model

- The daemon binds to 127.0.0.1 only and rejects foreign `Host` headers (DNS rebinding) and cross-origin requests.
  The WebSocket requires the same Host, Origin and session cookie.
- Two token scopes: the human token (UI cookie, CLI outside sessions) and one token per agent session. Agents cannot
  answer gates, approve criteria, switch modes, change their own engine or permissions, or read other agents' mail.
  Inside a session (`OD_AGENT_ID` set) the CLI refuses to fall back to the human token file.
- Agents edit only tasks they created or are assigned (the orchestrator may assign any task); they cannot move a task
  to another workspace, and a task waiting for your verification decision is frozen until you answer.
- An agent that wakes a teammate with a prompt does not type into the teammate's terminal: the prompt becomes hive
  mail (redacted, hop-counted, logged) and is typed in when the teammate is idle.
- Every response carries a strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options:
  nosniff` and `Referrer-Policy: no-referrer`. Request bodies over 1 MiB get 413. Errors are JSON without stack
  traces. Only an allow-list of static files is served.
- Mail, memory, gates and the event log are redacted for common secret formats before they are stored.
- Engines are started with argument arrays, never through a shell with user text. Prompts are typed into the
  terminal and never placed on a command line.
- Finding outside sessions reads the process list and the CLIs' own session files and databases, read-only. Only ids,
  folders, titles, times and states are used; message text is never read from the databases, and the first and last
  64 KB of transcript files are read only to find the title and folder. Command lines stay in memory. Nothing leaves your
  machine, and agents cannot see these sessions: only you can list them or bring one in.
- A session is brought in by an id from the daemon's own scan. The program, folder and conversation never come from the
  request, and conversation ids from other programs' files must be plain ids before they reach a command line.
- Commit, merge, pull request and issue reading are human-only: agent tokens get 403. Pushes and `gh` run with
  prompts turned off and a 120 s timeout, and `gh` is started directly, never through a `.cmd` wrapper or a shell.
  Issue text is treated as data: it becomes a task description, capped at 20,000 characters.
- The daemon's URL and human token are stored in `~/.orca-difflin/daemons/<hash>.json` (mode 600 on POSIX), outside
  the project and its worktrees.

Limits, stated plainly: this is a single-user local tool. Token scopes keep well-behaved agents in their lane, but
any process running as your OS user, agents included, can read the token file directly and so gain your rights. Do not run it on a shared
account, and treat `full` permissions as giving the agent your account.

## Performance notes

Measured on Windows 11, Node 22, about 700 processes:

| Path | Before | Now | How |
| --- | --- | --- | --- |
| Terminal scrollback (512 KiB per session) | 12 MB/s with 4 KiB chunks, 1 MB/s with 256 B chunks | over 10 GB/s | chunk list instead of copying the whole buffer per chunk |
| Prompt detection on output | 3.3 s CPU per 64 MB of small writes | once per 250 ms tick while working | checked on the tick, not per chunk |
| Windows process scan | 2.2-2.4 s (PowerShell + WMI) | 17-60 ms | Win32 API over FFI (koffi) |
| Slow browser tab | unbounded send queue | at most about 4 MiB per client | output skipped, then one scrollback snapshot |

Considered and not used: xterm's WebGL renderer (227-233 fps with the DOM renderer vs 239 fps with WebGL while
streaming 1.5 MB/s, too small a gain for a GPU context per terminal), and native addons, SIMD, OpenMP or JIT kernels
(the daemon has no numeric or data-parallel loop: its time goes to I/O and child processes).

## Known issues

- Windows: stopping an agent can print `Error: AttachConsole failed` traces from node-pty's helper process into the
  daemon's output. They are harmless (node-pty 1.1.0). The daemon kills each PTY explicitly on exit because node-pty
  otherwise keeps the event loop alive.
- Windows: the token file is not ACL-restricted beyond your user profile's defaults.
- If node-pty cannot load, sessions fall back to plain pipes: agents run, but full-screen TUIs will not render.
- A daemon that is killed instead of stopped with Ctrl+C leaves its info file behind. `od` then reports that it
  cannot reach the daemon. The next `od serve` checks the recorded pid: it refuses to start while that process is
  alive and replaces the file when it is not.
- macOS, Linux and Git Bash already ship a Unix tool called `od`. If `od --help` prints octal-dump help, run
  `node <this folder>/dist/src/cli/od.js` instead, or define a shell alias for it.
- Starting an agent through the API or CLI within a moment of stopping it can return the session that is still
  shutting down. Wait until it shows as stopped, then start it again (the UI already does this).
- Not in v0.1 (see the [release plan](prd.md#13-release-plan)): MCP server, desktop packaging, remote access, per-workspace setup scripts and
  ports, and an in-app browser preview.
- The pull request and issue paths were tested against a stand-in `gh`, not against GitHub itself.
