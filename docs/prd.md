# Orca Difflin: Product Requirements Document

| | |
| --- | --- |
| Status | Draft v1.0 (2026-12-19) |
| Product | Orca Difflin, a local-first AgentOS |
| Lineage | Mash-up of **Orca** (stablyai/orca) and **Munder Difflin** (HarnessMD/munder-difflin), enriched with features from Caprock, herdr, Claude Squad, T3 Code, Traycer, Emdash, Nimbalyst and Vibe Kanban |
| Research | [research.md](./research.md) |
| Implementation | [this repository](../) (v0.1 scope, section 13) |

---

## 1. Vision

Run a team of coding (and non-coding) agents on the subscriptions you already pay for, on your own machine, and
look at that team **the way the moment needs**:

- **Orca mode** is the engineer's view: workspaces, terminals, diffs, task graphs, reviews, pull requests.
- **Difflin mode** is the manager's view: an office floor where every agent is a character at a desk, walking to the
  station that matches what it is doing, with mailboxes, a task board and an "Ask me" queue.

Both modes are **lenses over one engine and one configuration file**. Switching mode never migrates data, never
restarts agents and never needs a second config: the same agents, tasks, messages and gates appear in both.

## 2. Goals and non-goals

### Goals
1. G1: One engine, two lenses, one config file (`orca-difflin.json`) with a single `mode` switch.
2. G2: Any CLI agent runs as a real terminal process (PTY), in an isolated git worktree or a plain folder.
3. G3: Agents collaborate through a host-mediated protocol: tasks with dependencies, typed messages, decision gates.
4. G4: "Done" means verified: the harness, not the agent, runs the done criteria.
5. G5: The human is interrupted only when it matters, and can always see who is working, blocked or idle.
6. G6: Everything is plain files on disk and local by default; no account, no telemetry.
7. G7: Secure by default: localhost only, scoped tokens, agents cannot approve their own gates.

### Non-goals (v1)
- Reselling model access or hosting inference.
- Replacing the vendor CLIs (Claude Code, Codex, Gemini CLI, …): they are the runtime; Orca Difflin is the OS around them.
- A full code editor (open files in the user's editor instead; viewers only).
- Multi-tenant cloud service. Team sharing is a later, self-hosted concern.
- Re-using The Office characters, names or LimeZu tilesets from Munder Difflin: all art is original and drawn in code.

## 3. Users and jobs to be done

| Persona | Job | Mode they live in |
| --- | --- | --- |
| Solo engineer running 3 to 10 agents | "Split this feature across agents, keep them out of each other's way, review and merge the results." | Orca |
| Tech lead / founder | "Know at a glance who is stuck, what it costs, and answer only the questions that need me." | Difflin |
| Operator of non-code work (research, writing, ops) | "Hire a researcher and a writer, give them a brief, get a report back." | Difflin |
| Agent (Claude Code, Codex, …) | "Find my task, ask a peer, report state, declare done." | Either (via `od` CLI) |

## 4. Product concept: one engine, two lenses

### 4.1 Shared object model
Every object exists once in the engine. The two modes name and present them differently.

| Core object | Orca mode presents it as | Difflin mode presents it as | Origin |
| --- | --- | --- | --- |
| **Agent** (identity, role, engine, memory) | Worker / bot profile | Employee at a desk with a face | Orca bots (SOUL/MEMORY.md), Munder identity/memory |
| **Session** (a PTY running an engine) | Terminal tab in a split pane | The character's live terminal (focus mode) | Both |
| **Workspace** (git worktree or folder) | Workspace in the sidebar | The agent's desk / room | Orca worktrees |
| **Task** (DAG node with done criteria) | Orchestration task / run | Card on the office kanban | Orca task DAG, Munder tasks.json, Caprock tasks |
| **Message** (FIPA-lite speech act) | `ask` / `reply` / inbox | Mail between desks | Munder hive, Orca ask/reply |
| **Gate** (a decision only the human makes) | Decision gate: approve / deny | "Ask me" pile on the manager's desk | Orca gates, Munder Ask me |
| **Orchestrator** (an agent with role `orchestrator`) | Coordinator agent | The floor manager | Orca coordinator, Munder god agent |
| **Event** (state change, tool call, alert) | Activity feed, tool waterfall | Avatar movement and speech bubbles | Munder event plane |

### 4.2 What the mode switch changes
The mode is a **lens plus a set of default policies**. It never changes stored data.

| Policy | `orca` default | `difflin` default |
| --- | --- | --- |
| Home screen | Workspaces sidebar + split panes (terminal / diff / tasks) | Office floor canvas + roster + Ask me |
| New task without assignee | Dispatch an **ephemeral worker** in a **new worktree** per task | Route to the **orchestrator**, which assigns a **persistent agent** |
| Worker lifetime | Released after its task is verified | Persistent; keeps memory across tasks |
| Workspace isolation | `worktree` | `folder` per agent (worktree optional) |
| Default permission mode | `auto-edits` | `supervised` |
| Notifications emphasis | Diffs ready for review, failing checks | Agents blocked, mail waiting, questions for you |

Each policy can be overridden in the single config under `modes.<mode>`; anything not overridden falls back to the
shared top-level value.

## 5. Single configuration

One file at the project root: `orca-difflin.json`. Validated on load (unknown keys rejected, every value
range-checked); the app writes it back atomically when you change a setting in the UI.

```jsonc
{
  "version": 1,
  "mode": "orca",                       // "orca" | "difflin": the only switch between the two products
  "project": { "name": "my-app" },
  "server": { "host": "127.0.0.1", "port": 4317 },
  "engines": {
    "default": "claude",
    "custom": [ { "id": "aider-local", "name": "Aider (Ollama)", "command": "aider", "args": ["--model", "ollama_chat/qwen3"] } ]
  },
  "permissions": { "default": "auto-edits" },      // supervised | auto-edits | auto | full | plan
  "workspaces": { "isolation": "worktree", "branchPrefix": "od/" },
  "orchestrator": { "id": "manager", "name": "Wren", "engine": "claude" },
  "agents": [
    { "id": "researcher", "name": "Ada", "role": "Researcher", "engine": "claude", "brief": "Finds and cites sources." },
    { "id": "builder",    "name": "Rui", "role": "Engineer",   "engine": "codex",  "brief": "Implements tasks with tests." }
  ],
  "verification": { "maxRounds": 3, "timeoutSec": 300, "defaultDoneCriteria": ["npm test"] },
  "guards": { "maxHops": 6, "loop": { "repeats": 5, "windowMin": 10, "action": "gate" } },
  "modes": {
    "orca":    { "permissions": { "default": "auto-edits" }, "workspaces": { "isolation": "worktree" } },
    "difflin": { "permissions": { "default": "supervised" }, "workspaces": { "isolation": "folder" }, "floor": { "theme": "office" } }
  }
}
```

Rules:
- C1: `mode` is the only field that differs between "an Orca user" and "a Difflin user".
- C2: Effective config = deep merge of top level and `modes[mode]` (mode wins). The merge is shown in Settings.
- C3: Secrets never live in this file; API keys go to the OS keychain (v0.2) or the environment.
- C4: Changing `mode` in the UI or with `od mode <orca|difflin>` rewrites only that field.

## 6. Functional requirements: the core mash-up (Orca + Munder Difflin)

Priority: **P0** = v0.1 (built now), **P1** = v0.2, **P2** = v1.0. Source in brackets.

### 6.1 Engines and sessions
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-ENG-1 | Built-in engine registry (Claude Code, Codex, Gemini CLI, OpenCode, Aider, plus custom commands) with PATH detection and an install hint when missing. | P0 | Orca, Munder |
| F-ENG-2 | Each session is a real PTY running the engine CLI in its workspace; output streams to xterm.js; the user can type into it. | P0 | Both |
| F-ENG-3 | Prompts are delivered by writing to the PTY (never by building a shell command line from prompt text). | P0 | Munder send-keys, security |
| F-ENG-4 | Interrupt (Esc), stop, restart a session; scrollback kept in the daemon so the UI can detach and reattach. | P0 | Munder, herdr |
| F-ENG-5 | Chat view of the same session (structured transcript), switchable with the terminal without losing context. | P2 | Orca native chat |
| F-ENG-6 | Per-agent model choice and per-agent engine (one office mixes engines). | P0 | Munder |

### 6.2 Workspaces and git
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-WS-1 | Create a git worktree per task/agent at `.orca-difflin/worktrees/<id>` on branch `od/<id>`; folder workspaces when the project is not a git repo or isolation is `folder`. | P0 | Orca, Squad |
| F-WS-2 | Diff view of a workspace against its base; click a changed line to attach a note; "Send notes" delivers them to the agent. | P0 | Orca annotate-diff, Vibe |
| F-WS-3 | Remove a workspace (refuses when there are uncommitted changes unless forced by the human). | P0 | Orca |
| F-WS-4 | AI-drafted commit message, commit, push, open PR; send failing checks / PR comments back to the agent. | P1 | Orca, Emdash, Caprock |
| F-WS-5 | Split panes (terminal, diff, browser, viewer) shaped per task; quick-open across workspaces. | P1 | Orca |
| F-WS-6 | Remote hosts over SSH; workspace on a remote machine. | P2 | Orca, Emdash, herdr |

### 6.3 Team, hive and messaging
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-HIVE-1 | Agent homes on disk: `hive/agents/<id>/identity.md`, `memory.md`, `inbox/`, `outbox/`; `hive/PROTOCOL.md` explains the protocol to agents. | P0 | Munder, Orca bots |
| F-HIVE-2 | Messages use the FIPA-lite schema (`act`, `conversation`, `inReplyTo`, `hops`, `requiresReply`, `needsHuman`); one JSON file per message, written atomically. | P0 | Munder |
| F-HIVE-3 | The daemon is the single router and single writer of other agents' inboxes; agents send via `od send` or by dropping a file in their `outbox/`. | P0 | Munder |
| F-HIVE-4 | Hop cap: a message past `guards.maxHops` becomes a gate instead of being delivered. `to: "human"` always becomes a gate. | P0 | Munder |
| F-HIVE-5 | Inbox drain: Claude Code `Stop` hook returns `{"decision":"block","reason":…}` with unread mail (respecting `stop_hook_active`); other engines get mail typed in when they turn idle. | P0 | Munder |
| F-HIVE-6 | Append-only `hive/log.jsonl` event log; activity feed in the UI. | P0 | Munder |
| F-HIVE-7 | Shared blackboard `board.md` with the orchestrator as single scribe; memory search (text, then semantic); memory condensation passes. | P1 | Munder, Orca memory tidy-up |

### 6.4 Tasks and orchestration
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-TASK-1 | Tasks with id, title, body, status (`todo → doing → verifying → done`, plus `blocked`, `failed`), assignee, dependencies (DAG), done criteria; a task is *ready* when all dependencies are done; cycles are rejected. | P0 | Orca, Munder, Caprock |
| F-TASK-2 | Dispatch a task: Orca policy creates a worktree + worker session; Difflin policy delivers it to the assigned persistent agent's inbox. | P0 | Orca, Munder |
| F-TASK-3 | Kanban board (both modes) and a DAG/list view (Orca mode). | P0 | Munder, Vibe, Nimbalyst |
| F-TASK-4 | Orchestrator agent briefed with the `od` CLI so it can create tasks, dispatch them and message peers. | P0 | Orca coordinator, Munder god |
| F-TASK-5 | Runs: group tasks under a run with a goal; run summary when all tasks are done. | P1 | Orca runs |

### 6.5 Human in the loop
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-GATE-1 | Gates: question / approval / loop alert / verification exhausted; the human answers in the UI or with `od gate approve|deny|answer`; the answer is delivered back to the asking agent as a message. | P0 | Orca gates, Munder Ask me |
| F-GATE-2 | A "Needs you" counter is always visible; blocked agents sort first. | P0 | Caprock, herdr |
| F-GATE-3 | Desktop notifications; phone pairing; Slack / Telegram replies. | P1/P2 | Orca, Caprock, Munder |

### 6.6 The Difflin office floor
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-FLOOR-1 | A pixel office drawn in code: one desk per agent, stations (file shelf, terminal, web portal, tool corner, task board, mailbox). Original characters generated from a seed (hair, skin, shirt). | P0 | Munder (art re-made) |
| F-FLOOR-2 | Avatars move to the station that matches the current tool (Read/Edit → shelf, Bash → terminal, Web* → portal, mcp__* → tool corner, Todo/Task → board), sit at the desk when idle, wave at the mailbox when blocked, grey out when exited. | P0 | Munder |
| F-FLOOR-3 | Click an avatar to open its terminal, mail and memory; keyboard accessible roster mirrors the canvas (the canvas is never the only way to reach an agent). | P0 | Munder, a11y |
| F-FLOOR-4 | Reduced motion: avatars teleport instead of walking. | P0 | a11y |

### 6.7 Automation and integrations
| ID | Requirement | Pri | Source |
| --- | --- | --- | --- |
| F-AUTO-1 | Triggers: cron schedules and webhooks that create tasks or prompt an agent. | P1 | Orca automations, Munder triggers |
| F-AUTO-2 | Bots answering from Slack / Linear / GitHub threads. | P2 | Orca bots, Munder Slack |
| F-AUTO-3 | Per-agent MCP servers and skills from a catalog. | P1 | Munder, Orca |
| F-AUTO-4 | Embedded browser with design mode (click element → paste HTML/CSS into the prompt). | P2 | Orca |

## 7. Enrichment: functionality from the other eight frameworks

Features that neither Orca nor Munder Difflin provides (or provides only partially), adopted into Orca Difflin.

| ID | Feature | From | Pri | Why it matters here |
| --- | --- | --- | --- | --- |
| E-1 | **Harness-run verification gate**: when an agent declares a task done, the daemon runs the task's `doneCriteria` shell commands in the agent's workspace (timeout each); failure output bounces back to the agent; after `maxRounds` failures a gate asks the human. A task with no criteria is never auto-verified; it waits for human acceptance. | Caprock | **P0** | Makes "done" trustworthy across a whole team. |
| E-2 | **Criteria are human-owned**: criteria proposed by an agent are stored as `proposedCriteria` and only count after the human approves them. | Caprock + new | **P0** | Stops an agent from verifying itself with `true`. |
| E-3 | **Loop detector**: ≥ K pre-tool events with the same tool and normalised input within T minutes raise one alert per episode, as a gate ("Stop it / Let it continue"). | Caprock, Munder breaker | **P0** | Runaway agents drain budgets silently. |
| E-4 | **Secret redaction** before anything is written to memory, the event log or message bodies (API key shapes, PEM blocks, Luhn-valid card numbers, `password=` pairs). | Caprock | **P0** | Memory spreads to other agents; a leaked key spreads with it. |
| E-5 | **Seq-ordered state protocol** for any agent: `od report --state idle|working|blocked --seq N`; reports with a non-increasing seq are ignored; env `OD_URL`, `OD_TOKEN`, `OD_SESSION_ID`, `OD_CLI` in every session. Claude Code hooks use the same path. | herdr | **P0** | One protocol for hooked and hook-less agents. |
| E-6 | **`od wait <agent> --until idle|blocked`**: block until another agent reaches a state (with timeout). | herdr | **P0** | Lets an orchestrator sequence work without polling. |
| E-7 | **Persistent daemon**: sessions live in the daemon; closing the browser never stops agents; the UI reattaches with scrollback. | herdr, T3 | **P0** | Walk away, come back. |
| E-8 | **Normalised permission modes** (Supervised, Auto-accept edits, Auto, Full, Plan) mapped to each engine's own flags, per agent and per mode. | T3 Code | **P0** | One mental model over many CLIs. |
| E-9 | **Profiles / custom engines**: any command line becomes an engine. | Claude Squad | **P0** | Long-tail agents and local models. |
| E-10 | **Scoped tokens**: the human token can do everything; agent tokens can report state, message, create/update tasks and declare done, but cannot approve gates, change criteria or config. | New (gap in all) | **P0** | Agents must not be able to approve their own work. |
| E-11 | **Hardened localhost server**: Host-header allow-list (anti DNS-rebinding), Origin check on state-changing requests and WebSocket upgrades, CSP, body cap, HttpOnly SameSite=Strict UI cookie. | Vibe Kanban | **P0** | The daemon can spawn processes; it must not be drivable by a web page. |
| E-12 | **Park / resume (checkout)**: commit the workspace and pause the session, resume later. | Claude Squad | P1 | Free up the machine without losing work. |
| E-13 | **MCP server** exposing tasks, messages, gates and session state to any MCP-capable agent (same scopes as agent tokens). | Vibe Kanban, Caprock | P1 | Agents that prefer tools over CLIs. |
| E-14 | **Cost and plan-limit awareness**: per-agent/project spend estimate from transcripts, warn before limits, pause and resume after reset. | Caprock, Munder | P1 | Subscriptions have ceilings. |
| E-15 | **Issue intake** from GitHub, Linear, Jira, GitLab into tasks. | Emdash, Orca | P1 | Work starts where tickets live. |
| E-16 | **Per-hunk accept/reject** of agent edits in rendered documents (Markdown, Mermaid, CSV). | Nimbalyst | P1 | Non-code deliverables need review too. |
| E-17 | **Session kanban**: sessions linked to the files they touched; searchable history that outlives the vendor's transcript cleanup; export CSV/JSON. | Nimbalyst, Caprock | P1 | Find any past answer. |
| E-18 | **Agent-to-agent review loops**: "peer review" and "debate" templates that pair two agents (optionally different engines) with a hop budget. | Traycer | P1 | Cross-model review catches more. |
| E-19 | **Hand a task to another engine / switch model mid-task** with a context hand-off note. | T3 Code, Traycer | P1 | Use the best model for each step. |
| E-20 | **Dev server + preview browser per workspace** with inspect mode. | Vibe Kanban, Orca | P2 | Visual verification of UI work. |
| E-21 | **Push-hook guard**: below Full access, a push that would run local git hooks always asks the human. | T3 Code | P1 | Hooks are code execution. |
| E-22 | **Marked, inert hook entries**: hook config written only to the workspace's `.claude/settings.local.json`, tagged, backed up, removable; it does nothing outside Orca Difflin sessions. | Emdash, Munder | **P0** | Never surprise the user's own setup. |
| E-23 | **Phone pairing with E2E encryption**, multiple machines in one window. | Caprock, herdr, T3 | P2 | Answer gates away from the desk. |
| E-24 | **TUI client** (`od tui`) for SSH sessions. | Claude Squad, herdr | P2 | No browser on servers. |
| E-25 | **Extension SDK**: editors and panels implement one host contract (built-ins included). | Nimbalyst, Orca plugins | P2 | Community growth. |

## 8. Mode behaviour in detail

### 8.1 Orca mode
1. The user creates a task ("Add rate limiting to /login", criteria `npm test`) or asks the orchestrator to split a goal.
2. **Dispatch**: a worktree `od/<task-id>` is created; a worker session starts with the task's engine and permission
   mode; the brief (task + protocol) is typed in.
3. The worker works; state is visible in the sidebar (working / blocked / idle). Questions become gates.
4. The worker runs `od task done <id>`; the daemon runs the criteria (E-1). Failures go back to the worker.
5. On success the task is `done`; the diff is ready for review with line notes (F-WS-2); commit/PR is P1.

### 8.2 Difflin mode
1. The user hires agents (roster in the config), each with a role, brief, engine and face.
2. The user tells the floor manager (orchestrator) what they want, in plain words.
3. The manager creates tasks and assigns them; assignment is mail (`act: request`) into the agent's inbox.
4. Agents walk to stations as they use tools; they mail each other; blocked agents wave at the mailbox.
5. Anything critical lands in **Ask me**. Done tasks pass the same verification gate.

## 9. Architecture

```
 Browser UI (lens: orca | difflin)          od CLI (human or agent)          Claude Code hooks
   │  HTTPS-less localhost, cookie            │ Bearer token (scoped)            │ od hook <Event> (stdin JSON)
   ▼                                          ▼                                  ▼
 ┌──────────────────────────── Orca Difflin daemon (Node.js, one per project) ─────────────────────────────┐
 │ HTTP API + WebSocket ── auth (scoped tokens, Host/Origin checks, CSP, body cap)                         │
 │ Config (single file, validated, mode lens)     EventBus ── log.jsonl (redacted)                         │
 │ EngineRegistry ── SessionManager (node-pty, ring-buffer scrollback, state machine with seq)             │
 │ WorkspaceManager (git worktree / folder)       Hive (agent homes, router, inbox/outbox, FIPA-lite)      │
 │ TaskStore (DAG, dispatch, verification runner) GateStore (human decisions)   LoopDetector (guards)      │
 └─────────────────────────────────────────────────────────────────────────────────────────────────────────┘
   │ spawns                                    │ files
   ▼                                           ▼
 claude / codex / gemini / … in PTYs         <project>/.orca-difflin/{hive,tasks.json,gates.json,worktrees}
```

- **Runtime**: Node.js 22 LTS, TypeScript (strict). Dependencies kept minimal: `node-pty` (PTY, prebuilt binaries),
  `ws` (WebSocket), `@xterm/xterm` + `@xterm/addon-fit` (terminal UI). No UI framework in v0.1: plain TypeScript
  modules and DOM APIs (`textContent` only), CSS custom-property tokens.
- **Two data planes** (from Munder Difflin): the terminal plane (PTY bytes over WebSocket) and the event plane
  (hooks and `od report` → state machine → events). The UI is event-driven; terminals are byte-exact.
- **Single writer**: only the daemon writes `tasks.json`, `gates.json`, other agents' inboxes and the log.
- **One daemon per project**; its URL and human token go to `~/.orca-difflin/daemons/<sha256(root)[:16]>.json`,
  outside the project so no agent worktree or commit can contain them. `.orca-difflin/` (state, worktrees) and
  `.claude/settings.local.json` (installed hooks) are added to `.git/info/exclude` so nothing leaks into commits.

## 10. Security and trust model

| Threat | Control |
| --- | --- |
| A web page drives the daemon (CSRF, DNS rebinding) | Bind 127.0.0.1; Host header must be `127.0.0.1:<port>` or `localhost:<port>`; Origin must match on every mutation and on WebSocket upgrade; UI auth is an HttpOnly, SameSite=Strict cookie obtained from a sign-in URL whose token changes on every daemon start. |
| An agent approves its own work or escalates privileges | Scoped tokens (E-10): agent tokens cannot answer gates, set criteria, edit config or kill other agents' sessions. |
| Agent self-verification | Criteria are human-owned (E-2); the daemon runs them, not the agent. |
| Command injection through prompts | Prompts are written to the PTY, never interpolated into a command line; engine args come from the validated config; `.cmd`/`.bat` engines on Windows reject cmd metacharacters in args. |
| Path traversal via ids | All ids match `^[a-z0-9][a-z0-9-]{0,63}$`; every path is resolved and confined to the project's data root. |
| Secrets spreading through memory/logs | Redaction (E-4) on memory writes, message bodies and the event log. |
| Resource exhaustion | Request body cap (1 MiB, 413 above), scrollback cap per session, verification timeouts, max sessions. |
| Information leaks in errors | JSON errors with generic messages; details only in the daemon log. |
| Headers | `Content-Security-Policy` (self only; `style-src 'unsafe-inline'` is required by xterm.js), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'`, `Cross-Origin-Opener-Policy: same-origin`. |
| Static file exposure | Explicit allow-list map of served files; the project directory is never served. |

Known limitations (v0.1):

- The daemon info file holds the human token (mode 600 on POSIX; on Windows it relies on the user profile ACLs).
  The token is regenerated on every daemon start.
- Scoped tokens stop well-behaved and confused agents, not a determined one: every agent runs as the same OS user
  and could read the info file. Real isolation needs per-agent OS users or containers (v1.0 candidate).

## 11. Non-functional requirements

| ID | Requirement |
| --- | --- |
| NFR-1 | Platforms: Windows 10/11, macOS 13+, modern Linux. Paths, shells and `.cmd` shims handled per platform. |
| NFR-2 | Performance: UI stays at 60 fps with 15 agents on the floor; terminal output batched per animation frame; event fan-out O(clients). Daemon idle CPU < 1 %. |
| NFR-3 | Accessibility: WCAG 2.2 AA; full keyboard operation; the floor canvas has a list equivalent; visible focus; `prefers-reduced-motion` honoured; 4.5:1 text contrast in every theme. |
| NFR-4 | Responsive from 375 px: panels stack, floor scales. |
| NFR-5 | Themes: Orca lens (dark default, light available), Difflin lens (light default, dark available). |
| NFR-6 | Reliability: atomic writes (temp file + rename) for every JSON store; corrupt store files are moved aside, never silently overwritten. |
| NFR-7 | Privacy: no telemetry; nothing leaves the machine except what the agent CLIs themselves send to their providers. |
| NFR-8 | Docs: README with install, quick start, config reference and the agent protocol. |

## 12. Agent protocol (what agents see)

Every session gets these environment variables: `OD_URL`, `OD_TOKEN` (agent-scoped), `OD_SESSION_ID`,
`OD_AGENT_ID`, `OD_CLI` (the exact command to run the CLI) and `PATH` prefixed with `.orca-difflin/bin` where an
`od` shim lives.

```text
od whoami                                   # my agent id, session, task
od report --state working|idle|blocked [--message M] [--seq N]
od task list [--ready] | od task show <id>
od task create --title T [--body B] [--deps a,b] [--assignee x] [--criteria "cmd"]   # criteria become proposals
od task done <id> [--note N]                # triggers harness verification
od send --to <agent|human|broadcast> --act request|inform|query|propose|agree|refuse|done --subject S [--body B] [--reply-to ID]
od inbox                                    # unread mail (marks delivered)
od ask --question Q                         # creates a gate for the human; the answer arrives as mail
od wait <agent> --until idle|blocked [--timeout 600]
```

Hooks (Claude Code): `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, each
`od hook <Event>`; the CLI reads the hook JSON from stdin, posts it, and prints the daemon's decision (Stop → inbox
drain).

## 13. Release plan

### v0.1 (this repository)
P0 rows of sections 6 and 7: daemon, single config with mode lens, engine registry with permission mapping, PTY
sessions with persistent scrollback, worktree/folder workspaces, diff with line notes, hive (homes, FIPA-lite mail,
router, outbox polling, hop cap, Stop-hook drain, idle injection), tasks DAG with dispatch, harness verification with
human-owned criteria, gates, loop detector, redaction, seq-ordered state protocol, `od wait`, scoped tokens, hardened
server, CLI, web UI with both lenses (Orca: sidebar + terminal/diff/tasks; Difflin: pixel floor + roster + mail +
board + Ask me).

### v0.2
Commit/PR + CI fix loop (F-WS-4), triggers (F-AUTO-1), MCP server (E-13), cost and limits (E-14), issue intake (E-15),
park/resume (E-12), push-hook guard (E-21), blackboard + memory search (F-HIVE-7), runs (F-TASK-5), peer-review
templates (E-18), notifications.

### v1.0
Chat view (F-ENG-5), remote hosts (F-WS-6), phone pairing (E-23), Slack/Linear bots (F-AUTO-2), preview browser
(E-20), TUI (E-24), extension SDK (E-25), per-hunk document review (E-16).

## 14. Success metrics
- Time from "install" to "first agent working in a worktree" < 5 minutes.
- ≥ 90 % of tasks marked done pass their criteria on a re-run (verification is real).
- Median human interruptions per completed task < 1.
- Zero gate approvals possible with an agent token (tested).

## 15. Risks and open questions
| Risk | Mitigation |
| --- | --- |
| Vendor hook formats drift | Hooks are optional; output-heuristic + `od report` fallback; hook payload parsing tolerant. |
| PTY prompt delivery timing differs per engine | Deliver after the first quiet period; per-engine `readyPattern` override. |
| The office metaphor reads as a toy | Every animation maps to a real state or tool (F-FLOOR-2); the list view is always one click away. |
| Scope: Orca alone is a very large product | Strict P0/P1/P2; v0.1 proves the engine and both lenses. |
| Naming and IP | "Orca" is stablyai's product name and "Difflin" echoes a parody of a TV brand: the name credits the two projects that inspired this one. Independent project, not affiliated with or endorsed by either; the name may change. No Office characters or licensed tilesets are used. |

Open questions: should the floor manager be allowed to spend (P1 cost caps)? Team mode (shared board over a
self-hosted server) before or after mobile?
