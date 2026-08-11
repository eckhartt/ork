# ork — Design Doc v1.0

*Project: **ork** (repo registered). CLI: `ork`. Planning agent: the Warboss.*
*Status: handoff-ready. Consolidated from the initial planning session, 11 Aug 2026. All decisions below are locked unless marked as a leaning or deferred.*

## Vision

A desktop control plane for AI-assisted development. The human sees the entire development effort as a canvas of connected, nested nodes — plans, specs, research, sessions, features — and directs the flow from there. Agents participate as first-class citizens: a planning agent decomposes work and maintains the graph, worker sessions execute in isolated environments, and any agent can pull the context it needs on demand. The tool is personal, opinionated, and built for one user's workflow.

The core bet: context assembly, not session management, is where agentic development actually fails. The product is therefore a durable *context graph* over real development artifacts, not another parallel-session runner.

## Principles

**Git is the database; GitHub is a peripheral.** All graph structure and content live in git on a dedicated branch. GitHub's only roles are hosting pull requests and serving as the remote. The data layer is forge-agnostic.

**The app must be deletable with nothing lost.** Everything durable is reconstructable from the repository. Local state is strictly cache, with one named exception (raw session logs, below).

**Never store what the graph can compute.** Blocked status derives from `blocks` edges; timestamps derive from ULIDs and git history. Stored copies of computable facts drift.

**Types are behavioral contracts, not content labels.** A node type exists only when the app or an agent branches on it. The permission/lifecycle envelope defines a type; prompt content varies within one.

**Branch for competing versions of the same data, never to represent parallelism the model already expresses.** Concurrent plans are sibling subtrees on one branch. A branch of the orchestrator branch is reserved for genuine whole-graph restructures.

**The canvas is a lens.** All data remains legible and useful — to humans and agents — with zero tooling: markdown files, git, a folder you can grep.

**One data plane.** The daemon's WebSocket/HTTP API is the sole data plane for every client; Tauri IPC carries shell chrome only (menus, dialogs, window state). The desktop window is merely client #1 — which is what makes served remote viewers nearly free.

## Architecture

A desktop app with a TypeScript webview frontend and a single Node daemon process at its core. The daemon owns everything with weight: the graph library and serialized writer queue, the socket API, git operations (shelling out to system git), session lifecycle and the Agent SDK runtime, filesystem watching, and PTYs via node-pty. This follows from two hard constraints: the Agent SDK requires a Node runtime and cannot run in a webview, and the core graph library is already TypeScript — a Rust sync daemon would have meant reimplementing it. The shell is Tauri: a thin Rust chassis — window management, tray, supervising the daemon as a sidecar. The daemon is never pkg-compiled (native modules and the SDK's subprocess spawning break inside snapshot binaries); the chassis spawns system Node with the daemon script. One tripwire guards the choice: the step-0 webview spike. Only a failed spike vetoes Tauri, and the escape is a weekend port of the chassis alone to Electron, since the daemon is identical in both worlds.

The app hosts a local API on a Unix domain socket. Three clients consume it: the canvas UI in-process, the planning agent (the Warboss) through in-process SDK tools, and the `ork` CLI as a thin client. Worker sessions receive `ORK_SOCKET` in their environment when spawned. All graph mutations flow through this API into a single serialized writer queue; there is exactly one path to a commit on the data branch.

Execution environments sit behind a pluggable executor interface. v1 ships one implementation: local git worktrees, one per feature node, with Claude Code sessions run via the Agent SDK streaming structured events back into app panes. The contract is designed so a remote implementation (Fly.io Sprites) is a second backend later, not a rewrite: the app never reaches into a workspace's filesystem directly and never supervises an agent process ad hoc — it talks to sessions only through the event stream and a narrow capability surface (spawn, prompt, interrupt, permission-respond, attach PTY, collect artifacts).

Worker-facing tooling is CLI-first. MCP is deliberately not the agent interface: tool schemas cost context in every session, while a CLI costs nothing until invoked and composes with the shell agents already live in. An MCP adapter over the same socket API remains a cheap future option for external clients. The CLI's `--json` output, exit codes, and help text are treated as a public API and designed with the same care as tool schemas. `ork write-skill` installs the tool's skill file into per-agent directories (`~/.claude/skills/`, `.claude/skills/`, etc.), following the gh-issue-sync convention.

Two API surfaces with distinct privileges. The Unix domain socket carries the full API — UI, CLI, planner, mutations, session spawning. A TCP/HTTP listener (deferred feature) carries a strictly read-only projection: the static frontend bundle plus a read-only WebSocket subscription, gated by a bearer token embedded in the share link. Mutation and spawn endpoints do not exist on TCP. Live fan-out to multiple viewers rides the same pub/sub channel the desktop UI already needs; network exposure is delegated to Tailscale Serve (tailnet) or Funnel (temporary public HTTPS) rather than any code of ork's own. Viewers can spectate live session event streams — a benefit of streaming structured events instead of raw PTYs. Hardening on both surfaces: the Unix socket is mode 0600 with per-session capability tokens, so worker sessions get read access plus their own session's operations but cannot spawn siblings (containing both mischief and runaway spend); share tokens are machine-local app state — never on the branch — expiring by default and revocable via `ork share revoke`. A share link exposes the whole graph read-only; per-subtree scoping is explicitly out of scope until someone other than the author needs it.

## Data model

All durable state lives on an orphan branch named `orchestrator` — no shared history with main, nothing to rebase, its own append-only history serving as the audit log of how the plan evolved. The branch is fully self-contained:

```
manifest.json      # { "format": 1 } — single integer, no semver
config.yml         # taxonomy, per-type rules, session profiles, edge semantics
prompts/           # per-type session prompt templates
nodes/             # one markdown file per node
layout/            # presentation state, one file per canvas
assets/            # images, mockups, diagrams
```

The format version travels in the same commit as the data it describes. A migration is one atomic commit: rewrite files, bump manifest. Every checkout at every point in history is internally consistent; a botched migration is one revert. Config is policy and lives here too, for the same atomicity reason — a taxonomy change and the node retyping it requires must be one commit. Main's required footprint is zero; discovery is the existence of the branch, created by `ork init`.

### Node files

Filename: `<ulid>-<slug>.md`. The ULID is the canonical identity, generated at birth, never derived from any external system. The slug is frozen at creation and never renamed; slug rot is accepted in exchange for zero path churn. ULID-first sorting makes `ls` chronological.

```yaml
---
id: 01J9F3ZK8Q2W7XW5B6N7M8P9RS
type: feature            # validated against config.yml
title: Payment retry logic
status: active           # idea | active | done | archived
parent: 01J9F3ZJH0K4D2M1V8C6T3E9XA
edges:
  - to: 01J9F3ZKQ4T7N2R8W3H6D1M5YB
    type: implements
bindings:
  pr: 142
  branch: feat/payment-retry
meta:
  estimate: L
---
Body is pure content. No H1 repeating the title.
```

Title is authoritative in frontmatter, not the body. There are no timestamps: creation time is in the ULID, update history is `git log`, and an `updated:` field would be a merge-conflict magnet. Status is a four-value enum; `blocked` is deliberately absent because it derives from incoming `blocks` edges from non-done nodes. Bindings hold repo-truths only (`pr`, `branch`); worktree paths and live session handles are machine-local app state and never touch the branch. The core schema is closed; anything experimental or type-specific goes under `meta:` and is promoted only once proven.

Editor panes treat frontmatter as machine-owned: the body is freely editable, frontmatter renders as chrome and is mutated only through the API. Hand-edited YAML is the likeliest corruption vector in the whole system, so the editor never offers it raw.

Hierarchy is the `parent` field and it is authoritative — a single tree, with the canvas rendering the children of the focused node. Any node may be a parent. Edges are directed and typed, stored inline on the source node; the app maintains the reverse index in memory. Seed vocabulary: `relates`, `implements`, `supersedes`, `blocks`. Which edge types the planner traverses during context assembly is declared per-type in config.

Presentation state (positions, sizes, zoom, collapse) is committed to `layout/` with coalesced writes — on idle or canvas close, never per drag — because spatial arrangement is user intent and must survive reinstalls, but its churn must not pollute semantic diffs. Layout schema cribs field names from Obsidian's JSON Canvas spec (`width`, `height`, `fromSide`, `toSide`, groups, color); JSON Canvas itself is an export projection (`ork export canvas`), never a source of truth.

### Node types (v0)

`feature` is the spine: the unit of intent that gets a code branch, a worktree, PR/branch bindings, completion semantics, and planner decomposition. `doc` absorbs all prose artifacts — plans, specs, ideation, review writeups — which behave identically; flavors distinguish by title or `meta.kind`. `research` has the most distinct envelope in the system: read-only tool permissions, no worktree, `bindings.pr` invalid, done means findings written back into the node body, and high traversal weight for planner decomposition. `session` nodes are app-generated records carrying the templated close-out summary; never human-authored. `group` is a labeled organizer with no delivery semantics. `decision` locks in the result of a choice: while `idea` it is an open proposal, and at `done` its body freezes — the API refuses further edits, and changing your mind means a new decision node with a `supersedes` edge to the old one, giving that edge its canonical use. Superseded state is derived from an incoming `supersedes` edge from a done decision, exactly as `blocked` is derived — the status enum does not grow. Decisions spawn no sessions and carry mandatory traversal weight: the Warboss treats accepted decisions in a node's lineage as near-obligatory context.

Scratch is not a type — a scratch thought is any node with `status: idea`. Release PRs are not nodes — they are `bindings.pr` on a feature. Retyping is a legal frontmatter edit; `doc → feature` is the graduation flow for ideas that grow up — but a retype must pass the target type's full config validation, so a node carrying a `pr` binding cannot become `research`. There is no delete operation anywhere in the system: nodes only reach `archived`, which eliminates the entire class of dangling `parent` and edge references. True removal is deliberate git surgery, performed by a human. Deferred types, addable later without migration: `asset` (canvas-native images) and `question`.

## Sessions

Type config is the session dispatch table. Each session-spawning type carries a `session:` profile in config: prompt template (from `prompts/`), skills to install, tool permission envelope, and the close template. Spawning a worker composes that profile with the node body and traversed context. Absence of a `session:` block means the type spawns no sessions.

`ork session close` demands a templated summary — what changed, decisions made, open questions, links to commits and PRs — and refuses a blank one. The summary becomes the durable artifact: a `session` node on the branch. Raw Agent SDK JSONL streams stay local to the machine that ran them (replay is a local luxury, not durable state), with `ork session archive` available to commit a compacted transcript — oversized tool-result payloads stripped — when a session merits verbatim preservation.

## Sync, concurrency, GitHub

One writer: the app's serialized queue. Remote sync is ordinary `pull --rebase` / `push` with retry. Conflicts, when a second writer exists at all (a web edit on github.com, a second machine), are git merges of small markdown files — surfaced, three-way, never silently clobbered. Snapshots before major pivots are tags.

The only remaining GitHub reconciliation is a read-mostly PR-status poller updating feature bindings. No webhooks, no shadow copies, no bidirectional prose sync — that entire subsystem was deleted when issues stopped being the content store. Issues may return someday strictly as a one-way outward projection (mitsuhiko/gh-issue-sync is the reference or the adopted bridge); they will never again be a source of truth.

## Agent authority (v1)

Structural operations — creating nodes, linking, spawning sessions, posting session artifacts — are autonomous for the planner; git history and the canvas provide review and undo. Rewriting human-authored content is out of scope for v1: no proposal mechanism ships until the canvas exists to host one. Human content stays human-edited.

## Build sequence

0. **Webview spike** (zero ork code): a scratch Tauri app rendering a flooded xterm.js terminal and a few-hundred-node xyflow canvas in the real WKWebView. Pass locks Tauri on evidence; fail picks Electron with no sunk cost.
1. **Core graph library** (TypeScript): frontmatter parse/write, ULIDs, edge index, config/manifest handling, serialized commit queue. Headless, fully testable.
2. **`ork` CLI** on that library — in this phase the CLI embeds the library and writer queue and *is* the single writer; from step 3 it becomes a thin daemon client. `write-skill` and `session close` land here.
3. **Daemonization + desktop shell** (Tauri, spike permitting): the library wraps into the daemon — socket API, WebSocket pub/sub, file-watch broadcast — and `ork` flips to thin client. Then the read-only canvas over the branch, drill-in navigation. Stack: React, xyflow, TanStack Router, Tailwind + shadcn/Radix for chrome. Routing rule: the URL addresses a location in the graph (focused node, selection) — required for viewer deep links — while workspace arrangement (panes, tabs) lives in a local store and never in the URL.
4. **Editor panes** and layout persistence. Leaning: CodeMirror 6.
5. **Executor**: worktree lifecycle, Agent SDK sessions streaming into panes.
6. **Planning agent** with in-process tools. Embedded terminals last — they are the escape hatch, not the spine. Leaning: xterm.js + node-pty in the daemon; libghostty watched as a future swap once its embedding surface matures.

Bootstrap: this document's contents become the seed nodes of the project's own orchestrator branch. The tool's first dataset is its own plan.

## Deferred

Sprites as the remote executor — per-feature-node binding, suspend/wake, checkpoint-before-risk, connectors for credential brokering, the Custom-API-connector + `ANTHROPIC_BASE_URL` experiment for keyless Claude auth, and the Sprites MCP endpoint for planner self-provisioning. MCP adapter over the socket API. Proposal/approval mechanism for content edits. `asset` and `question`/`decision` types. Issue projection. Obsidian canvas export. Local cache store choice (leaning: SQLite). Read-only viewer mode: the TCP listener, share tokens, Tailscale exposure. Remote write access (real auth and authority) sits far behind it.

## Decision log

1. A single Node daemon owns all domain logic — graph, git, sessions, PTY — because the Agent SDK requires Node and the graph library is TS; the shell is Tauri by default, vetoable only by the step-0 webview spike; the daemon runs on system Node, never pkg-compiled. Revised from the original Rust-heavy split once the TypeScript center of gravity became undeniable.
2. Agent SDK sessions are the primary execution mechanism; raw terminals are the human escape hatch.
3. Sprites deferred from v1; local worktrees behind a pluggable executor contract — the deferral is free if the contract holds and durable state flows through the repo.
4. Graph lives on an orphan `orchestrator` branch — rebase-on-main rejected: rewritten history, force-push races, destroyed refs, zero benefit over a recorded base pointer.
5. GitHub issues dropped as content store — no CAS/versioning on issue edits made them the source of the hardest subsystem; git provides atomicity, merge, and history natively. GitHub demotes to PRs + remote.
6. One markdown file per node, YAML frontmatter, body as content — most agent-legible format that exists.
7. ULID identity from birth; issue-derived and temporary IDs never needed.
8. CLI over MCP for workers — context economy, bash-native composition, zero per-worktree ceremony; in-process SDK tools for the planner.
9. Frontmatter schema v0 locked (seven points: filenames, title, no timestamps, status enum, bindings split, closed core + `meta:`, manifest versioning).
10. Branch is fully self-contained including config — cross-branch policy/data splits rejected for breaking migration atomicity.
11. Taxonomy v0: `feature | doc | research | session | group`; behavioral-contract principle; envelope defines type, prompt varies within.
12. No plan branches — concurrent plans are sibling subtrees; branching reserved for competing versions of the same files.
13. Session summaries are the durable artifact; raw JSONL local with explicit archival.
14. v1 authority: planner autonomous over structure, never over human prose.
15. One data plane: the daemon API is the only data plane, Tauri IPC is chrome — adopted at zero cost now to enable read-only served viewer mode later, behind a Unix-socket/TCP privilege split.
16. No delete, archive only; retype passes target-type validation — closes the dangling-reference and invalid-binding classes found in review.
17. `decision` minted as the sixth type: body freezes at `done`, supersession via edge (derived, no enum growth), mandatory traversal weight. The doc's own decision log becomes its first instances at seeding.
18. Frontend stack: React, xyflow, TanStack Router, Tailwind + shadcn — chosen because ork's heavy organs (canvas, editor, terminal) self-style and only chrome needs a kit, URLs must address graph locations for share links, and an agent-built app should sit in the deepest grooves of its builders' training data.
