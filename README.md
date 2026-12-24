# Orca Difflin

**Run your coding agents as a team. Watch them like an engineer, or manage them like an office.**

Orca Difflin is a local AgentOS for the agent CLIs you already use: Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode,
Kilo Code, Qwen Code, Aider and a dozen more, or any command you add. It can also pick up the sessions you already have
open in VS Code or a terminal. One daemon, one config file, and two ways to see the same team.

<p align="center">
  <img src="docs/images/office-floor.gif" width="640" alt="Animated pixel office: agents walk from their desks to the bookshelf, the terminal rack and the web window as they use tools">
</p>

<p align="center"><em>Every step on the floor is a real tool call. Reading files? They are at the bookshelf. Running tests? At the terminal rack.</em></p>

| Orca mode: the engineer's view | Difflin mode: the manager's view |
| --- | --- |
| ![Orca mode: a list of workers beside a live terminal where a worker adds rate limiting and runs the tests](docs/images/orca-terminal.png) | ![Difflin mode: the pixel office floor above a live terminal, with the team list on the right](docs/images/difflin-floor.png) |
| Each task gets its own worker in its own git worktree. You follow terminals, review diffs and merge. | A standing team shares one folder and talks by mail. A manager hands out the work, and questions land in your in-tray. |

Flip the switch at any time. Nothing restarts, nothing migrates: agents, tasks, mail and decisions are the same objects
in both.

## Why another agent tool?

**"Done" means the checks passed.** When an agent says it is finished, the daemon runs your commands (`npm test`, a
linter, anything) in that agent's workspace. If they fail, the output goes back to the agent. After three failed rounds,
you decide.

**Agents can't approve their own work.** Each agent gets a token that lets it work, message and ask, but not answer a
decision, change its checks or raise its permissions.

**You are interrupted only when it matters.** Questions, approvals, suspected loops and results to review all wait in one
place.

![The Needs you list with a result to accept, a possible loop, a question with an answer box and an approval](docs/images/orca-needs-you.png)

**Reviews go straight back to the agent.** Click a line, write a note, send. The agent that owns the change gets it.

![A diff with a review note attached to a changed line](docs/images/orca-review-note.png)

**It stays on your machine.** No account and no telemetry. The daemon listens on `127.0.0.1` only, and its state is
plain files in your project. Only the agent CLIs talk to their providers, as they always do.

## Quick start

You need [Node.js 22+](https://nodejs.org), git, and at least one agent CLI that is installed and signed in.

```sh
git clone https://github.com/Guiyom974/Orca-Difflin.git
cd Orca-Difflin
npm install
npm run build
npm link              # puts `od` on your PATH

cd /path/to/your/project
od init               # writes orca-difflin.json
od doctor             # shows which agent CLIs were found
od serve --open       # starts the daemon and opens the UI
```

Then press **New task**, describe the work, add a check such as `npm test`, and choose **Create and start**.

**On Windows** you can skip the commands: double-click `launcher.bat`, or drop a project folder on it. It installs and
builds when needed, remembers your last project, and opens the UI. Press Ctrl+C in its window to stop.

> **If `od` prints help about octal dumps:** macOS, Linux and Git Bash ship an older Unix tool with the same name. Use
> `alias od='node /path/to/Orca-Difflin/dist/src/cli/od.js'`.

## What's inside

| | |
| --- | --- |
| **Real terminals** | Each agent CLI runs in its own pseudo-terminal. Close the browser and it keeps going; come back and scroll up. |
| **Isolated work** | One git worktree and branch per task, or a shared folder when you prefer it. |
| **Task board** | Dependencies, done checks, and six columns from To do to Done. |
| **Team mail** | Agents send typed messages to each other. Long back-and-forth is stopped and shown to you. |
| **Loop guard** | Five identical tool calls in ten minutes raise one alert, not fifty. |
| **Secret redaction** | API keys, private keys and card numbers are masked before anything is written to mail, memory or logs. |
| **One set of permissions** | `supervised`, `auto-edits`, `auto`, `full` and `plan` are translated to each CLI's own flags. |
| **Ship from the diff** | Commit, merge into your branch, or open a pull request from the Changes tab. A conflicting merge is aborted and changes nothing. |
| **Tasks from issues** | Type a GitHub issue number in New task and the title and description are filled in. |
| **Sessions already open** | Agent sessions running in VS Code extensions or terminals show up under "Elsewhere on this PC", ready to continue here. |
| **Needs-you alerts** | Optional browser notifications when an agent asks something or gets stuck while the tab is in the background. |
| **A full CLI** | Everything in the UI that agents need is also an `od` command, and agents use the same one. |

<p>
  <img src="docs/images/orca-tasks.png" width="49%" alt="Task board with To do, In progress, Checking, Blocked, Done and Failed columns">
  <img src="docs/images/difflin-mail.png" width="49%" alt="Mail tab: the researcher recommends a sliding window to the engineer">
</p>

## How it fits together

```mermaid
flowchart LR
  UI["Web UI<br/>Orca or Difflin lens"] <--> D
  CLI["od CLI<br/>you and your agents"] <--> D
  D["Daemon<br/>127.0.0.1, one per project"] --> P["Agent CLIs<br/>in pseudo-terminals"]
  P -- "hooks and state reports" --> D
  D --> W["Git worktrees"]
  D --> F["Plain files<br/>tasks, mail, memory, log"]
  D --> V["Your done checks"]
```

The code is TypeScript on Node 22 with four runtime dependencies: `node-pty`, `ws`, `@xterm/xterm` and
`@xterm/addon-fit`, plus `koffi` as an optional one that makes the Windows process scan about 50 times faster. The UI
uses no framework, and all the art is drawn in code.

## Status

This is **v0.1**, an early release. What has been tested, and what hasn't:

- 115 automated tests pass on Windows 11 with Node 22, including real terminals, real git worktrees, merges and pushes
  to a local remote, and the HTTP API.
- The screenshots show the real app driven by a scripted stand-in agent. Long sessions with the actual Claude Code, Codex
  or Gemini CLIs have not been tested end to end yet. Reports are very welcome.
- Pull requests and issue import were tested against a stand-in for the GitHub CLI, not against GitHub itself.
- macOS and Linux are supported by design but have not been run yet.

Planned next: an MCP server, setup scripts and ports per workspace, an in-app browser preview, cost tracking and
scheduled triggers. The full plan is in the [product requirements](docs/prd.md).

## Security in one minute

Orca Difflin starts programs on your computer, so its server checks the host and origin of requests, requires a token for
every API call, limits request size and sends a strict content security policy.

It is a single-user tool. Agent tokens keep agents in their lane, but every agent still runs as *you*: a determined one
could read your files, including the daemon's token. Don't run it on a shared account, and treat `full` permission as
giving an agent your account. The [reference](docs/reference.md#security-model) has the details.

## Documentation

- [Reference](docs/reference.md): everyday use, configuration, agent protocol, security model, performance, known issues
- [Product requirements](docs/prd.md): the idea, the features and the roadmap
- [Research](docs/research.md): a comparison of ten open-source agent workspaces

## Development

```sh
npm run build       # server and web UI
npm test            # build, then run all tests
npm run typecheck
```

Issues and pull requests are welcome. For a bug, please include your OS, your Node version and the output of
`od doctor`, with any personal paths removed.

## Credits

The idea is a mash-up of two projects worth your time: [Orca](https://github.com/stablyai/orca) and
[Munder Difflin](https://github.com/HarnessMD/munder-difflin). It also borrows good ideas from
[Caprock](https://github.com/dspv/caprock), [herdr](https://github.com/herdrdev/herdr),
[Claude Squad](https://github.com/smtg-ai/claude-squad), [T3 Code](https://github.com/pingdotgg/t3code),
[Traycer](https://github.com/traycerai/traycer), [Emdash](https://github.com/generalaction/emdash),
[Nimbalyst](https://github.com/nimbalyst/nimbalyst) and [Vibe Kanban](https://github.com/BloopAI/vibe-kanban).

Orca Difflin is an independent project with its own code and art. It is not affiliated with or endorsed by any of them.

## License

[MIT](LICENSE)
