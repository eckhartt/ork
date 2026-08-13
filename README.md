# ork

A desktop control plane for AI-assisted development. The human sees the whole
development effort as a canvas of connected, nested nodes — plans, specs,
research, sessions, features — and directs the flow from there. The core bet:
context assembly, not session management, is where agentic development
actually fails, so the product is a durable *context graph* over real
development artifacts, kept in git.

> **Status:** early and moving fast. The pieces described below work and are
> tested, but interfaces, the node taxonomy, and the on-disk format may still
> change without ceremony.

## How it works

`ork init` creates an orphan `orchestrator` branch in your repository and
materializes it as a hidden worktree under `.git/ork/`. Every node of the plan
is one markdown file with YAML frontmatter on that branch: a title, a type, a
status, edges to other nodes, and a body that renders in the app. The audit
log is git itself — `ork log <ref>` is a node's history.

The default taxonomy (each repo can change it in `config.yml` on the data
branch):

- **Types** — `feature` (binds a PR and branch, gets a git worktree), `doc`,
  `research` (read-only sessions), `session` (app-generated close-out
  records), `group`, `decision` (frozen once done).
- **Edges** — `relates`, `implements`, `supersedes`, `blocks`.
- **Statuses** — `idea`, `active`, `done`, `archived`.

A few rules do most of the work:

- Decisions are immutable once `done`; changing course means a new node with a
  `supersedes` edge. The graph is append-only — there is no delete, only
  `archived`.
- `blocked` is never stored. It is derived from incoming `blocks` edges, and
  `ork frontier <ref>` computes what is takeable right now: open, unblocked,
  unclaimed.
- Every agent session ends with a close-out record written for the *next*
  session, attached to the node it worked on. Blank close-outs are refused.

## Agents work the graph through the CLI

Workers are plain [Claude Code](https://code.claude.com) sessions driving the
`ork` CLI. `ork write-skill` renders skill files from your repo's live
taxonomy and installs them into the repository's `.claude/skills/`, teaching
sessions the graph vocabulary and the workflows on top of it:

- **`ork`** — the base skill: reading context, recording work, closing a
  session.
- **`ork-wayfinder`** — charts an effort too big for one session as a map of
  decision tickets, worked one at a time until the route is clear.
- **`ork-interview`** — resolves a human-in-the-loop ticket through rounds of
  questions, sharpening the domain language as it goes.
- **`ork-spec`** — synthesizes a finished map into one build-ready spec,
  gated by an adversarial review and the owner's explicit ACK.
- **`ork-tickets`** — cuts an ACKed spec into tracer-bullet build tickets,
  sequenced by `blocks` edges; `ork frontier` is the work queue.

The wayfinder/interview/spec workflow is adapted from
[Matt Pocock's skills](https://github.com/mattpocock/skills) (MIT) —
reworked to run natively on the graph. See [NOTICE](NOTICE).

Every command accepts `--json` for machine-readable output. A quick tour:

```sh
ork ls --tree            # the whole plan at a glance
ork show <ref> --body    # one node (ULID, unique prefix, or slug fragment)
ork search <query>       # substring match over titles and bodies
ork backlinks <ref>      # what points at this node, and with which edge type
ork frontier <ref>       # children takeable now: open, unblocked, unclaimed
ork export               # the whole graph as one JSON document

ork create feature "Title" --parent <ref> --body-stdin
ork status <ref> done
ork edge add <ref> blocks <target>
ork bind <ref> --pr 142 --branch feat/x
```

## Layout

```
packages/core     # graph library: schema, validation, git-backed store, writer queue
packages/cli      # ork — the single writer; agent-facing public API (--json everywhere)
packages/daemon   # serves the graph over unix socket + loopback TCP; watches; broadcasts
app               # Tauri shell + React canvas/editor (xyflow)
spike             # step-0 webview spike (disposable)
scripts           # seed-from-readme.mjs — historical one-time bootstrap
```

The CLI talks to the daemon when one is running and falls back to direct
store access when not. The daemon is the only long-lived process: it watches
the data branch, serves the app over a unix socket (with a loopback TCP +
bearer-token listener for the webview), and broadcasts changes to every
connected client.

## Getting started

Prerequisites:

- Node ≥ 20.19 (the app's Vite 7 dev server wants Node ≥ 22)
- git ≥ 2.42 recommended (older versions get a fallback `init` path)
- Rust stable ≥ 1.85 — only for building the desktop app

```sh
npm install
npm run build --workspaces --if-present
node packages/cli/dist/main.js --help    # or npm link for a global `ork`
```

Then, in any git repository you want a graph for:

```sh
ork init            # creates the orchestrator branch + hidden worktree
ork create group "My first plan" --status active
ork ls
ork write-skill     # installs the agent skills into .claude/skills/
```

### Desktop app

```sh
cd app && ORK_REPO=<path-to-your-repo> npm run tauri dev
```

The app spawns the daemon as a supervised sidecar and renders the graph as a
canvas: nested containers, drag-to-connect, drill-in navigation, a markdown
editor for node bodies, and frontier/blocked/needs-you accents driven by the
same derived state the CLI reports.

### Browser dev (no Tauri)

```sh
node packages/daemon/dist/main.js --repo .   # prints {"port":…,"token":…}
# open the Vite dev server with ?port=…&token=…
```

## Development

```sh
npm test            # all workspaces: core, cli, daemon, app
npm run build       # tsc -b for the three packages
```

Tests are vitest throughout. The CLI suite exercises the built `dist/`, so
build before testing.

## License

[MIT](LICENSE) © 2026 Nicholas Birkbeck. Portions of the generated skill
content are adapted from Matt Pocock's skills, MIT © 2026 Matt Pocock — see
[NOTICE](NOTICE).
