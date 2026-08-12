# ork

A desktop control plane for AI-assisted development. The human sees the whole
development effort as a canvas of connected, nested nodes — plans, specs,
research, sessions, features — and directs the flow from there. The core bet:
context assembly, not session management, is where agentic development
actually fails, so the product is a durable *context graph* over real
development artifacts, kept in git.

## Where the truth lives

**This README is a pointer, not the spec.** The living design doc, decision
log, build plan, and review findings all live on the `orchestrator` branch —
an orphan data branch materialized as a hidden worktree at `.git/ork/worktree`
once `ork init` has run. Read it with the tools:

```sh
ork ls --tree            # the whole plan at a glance
ork show <ref>           # one node (ULID, unique prefix, or slug fragment)
ork show <ref> --json    # machine-readable, with derived state
ork search <query>       # substring match over titles and bodies
ork backlinks <ref>      # what points at this node, and with which edge type
ork export               # the whole graph as one JSON document
ork log <ref>            # a node's git history — the audit log is git itself
```

Decisions are immutable once `done`; changing course means a new decision
node with a `supersedes` edge. The graph is append-only: there is no delete,
only `archived`. If you want the narrative of how the design evolved, it is
all there — including the superseded decisions.

## Layout

```
packages/core     # graph library: schema, validation, git-backed store, writer queue
packages/cli      # ork — the single writer; agent-facing public API (--json everywhere)
packages/daemon   # serves the graph over unix socket + loopback TCP; watches; broadcasts
app               # Tauri shell + React canvas/editor (xyflow, WKWebView)
spike             # step-0 webview spike (disposable; verdict recorded on the branch)
scripts           # seed-from-readme.mjs — historical one-time bootstrap, already run
```

## Running it

Prereqs: Node ≥ 20.19 for the packages, and the app's Vite 7 wants a newer
runtime (`/opt/homebrew/bin/node`, v25, on the dev machine). Rust stable
≥ 1.85 for the Tauri chassis.

```sh
npm install && npm run build --workspaces --if-present
node packages/cli/dist/main.js --help        # or npm link for a global `ork`

# Desktop app (spawns the daemon as a sidecar):
cd app && ORK_REPO=<repo> npm run tauri dev

# Browser dev against a manual daemon:
node packages/daemon/dist/main.js --repo .   # prints {"port":…,"token":…}
# open the Vite dev server with ?port=…&token=…
```

Workers are plain Claude Code sessions driving the `ork` CLI (`ork
write-skill` installs the skill that teaches it). The in-app executor,
planning agent, and terminals are dormant by decision — see the decision log
on the branch.

## Branches

- `claude/refine-1-4` — current: stages 1–4 rebuilt clean, refinement in progress.
- `claude/build-seq-1-6` — archived reference: the full stage 1–6 overnight
  build, including the executor/Warboss/PTY implementation and its review
  fixes. Kept read-only; do not build on it (its history carries ~200 MB of
  accidentally committed build artifacts).
