# Orca Difflin reference

Configuration, agent protocol, security model and known issues for v0.1. New here? Start with the
[README](../README.md).

## Everyday use

| You want to | UI | CLI |
| --- | --- | --- |
| Start a standing agent | Select it, then **Start** | `od start builder` |
| Give work to the team | **New task**, then **Create and start** | `od task create "Fix login" --criteria "npm test"` then `od task dispatch <id>` |
| Watch or type into an agent | Terminal tab | `od sessions` |
| Review what a worker changed | Changes tab: click a line to leave a note, then **Send notes** | |
| Answer questions and approvals | **Needs you** (Orca) / **In-tray** (Difflin) | `od gate list`, `od gate answer <id> <text>` |
| Switch the lens | Orca / Difflin switch | `od mode difflin` |

### Done means verified

When a task has done criteria (shell commands such as `npm test`), the agent's `od task done` does not close it. The
daemon runs the commands in the agent's workspace. Pass: the task is done. Fail: the output goes back to the agent
as mail and the task returns to "in progress". After `verification.maxRounds` failed rounds you get a gate (retry,
accept anyway, or fail). Criteria that an agent proposes need your approval before they ever run. A task without
criteria waits for you to review it.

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
- The daemon's URL and human token are stored in `~/.orca-difflin/daemons/<hash>.json` (mode 600 on POSIX), outside
  the project and its worktrees.

Limits, stated plainly: this is a single-user local tool. Token scopes keep well-behaved agents in their lane, but
any process running as your OS user, agents included, can read the token file directly and so gain your rights. Do not run it on a shared
account, and treat `full` permissions as giving the agent your account.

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
- Not in v0.1 (see the [release plan](prd.md#13-release-plan)): merge/PR flow from the Changes tab, MCP server, desktop packaging, remote access.
