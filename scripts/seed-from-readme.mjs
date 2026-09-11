#!/usr/bin/env bun
/**
 * Bootstrap (design doc §Build sequence): the doc's contents become the seed
 * nodes of the project's own orchestrator branch. Idempotent-ish: refuses to
 * run if the branch already has nodes.
 *
 * The node bodies below quote the original design doc, Node daemon and all;
 * they are a record of what was decided then, not a live prerequisite, and the
 * runtime ruling `01M21P31YA` is what supersedes them on the graph.
 *
 * Run from the repo root after `bun run build`:
 *   bun scripts/seed-from-readme.mjs
 */
import { OrkStore } from '../packages/core/dist/index.js';

const store = await OrkStore.init(process.cwd());
const graph = await store.load(true);
if (graph.nodes.size > 0) {
  console.error(`orchestrator branch already has ${graph.nodes.size} nodes — not reseeding`);
  process.exit(1);
}

const n = async (input) => (await store.createNode(input)).fm.id;

// ── spine ─────────────────────────────────────────────────────────────
const root = await n({
  type: 'group',
  title: 'ork — design & build',
  status: 'active',
  body: 'Root of the project plan. Seeded from README.md (design doc v1.0, 11 Aug 2026).',
});

const design = await n({ type: 'group', title: 'Design doc v1.0', status: 'active', parent: root });
const decisions = await n({ type: 'group', title: 'Decision log', status: 'active', parent: root });
const build = await n({ type: 'group', title: 'Build sequence', status: 'active', parent: root });

// ── design docs (bodies verbatim from README) ─────────────────────────
await n({
  type: 'doc',
  title: 'Vision',
  status: 'done',
  parent: design,
  body: `A desktop control plane for AI-assisted development. The human sees the entire development effort as a canvas of connected, nested nodes — plans, specs, research, sessions, features — and directs the flow from there. Agents participate as first-class citizens: a planning agent decomposes work and maintains the graph, worker sessions execute in isolated environments, and any agent can pull the context it needs on demand. The tool is personal, opinionated, and built for one user's workflow.

The core bet: context assembly, not session management, is where agentic development actually fails. The product is therefore a durable *context graph* over real development artifacts, not another parallel-session runner.`,
});

await n({
  type: 'doc',
  title: 'Principles',
  status: 'done',
  parent: design,
  body: `**Git is the database; GitHub is a peripheral.** All graph structure and content live in git on a dedicated branch.

**The app must be deletable with nothing lost.** Everything durable is reconstructable from the repository.

**Never store what the graph can compute.** Blocked status derives from \`blocks\` edges; timestamps derive from ULIDs and git history.

**Types are behavioral contracts, not content labels.** A node type exists only when the app or an agent branches on it.

**Branch for competing versions of the same data, never to represent parallelism the model already expresses.**

**The canvas is a lens.** All data remains legible and useful with zero tooling: markdown files, git, a folder you can grep.

**One data plane.** The daemon's WebSocket/HTTP API is the sole data plane for every client; Tauri IPC carries shell chrome only.`,
});

await n({
  type: 'doc',
  title: 'Architecture',
  status: 'done',
  parent: design,
  body: `A desktop app with a TypeScript webview frontend and a single Node daemon process at its core. The daemon owns everything with weight: the graph library and serialized writer queue, the socket API, git operations, session lifecycle and the Agent SDK runtime, filesystem watching, and PTYs. The shell is Tauri: a thin Rust chassis supervising the daemon as a sidecar on system Node (never pkg-compiled).

The app hosts a local API on a Unix domain socket. Three clients consume it: the canvas UI, the planning agent (the Warboss) through in-process SDK tools, and the \`ork\` CLI as a thin client. Worker sessions receive \`ORK_SOCKET\` in their environment. All graph mutations flow through one serialized writer queue; there is exactly one path to a commit on the data branch.

Execution environments sit behind a pluggable executor interface. v1: local git worktrees, one per feature node, Claude Code sessions via the Agent SDK streaming structured events into app panes. Worker-facing tooling is CLI-first; MCP is deliberately not the agent interface.`,
});

await n({
  type: 'doc',
  title: 'Data model',
  status: 'done',
  parent: design,
  body: `All durable state lives on an orphan branch named \`orchestrator\`: manifest.json, config.yml, prompts/, nodes/, layout/, assets/. The format version travels in the same commit as the data it describes; a migration is one atomic commit.

Node files: \`<ulid>-<slug>.md\`, YAML frontmatter (closed core: id, type, title, status, parent, edges, bindings, meta), body as pure content. No timestamps — creation is in the ULID, history is git log. Status enum: idea | active | done | archived; blocked and superseded are derived, never stored. Hierarchy is the \`parent\` field, authoritative. Edges are directed and typed, stored on the source: relates | implements | supersedes | blocks.

Types v0: feature (the spine), doc, research (read-only envelope), session (app-generated records), group, decision (freezes at done, supersession via edge). No delete anywhere — archive only. Retype passes the target type's full validation.`,
});

await n({
  type: 'doc',
  title: 'Deferred',
  status: 'idea',
  parent: design,
  body: `Sprites as the remote executor. MCP adapter over the socket API. Proposal/approval mechanism for content edits. \`asset\` and \`question\` types. Issue projection. Obsidian canvas export. Local cache store choice (leaning SQLite). Read-only viewer mode: TCP listener, share tokens, Tailscale exposure. Remote write access.`,
});

// ── decision log (verbatim, all accepted → done, bodies freeze) ──────
const DECISIONS = [
  ['Single Node daemon owns all domain logic', 'A single Node daemon owns all domain logic — graph, git, sessions, PTY — because the Agent SDK requires Node and the graph library is TS; the shell is Tauri by default, vetoable only by the step-0 webview spike; the daemon runs on system Node, never pkg-compiled.'],
  ['Agent SDK sessions primary; terminals are the escape hatch', 'Agent SDK sessions are the primary execution mechanism; raw terminals are the human escape hatch.'],
  ['Sprites deferred; local worktrees behind executor contract', 'Sprites deferred from v1; local worktrees behind a pluggable executor contract — the deferral is free if the contract holds and durable state flows through the repo.'],
  ['Graph lives on an orphan orchestrator branch', 'Graph lives on an orphan orchestrator branch — rebase-on-main rejected: rewritten history, force-push races, destroyed refs, zero benefit over a recorded base pointer.'],
  ['GitHub issues dropped as content store', 'GitHub issues dropped as content store — no CAS/versioning on issue edits made them the source of the hardest subsystem; git provides atomicity, merge, and history natively. GitHub demotes to PRs + remote.'],
  ['One markdown file per node', 'One markdown file per node, YAML frontmatter, body as content — most agent-legible format that exists.'],
  ['ULID identity from birth', 'ULID identity from birth; issue-derived and temporary IDs never needed.'],
  ['CLI over MCP for workers', 'CLI over MCP for workers — context economy, bash-native composition, zero per-worktree ceremony; in-process SDK tools for the planner.'],
  ['Frontmatter schema v0 locked', 'Frontmatter schema v0 locked (seven points: filenames, title, no timestamps, status enum, bindings split, closed core + meta:, manifest versioning).'],
  ['Branch is fully self-contained including config', 'Branch is fully self-contained including config — cross-branch policy/data splits rejected for breaking migration atomicity.'],
  ['Taxonomy v0', 'Taxonomy v0: feature | doc | research | session | group; behavioral-contract principle; envelope defines type, prompt varies within.'],
  ['No plan branches', 'No plan branches — concurrent plans are sibling subtrees; branching reserved for competing versions of the same files.'],
  ['Session summaries are the durable artifact', 'Session summaries are the durable artifact; raw JSONL local with explicit archival.'],
  ['v1 authority: planner autonomous over structure only', 'v1 authority: planner autonomous over structure, never over human prose.'],
  ['One data plane', 'One data plane: the daemon API is the only data plane, Tauri IPC is chrome — adopted at zero cost now to enable read-only served viewer mode later, behind a Unix-socket/TCP privilege split.'],
  ['No delete, archive only; retype revalidates', 'No delete, archive only; retype passes target-type validation — closes the dangling-reference and invalid-binding classes found in review.'],
  ['decision minted as the sixth type', 'decision minted as the sixth type: body freezes at done, supersession via edge (derived, no enum growth), mandatory traversal weight. The doc\'s own decision log becomes its first instances at seeding.'],
  ['Frontend stack: React, xyflow, TanStack Router, Tailwind + shadcn', 'Frontend stack: React, xyflow, TanStack Router, Tailwind + shadcn — chosen because ork\'s heavy organs (canvas, editor, terminal) self-style and only chrome needs a kit, URLs must address graph locations for share links, and an agent-built app should sit in the deepest grooves of its builders\' training data.'],
];
for (const [title, body] of DECISIONS) {
  await n({ type: 'decision', title, status: 'done', parent: decisions, body });
}

// ── build sequence (statuses reflect reality at seed time) ───────────
const spike = await n({
  type: 'research',
  title: '0. Webview spike — Tauri passed',
  status: 'done',
  parent: build,
  body: `Verdict: PASS — Tauri locked on evidence (spike/ directory, findings 2026-08-11).

Two root causes fixed en route:
1. WKWebView frame pacing: \`PreferPageRenderingUpdatesNear60FPSEnabled\` caps rendering near 60fps and collapses under load. \`tauri-plugin-macos-fps\` disables it; webview then paces at native refresh (~120fps).
2. Animated xyflow edges (stroke-dashoffset) repaint the world: 4fps at 400 nodes. Toggle off → 1500 nodes at 120fps. Rule: no dash-offset edge animation; style relation kinds statically.`,
});

const phases = [
  ['1. Core graph library', 'Frontmatter parse/write, ULIDs, edge index, config/manifest handling, serialized commit queue. Headless, fully testable.'],
  ['2. ork CLI', 'CLI embeds the library and writer queue and is the single writer; from step 3 it becomes a thin daemon client. write-skill and session close land here.'],
  ['3. Daemonization + desktop shell', 'The library wraps into the daemon — socket API, WebSocket pub/sub, file-watch broadcast — and ork flips to thin client. Then the read-only canvas over the branch, drill-in navigation. React, xyflow, TanStack Router, Tailwind.'],
  ['4. Editor panes', 'Editor panes and layout persistence. CodeMirror 6.'],
  ['5. Executor', 'Worktree lifecycle, Agent SDK sessions streaming into panes.'],
  ['6. Planning agent', 'Warboss with in-process tools. Embedded terminals last — the escape hatch, not the spine. xterm.js + node-pty in the daemon.'],
];
let prev = null;
for (const [title, body] of phases) {
  const id = await n({
    type: 'feature',
    title,
    status: 'idea',
    parent: build,
    body,
    ...(prev ? { edges: [] } : {}),
  });
  if (prev) await store.addEdge(prev, { to: id, type: 'blocks' });
  prev = id;
}

await store.addEdge(spike, { to: root, type: 'relates' });

const final = await store.load(true);
console.log(`seeded ${final.nodes.size} nodes on '${store.branch}' (${store.dataDir})`);
