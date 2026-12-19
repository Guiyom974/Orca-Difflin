# AgentOS landscape: deep research on 10 open-source agent workspaces

Date: 2026-12-19. Method: shallow clone of each repository's default branch, then reading of the README, design
docs, agent-facing skills/docs and the module layout of the source tree. Feature claims below come from those files;
where a claim is only marketing copy (no code inspected) it is marked *(README)*. Products ship daily, so details
may already be out of date.

## 1. Summary table

| Project | Form factor | Stack | Licence | Core idea | Isolation | Multi-agent model |
| --- | --- | --- | --- | --- | --- | --- |
| **Orca** (stablyai) | Desktop IDE + mobile + CLI + remote server | Electron, TS, pnpm | MIT | "Bots inside your agent IDE": any CLI agent, worktrees, orchestration, bots from Slack/Linear/GitHub | Git worktree per workspace, SSH hosts, cloud VMs | Coordinator → workers with task DAG, ask/reply, decision gates (`orca orchestration …`) |
| **Munder Difflin** (HarnessMD) | Desktop app | Electron, React, Pixi.js, xterm, node-pty | MIT (art carved out) | "Run an office of AI agents": avatars on a pixel floor, an orchestrator persona, shared hive | Per-agent folder | Hive: plain-file mailboxes (FIPA-lite), blackboard, task ledger, god/orchestrator, Stop-hook inbox drain |
| **Caprock** (dspv) | Desktop + browser + phone | Go daemon + web UI | Apache-2.0 | "All your coding agents in one app": who is waiting, cost, limits | Worktree per worker | Unattended task runner with test gate (done_criteria), approvals dir, ledger |
| **Nimbalyst** | Desktop + iOS | Electron, TS, Lexical | MIT | Visual workspace: WYSIWYG editors the agent and you co-edit | Worktree per session | Parallel sessions on a session kanban |
| **herdr** | Terminal multiplexer | Single Rust binary | Apache-2.0 | "The runtime your coding agents live on" | Panes (tmux-like) | Agents drive herdr via CLI/socket: spawn panes, prompt each other, wait until blocked |
| **Claude Squad** (smtg-ai) | TUI | Go, tmux | AGPL-3.0 | Manage many agents in one terminal | Worktree per session | None (independent sessions) |
| **T3 Code** (pingdotgg) | Server + desktop/web/phone clients | TS (Effect), Bun | MIT | "Control plane for coding agents", performance-first | Worktree per thread | Hand a task from one agent to another; switch model mid-thread |
| **Traycer** | Desktop | TS (Electron), Nx | MIT | AI orchestration, unified context across providers | *(README)* | Agent-to-agent loops (debate, peer review) with a capability matrix |
| **Emdash** (generalaction) | Desktop | Electron, TS, pnpm/Nx | Apache-2.0 | Parallel agents in worktrees, local or SSH | Worktree per task | None (parallel tasks) |
| **Vibe Kanban** (BloopAI) | Local web app (`npx`) + cloud | Rust (axum) + React | Apache-2.0 | Plan on a kanban, execute in workspaces | Worktree + dev server per workspace | None; but an MCP server lets agents drive the board. **Sunsetting** (announced in README) |

## 2. The two focus projects

### 2.1 Orca (stablyai/orca)

A very large Electron monorepo (`src/main` holds ~190 modules: one per agent provider, plus `bots/`, `automations/`,
`orchestration/`, `workspaces/`, `browser/`, `computer/`, `emulator/`, `ssh/`, `relay`, `mobile/`). Highlights:

- **Any CLI agent** (30+ listed: Claude Code, Codex, Grok, Cursor, Copilot, OpenCode, Amp, Gemini/Antigravity, Pi,
  Goose, Kiro, Qwen, …) runs either as the raw terminal or as a **native chat UI**, and a conversation can move between
  the two.
- **Parallel worktrees** with split panes ("split anything": agents, terminals, browsers, diffs side by side) and
  **folder workspaces** (its AGENTS.md insists: never assume a workspace is a git worktree).
- **Orchestration** through the `orca` CLI, which agents themselves call (`skills/orchestration`). The verb set read
  from `src/cli/dispatch/handler-group-manifest.ts`: `run-create/use/current/list/show`, `send`, `check`, `reply`,
  `inbox`, `task-create/list/update`, `worker-start/show/read/stop/abandon/release/keep-open`, `approve`, `deny`.
  So: a coordinator creates a run, a task DAG, starts workers (each in its own workspace), workers `ask` and report
  `worker_done`, and **decision gates** wait for `approve`/`deny`.
- **Bots**: ask a bot in Slack, Linear or GitHub; it returns a tested PR. Each bot has `SOUL.md` and `MEMORY.md`
  (plain Markdown), schedules and triggers (cron, PR opened, check failed, webhook), memory tidy-up passes.
- **Review**: annotate exact changed lines in a diff and send the notes back to the agent; AI-drafted commits and
  PRs; failing checks and PR comments sent back to an agent to fix.
- **Run anywhere**: SSH hosts, a paired remote Orca server, per-worktree cloud VMs; mobile app for "needs you" pings.
- Also: design mode (click an element in the embedded browser, paste its HTML/CSS into the prompt), dictation, usage
  and account switching, computer use, iOS/Android emulator panes, plugin marketplace, quick-open across repos/hosts.
- Engineering culture visible in AGENTS.md: never steal focus, cross-platform first-class, remote and mobile parity,
  tests only where a silent regression is costly, golden E2E journeys.

**Strengths**: breadth, the agent-callable CLI as the integration surface, worktree discipline, review loop.
**Gaps** (for our purpose): no persistent team identity or shared memory between workers beyond bots; no visual
"who is doing what" at a glance beyond lists; no harness-run verification gate (workers report done themselves);
the product is so large that it is hard to self-host or fork.

### 2.2 Munder Difflin (HarnessMD/munder-difflin)

An Electron + React app (v0.6.0) whose design docs (`SPEC.md`, `HIVE.md`, `docs/ARCHITECTURE.md`) are unusually explicit:

- **Two data planes**: a *terminal plane* (each agent is a real CLI in a `node-pty` PTY shown with xterm.js) and an
  *event plane* (provider hooks POST lifecycle JSON to the app: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
  `Notification`, `Stop`). Hooks drive the avatars; the PTY gives byte-exact output.
- **The office floor** (Pixi.js): each agent is an avatar; tool use maps to stations (file shelf for Read/Edit,
  terminal station for Bash, web portal for fetches, MCP corner, task board, mailbox when blocked). Design rule: every
  animation must tell you something a label would not.
- **The hive** (a local git repo of plain files, **single committer** = the main process):
  `registry.json`, `board.md` (blackboard), `tasks.json`, `log.jsonl`, and per agent `identity.md`, `memory.md`,
  `inbox/`, `outbox/`, `cursor.json`. One JSON file per message, atomic rename, single writer per file.
- **FIPA-lite messages**: `act` ∈ request | inform | propose | query | agree | refuse | done, `conversation`,
  `in_reply_to`, `hops` (capped to kill ping-pong), `requires_reply`, `needs_human`.
- **Autonomous loop via the `Stop` hook**: when an agent finishes a turn, the hook returns
  `{"decision":"block","reason":<unread messages>}` so it keeps working, guarded by `stop_hook_active`.
- **Orchestrator persona** that handles routine requests and escalates critical ones (spend, deletions, scope) to
  **Ask me**.
- **Guard rails**: circuit breaker for loops, error storms and runaway spend; per-agent token caps; cost ledger from
  Claude transcripts and OTel; semantic memory search; memory reflection/condensation.
- Also: 12 engines + custom command, triggers (schedules, webhooks), Slack threads, MCP/skills catalog per agent,
  focus mode with "stop after this step", message queue for busy agents, kanban, files/editor/git tabs.

**Strengths**: legibility (you *see* the team), the hive protocol, memory-as-files, autonomy with a human gate.
**Gaps**: no worktree-per-task isolation (agents share folders), no diff review/PR loop comparable to Orca, no
verification that "done" is really done, desktop only, The Office-derived cast and licensed tileset (not reusable).

## 3. The other eight

### Caprock (dspv/caprock), Go daemon + web UI
- **Attention-first**: agents that need an answer sort first; answer Yes/No from the app, notification, menu bar, phone
  (E2E-encrypted pairing via QR), Telegram.
- **Cost and limits**: per-project cost at API list prices (labelled as estimates), warnings before plan limits,
  **pause sessions before the limit and resume after reset**.
- **Unattended tasks with a test gate** (`docs/tasks.md`): a task is a Markdown file with YAML front matter
  (`budget_usd`, `done_criteria` shell commands). When a worker says it is done, **Caprock, not the agent, runs the
  criteria** in the worker's worktree (5 min ceiling each); failure output bounces back; after 3 rounds it asks you.
  A task without criteria can never be marked done on the agent's word. `approvals/`, `verifications/`, `ledger.jsonl`.
- **Loop detector** (`internal/loop`): ≥K tool calls with the same tool and normalised input within T minutes → one
  alert per episode, with the "context tax" those repeated calls paid.
- **Redaction** (`internal/redact`): credentials and card numbers replaced by named placeholders before anything is
  stored in memory or returned over MCP; precision-first (Luhn, IBAN mod-97, distinctive key shapes).
- Searchable history that outlives Claude Code's 30-day transcript cleanup; "2nd Brain" decisions + Obsidian import;
  agents query Caprock over MCP (sessions, costs, CI); export CSV/TSV/JSON; "Fix CI with agent"; multi-machine.

### Nimbalyst, Electron monorepo with iOS app
- WYSIWYG editors that agent and human co-edit (Markdown, mockups, Mermaid, Excalidraw, CSV, data models, Monaco).
- **Red/green diff review inside the rendered document**, accept/reject per change.
- **Session kanban**: sessions linked to the files they touched, searchable and resumable.
- Task trackers the agent reads and updates; MCP client that renders tool results as widgets; extension SDK where
  every editor (built-in too) implements the same `EditorHost` contract; plain files in your repo.

### herdr, single Rust binary
- Background **server keeps terminals alive** when the client closes or SSH drops; layout restore after restart and
  **resume of agent sessions via a reported resume command**.
- **State protocol** anyone can implement (`add-herdr-support.mdx`): env `HERDR_ENV`, `HERDR_PANE_ID`,
  `HERDR_BIN_PATH`, `HERDR_SOCKET_PATH`; agents report `idle | working | blocked` with a monotonically increasing
  `--seq` so late reports cannot overwrite newer state; `release-agent` on exit.
- Agents drive herdr through CLI/socket: spawn panes, prompt each other, `agent wait` until another agent is blocked.
- Several machines in one window; keyboard prefix keys *and* mouse; plugins.

### Claude Squad, Go TUI on tmux
- Minimal and fast: `n` new session, `N` new with prompt, attach/detach, `s` commit+push, `c` **checkout = commit and
  pause the session**, `r` resume; preview/diff tabs; `--autoyes` auto-accept; **profiles** (named launch commands).

### T3 Code, TS server with desktop, web and mobile clients
- One server, every client shows the same threads; remote via LAN, Tailscale or a relay.
- **Normalised permission modes** across providers: Supervised, Auto-accept edits, Auto, Full access; per thread;
  admin-capped via managed policy; subagent approvals surface in the parent thread.
- **Git push-hook guard**: below Full access, pushing a PR that would run local `pre-push` hooks always prompts.
- Change model mid-thread; let Claude hand a task to Codex; ACP agents; performance as a feature (dropped frame = bug).

### Traycer, Electron
- **Unified context**: switch to another model/provider inside the same agent while keeping the context.
- **Agent-to-agent loops**: debate architecture, peer-review code, with a published capability matrix of what
  "reference / read transcript / deliver message" means per runtime.
- Team collaboration: shareable boards, real-time co-editing, ticket assignment to agents; cross-device sync.

### Emdash, Electron
- Auto-detects installed provider CLIs; for agents with lifecycle hooks it adds **marked hook entries to the agent's
  user config that do nothing outside app sessions** (status, notifications, resume).
- **Issue intake** from Linear, GitHub, Jira, GitLab, Asana, Featurebase, Monday, Forgejo, Plain, YouTrack.
- Diffs, PRs, CI checks and merge in one place; SSH/SFTP remote projects with credentials in the OS keychain;
  local SQLite state, optional telemetry.

### Vibe Kanban, Rust server + React (sunsetting)
- Plan with kanban issues, then start **workspaces** (branch + terminal + **dev server**) to execute them.
- Inline diff comments sent to the agent; **built-in preview browser with devtools, inspect mode and device emulation**;
  AI-written PR descriptions.
- **MCP server** (`crates/mcp`) so agents can manage the board: list/create/update/delete issues, tags, assignees,
  relationships, create workspaces and sessions, read execution status.
- Hardened local server: Host-header allow-list against DNS rebinding, `VK_ALLOWED_ORIGINS`, auto-assigned ports.

## 4. Cross-cutting patterns

1. **Bring your own agent**: every project drives the vendor CLIs the user is already signed into; none resells
   inference except Traycer (optional). PTY + xterm.js is the universal terminal plane.
2. **Worktree per unit of work** is table stakes (Orca, Squad, T3, Emdash, Vibe, Caprock, Nimbalyst). Munder Difflin
   is the outlier.
3. **Agent state** (`idle/working/blocked`) is derived from vendor hooks where they exist and from heuristics or a
   self-report protocol elsewhere (herdr formalised this best).
4. **The app's own CLI as the agent API** (Orca, herdr, Caprock MCP, Vibe MCP): agents coordinate by calling the host.
5. **Plain files for memory and tasks** (Munder hive, Orca SOUL/MEMORY, Caprock tasks/*.md, Nimbalyst).
6. **Human attention is the scarce resource**: "needs you" queues, phone pairing, notifications everywhere.
7. **Trust boundaries are under-specified** in most: few separate what an agent may do through the host API from what
   only the human may do (Caprock's "the harness runs the checks" and T3's push-hook guard are the exceptions).

## 5. What nobody does yet (opportunity for Orca Difflin)

- One engine with **two lenses**: the engineer's IDE view (Orca) and the manager's team view (Difflin) over the
  same objects, switchable at any time with one configuration.
- **Harness-run verification** combined with a **team protocol**: Munder's hive + Caprock's done-criteria gate.
- **Scoped tokens**: agents can create tasks, message and report state, but only the human can approve gates or change
  verification criteria.
- A **published, seq-ordered state protocol** (herdr) used *both* by hooks (Claude Code) and by any other agent.

Sources: the public repositories of the ten projects above (README.md, SPEC.md, HIVE.md, docs/ARCHITECTURE.md, AGENTS.md,
skills/*/SKILL.md, docs/tasks.md, docs/user/permission-modes.md, add-herdr-support.mdx, internal/loop, internal/redact,
crates/mcp).
