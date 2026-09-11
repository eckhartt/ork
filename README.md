<p align="center">
  <img src="assets/logo.svg" width="220" alt="ork logo — a green orc warrior with a cleaver">
</p>

# ork

**A desktop control plane for AI-assisted development.** Your project's plan
lives as a graph of markdown nodes on a git branch. Agent sessions read it,
work it, and write their results back through a CLI. You steer the whole
effort from a canvas.

> **Status:** early and moving fast. The pieces described below work and are
> tested, but interfaces, the node taxonomy, and the on-disk format may still
> change without ceremony.

## The idea

Agentic development doesn't usually fail inside a session — it fails between
them. The plan lives in a chat scrollback, the decisions live in another one,
and every new session starts by re-deriving context that already existed
yesterday. Session managers multiply the sessions; they don't fix the memory.

ork's bet is that **context assembly is the real problem**, and that the fix
is a durable *context graph* kept where development artifacts already live:
in git. Plans, specs, decisions, research findings, and session close-outs
are markdown nodes on a dedicated branch of your own repository — versioned,
diffable, greppable, and readable by any agent that can run a CLI.

Three things fall out of that:

- **Agents start warm.** A session opens with `ork ls`, reads the nodes that
  matter, and knows the plan, the decisions behind it, and what the last
  session left open.
- **Decisions survive.** A decision node freezes when it's done. Changing
  course is a new node with a `supersedes` edge — the graph remembers what
  was believed, and when, and why it changed.
- **The human sees the whole board.** The desktop app renders the graph as a
  canvas of nested, connected nodes — what's active, what's blocked, what
  needs *you* — and every body renders as a document, because the record is
  the product.

## How it works

`ork init` creates an `orchestrator` branch in your repository — an [orphan
branch](https://git-scm.com/docs/git-checkout#Documentation/git-checkout.txt-code--orphancodeltnew-branchgt),
sharing no history with your code — and checks it out as a hidden
[worktree](https://git-scm.com/docs/git-worktree) under `.git/ork/`. **It
never touches your working tree, your code, or your existing branches.** If
the repository already has an `orchestrator` branch (say, you just cloned a
repo that uses ork), `ork init` attaches to it instead of creating one.

Every node of the plan is one markdown file with YAML frontmatter on that
branch: a title, a type, a status, edges to other nodes, and a body that
renders as a document in the app. The audit log is git itself —
`ork log <ref>` is a node's history.

The default taxonomy (each repo can change it in `config.yml` on the data
branch — re-run `ork write-skill` after editing it so the skills follow):

- **Types** — `feature`, `bug` and `spike` (units of takeable work; each
  records which PR and branch realize it and gets a git worktree), `doc`,
  `research` (read-only sessions), `diagram`, `group`, `decision` (frozen
  once ruled), and `session` (close-out records, created by
  `ork session close` — never by hand).
- **Edges** — `relates`, `implements`, `supersedes`, `blocks`.
- **Statuses** — declared per type, and every name maps to one of four
  categories: `todo`, `active`, `done`, `dropped`. Work types use those four
  names directly; a `doc` moves `planned → draft → living → filed`; a
  `decision` moves `proposed → deciding → ruled` (or `moot`). Cross-type
  questions ask by category, never by name.
- **Archived** is a flag, not a status. `ork archive <ref>` hides a node from
  listings without changing what happened to it; `ork restore <ref>` brings
  it back.

The taxonomy is data on that branch rather than something the binary
hardcodes, so a graph created before a type existed can still adopt it:
`ork config add-type <name>` adds one (bringing the built-in block verbatim
when the name is one ork ships), and `ork migrate --adopt-seed-types` adds
every built-in type the branch is missing in a single commit. Both are
idempotent, both validate the result before committing it, and neither
rewrites your skill files — re-run `ork write-skill` after either.

A few rules do most of the work:

- A `decision` node freezes once it is `ruled` or `moot`; changing course
  means a new node with a `supersedes` edge. There is no delete —
  `ork archive` is the only removal, and archived nodes stay readable.
- `blocked` is never stored. It is derived from incoming `blocks` edges, and
  `ork frontier <ref>` computes what is takeable right now: todo, unblocked,
  unclaimed. A claim is atomic: `ork claim <ref> --owner <label>` takes it and
  hands back a token, `ork release <ref> --token <token>` gives it back, and a
  node someone else holds answers with a conflict rather than a second owner.
- A body write names the version it read. `ork body <ref> --stdin` requires
  `--expect-body-version`, and a stale version is refused with the competing
  text rather than overwritten — the same precondition the app's editor uses,
  so two writers cannot silently lose each other's edit.
- Every agent session ends with `ork session close`, which writes a close-out
  record for the *next* session, attached to the node it worked on. Blank or
  boilerplate close-outs are refused.

## Agents work the graph through the CLI

Any agent that can run a shell command can read and write the graph — the
CLI is the whole integration surface, and every command accepts `--json`.
The packaged workflows target [Claude Code](https://code.claude.com):
`ork write-skill` renders skill files from your repo's live taxonomy into
`.claude/skills/`, teaching sessions the graph vocabulary and the workflows
on top of it (other agents can use the same files as plain prompt material):

- **`ork`** — the base skill: reading context, recording work, closing a
  session.
- **`ork-wayfinder`** — charts an effort too big for one session as a map of
  decision tickets, worked one at a time until the route is clear.
- **`ork-interview`** — resolves a human-in-the-loop ticket through rounds of
  questions, sharpening the domain language as it goes.
- **`ork-spec`** — synthesizes a finished map into one build-ready spec,
  gated by an adversarial review and the owner's explicit sign-off.
- **`ork-tickets`** — cuts an approved spec into thin end-to-end build
  tickets, sequenced by `blocks` edges; `ork frontier` is the work queue.

Together they form a pipeline: **chart → interview → spec → tickets →
build**, with the human ruling on every decision and the graph carrying the
context between sessions.

The wayfinder/interview/spec workflow is adapted from
[Matt Pocock's skills](https://github.com/mattpocock/skills) (MIT) —
reworked to run natively on the graph. See [NOTICE](NOTICE).

A quick tour:

```sh
ork ls --tree            # the whole plan at a glance
ork show <ref> --body    # one node (ULID, unique prefix, or slug fragment)
ork search <query>       # substring match over titles, bodies and ids
ork ls --since 30d       # only what has been touched lately (also on search)
ork backlinks <ref>      # what points at this node, and with which edge type
ork frontier <ref>       # children takeable now: open, unblocked, unclaimed
ork log <ref>            # a node's git history
ork export               # the whole graph as one JSON document
ork zoom <ref>           # frame and select the node in the open app window
ork zoom <ref> --new-tab # ... in a new tab, filtered to its neighbourhood

ork create feature "Title" --parent <ref> --body-stdin
ork status <ref> done
ork edge add <ref> blocks <target>
ork bind <ref> --pr 142 --branch feat/x   # records metadata; no GitHub calls
ork session close --node <ref> --stdin
ork sync                 # pull --rebase + push the data branch
```

## Architecture

```mermaid
flowchart LR
    you(["you"]) --> app["desktop app"]
    agents(["agent sessions"]) --> cli["ork CLI"]
    app <-->|WebSocket| daemon["ork daemon"]
    cli -->|RPC| daemon
    daemon -->|git| orch
    subgraph repo["your repository"]
        orch[("orchestrator branch")]
    end
```

```
packages/core     # graph library: schema, validation, git-backed store, writer queue
packages/cli      # ork — the agent-facing public API (--json everywhere)
packages/daemon   # serves the graph over unix socket + loopback TCP; watches; broadcasts
app               # Tauri shell + React canvas/editor (xyflow)
spike             # early webview experiment
scripts           # one-time bootstrap script
```

All writes — CLI commands and app edits alike — go through one git-backed
store with a serializing writer queue, owned by the service for your ork home.
The app talks to it over WebSocket and the CLI over RPC; it broadcasts every
change to every client. The CLI never opens the store itself: your first `ork`
command starts the service if one is not running, so there is exactly one
writer per repository whether you work headless or under the app.

### The shared service

```sh
ork daemon start     # elect one owner for this ork home, and serve
ork daemon status    # what that owner is doing, without starting one
```

One ork home has one service. `ork daemon start` runs a small native host —
found through the running build's own artifact manifest, never on your PATH —
which takes a kernel advisory lock on `~/.ork/service.lock` and, if it wins,
launches the daemon with that lock descriptor inherited, detached in a session
of its own. Every simultaneous starter therefore ends up talking to the one
owner: the losers report its endpoint and state rather than starting a second
service. The lock, never the socket file, is what proves ownership, so a slow
or wedged owner is reported and never taken over.

The owner binds `~/.ork/daemon.sock` (0600, in an owner-only home) and writes
`~/.ork/service.json` — its PID, start time, canonical home, build ID and
state — which stays readable with no daemon running. `ORK_HOME` selects a
different home, and each home is its own service. An exported `ORK_SOCKET`
must name the service for the home you selected, or it is refused with
`ORK_SOCKET_OVERRIDE_STALE` rather than quietly used.

The home also holds `state.sqlite3`: the machine-local state that is not part
of any graph — which repositories are registered and open, the window's
arrangement (tabs, panes, selection), global preferences, and live session
tethers. It is written only by the service, through one ordered queue, and
its schema upgrades itself on the first start of a build that extends it,
backing the file up under `~/.ork/migrations/<id>/` first. Graph content
never lives there; presentation never lives in git.

```sh
ork daemon stop       # drain the work already accepted, release the locks, exit
ork daemon force-stop # record the marker and signal the process, when it will not
```

A stop is durable and irreversible: the service records why it stopped before
it starts draining, and a window that was attached stays disconnected until
you ask it to reconnect, rather than starting a service you just stopped.

One service serves every repository you work in. A command opens a session on
it, then opens the repository this invocation is about — explicit `--repo`,
otherwise `ORK_REPO`, otherwise the working directory — and works through a
handle on that repository:

```sh
ork ls                      # the checkout you are standing in
ork --repo ~/code/other ls  # somewhere else, same service
```

A repository is its git common directory, so every linked worktree of one
checkout is one repository with one queue, and a symlinked path is the same
repository rather than a second one. Two independent clones are two
repositories even when they hold the same node IDs, and they never see each
other's state. The service takes a lock inside each common directory it opens,
so a second ork home cannot become a second writer of the same graph; it is
told `ORK_REPO_OWNED_ELSEWHERE` rather than allowed in. A repository directory
that is replaced or removed under a running service is marked unavailable and
its handles stop working — reaching whatever is at that path now takes an
explicit reopen, and nothing is carried across.

## Getting started

### Prerequisites

**To run ork: [Bun](https://bun.sh) ≥ 1.4.2 and git, both on your PATH.** ork
does not ship either. The daemon and the CLI run on your system Bun (never
compiled into an executable), and `git` is where the graph lives, so both are
prerequisites rather than dependencies — the app's job is to find them, name
their versions and say plainly when it cannot. `ork version` reports what it
found:

```sh
ork version
# cli     19212eaa-…  9ecccf1@2026-09-06T12:00:00Z  /opt/homebrew/bin/ork -> …
# daemon  19212eaa-…  9ecccf1@2026-09-06T12:00:00Z  /Users/you/.ork/current/daemon/main.mjs  (pid 50771)
# home    19212eaa-…  9ecccf1@2026-09-06T12:00:00Z  /Users/you/.ork/versions/19212eaa-…
# bun     1.4.2     /Users/you/.bun/bin/bun
# git     2.51.0    /opt/homebrew/bin/git
```

The first column is the **build ID**: one UUID minted per build and carried by
every artifact of it — the desktop app's page, the CLI, the daemon and the
native chassis alike, from a manifest injected at build time rather than from
anything in the environment. The second is the source revision and build time,
which is what a human reads. A client and a daemon work together only when
those IDs are byte-equal; anything else is refused with `ORK_BUILD_MISMATCH`,
naming both IDs, the installation the running daemon came from, and the way
out:

```sh
ork daemon stop      # then wait for the drain, then start again from the
                     # installation you actually mean to run
```

There is no compatibility window between builds and no automatic upgrade. The
read-only `ork version` and the stop control keep working across a mismatch,
because they are how you diagnose and undo one.

A desktop app launched from the Dock does not inherit your shell's PATH, so
if Bun lives somewhere unusual (a version manager, say) the daemon spawn
fails with `ORK_NO_BUN` naming the paths it probed. Set `ORK_BUN` to the bun
binary to use. Every entry point checks the runtime before it loads anything
else, so a missing or too-old Bun says so in one line instead of failing in
the module loader; a check on `node --version` proves nothing here, because
Bun reports a Node release it has never run.

**To build from source, additionally:** git ≥ 2.42 recommended (older
versions get a fallback `init` path), and Rust stable ≥ 1.85 for the desktop
app. Bun installs, builds and tests the repository as well as running it, so
there is no second runtime to have.

Platforms: developed and tested on macOS; should work on Linux (unix
sockets). Windows is untested and unlikely to work yet.

```sh
git clone https://github.com/eckhartt/ork.git && cd ork
bun install
bun run build                # builds core, cli, daemon
cd packages/cli && bun link  # puts a global `ork` on your PATH
```

Then, in any git repository you want a graph for:

```sh
ork init            # creates (or attaches to) the orchestrator branch
ork create group "My first plan" --status active
ork ls              # prints the node you just made
ork write-skill     # installs the agent skills into .claude/skills/
```

If you have used ork before and a newer version ships a node type your graph
predates, `ork migrate --adopt-seed-types` brings it forward, and
`ork write-skill` then installs whatever that type unlocks.

From there, open a Claude Code session in that repository and ask it to look
at the plan — the installed skill teaches it the rest.

### Sharing and syncing the graph

The `orchestrator` branch is an ordinary git branch. `ork sync` runs
`pull --rebase` and pushes it to `origin`; nothing syncs behind your back.
Cloning a repo that uses ork brings the graph along — `ork init` on the
clone attaches to the existing branch. Concurrent edits from two clones are
ordinary git conflicts on small markdown files; ork is built today for one
human and their agents per repository, not yet for teams racing on one
graph.

### Desktop app

```sh
cd app && ORK_REPO=<path-to-your-repo> bun run tauri dev
```

Point `ORK_REPO` at a repository where `ork init` has run. The app joins the
shared service for your ork home through the same election the CLI uses —
it never runs a daemon of its own — and renders the graph as a canvas:
nested containers, drag-to-connect, drill-in navigation, a markdown editor
for node bodies, and frontier/blocked/needs-you accents driven by the same
derived state the CLI reports.

One window holds several repositories. The switcher on the rail moves
between them without reloading anything; each repository keeps its own
canvas, tabs and needs-you count, and a repository that fails or goes
unavailable in the background never blocks the one you are looking at. Open
list, selection, tabs and pane sizes are stored in local state and come back
on the next launch. Unsaved text survives the things that usually lose it: a
draft is kept outside the editor until the service acknowledges it, a save
that conflicts with an edit made elsewhere shows the other edit and keeps
yours behind Copy / Discard, and closing a repository or quitting flushes
what is pending first and refuses to close over anything it could not store.

**Where the app installs to.** On launch the app copies its bundled CLI,
daemon and native service host into `~/.ork/versions/<build>/` and points
`~/.ork/current` at them;
versions older than the previous one are pruned. "Install 'ork' command in
PATH" writes a shim at `~/.ork/bin/ork` that runs whatever `current` names,
and links to *that* from the first writable directory on your PATH — never
into the app bundle, which moves. Where nothing on PATH is writable, the
dialog hands you the one `export PATH` line that reaches the shim. Set
`ORK_HOME` to install somewhere other than `~/.ork`.

The `ork` menu shows the build the app is running, and the status area in
the window shows the daemon's; when they differ, the daemon is still running
from the build before the app was replaced and a relaunch is the fix.

### Upgrading from 0.1

0.2 is the shared-service release, and it changes two things on disk:
graph format 2 becomes **format 3** (claims carry a token, presentation
keys leave git), and the per-repository daemons and their layout files give
way to one service per home with `state.sqlite3`. Neither happens on its own.
A repository at format 2 opens as `migrate-required` — readable enough to say
so, and nothing else — until you convert it:

```sh
ork migrate --shared-daemon --initial   # once per home: every declared
                                        # repository, plus recents, layouts
                                        # and any tab export from the old UI
ork migrate --shared-daemon             # later, for one repository at a time
```

The initial cutover runs in whole-home maintenance. It inventories the old
installation and refuses to proceed while an old daemon, an old window or a
busy old CLI is still alive — it names the process and what to do about it,
and never kills anything. Then, checkpoint by checkpoint: it backs every data
branch up as a git bundle under `~/.ork/migrations/<id>/`, stages the
imported settings, converts each graph in one auditable commit, publishes the
lot in one SQLite transaction, and only then admits ordinary requests. A
crash or a refusal at any point keeps the home in maintenance with every file
where it was; nothing is ever rolled back for you.

```sh
ork migrate status [<id>]   # what stopped, where, and why — no service needed
ork migrate resume <id>     # carry on, under the ownership that makes it safe
ork migrate recover [<id>]  # stage the retained backups somewhere separate
ork migrate restore <id> --repo <path> | --local-state
                            # put a backup back, after capturing what is live now
ork migrate prune           # drop old recovery sets — never the last one
```

After the cutover, agent sessions that were alive across it have to catch up:
use the new `ork` on PATH, unset any inherited `ORK_SOCKET`, take claims again
(every legacy claim was cleared by the conversion) and `ork tether` again. The
cutover's report says exactly that.

### Browser dev (no Tauri)

Two terminals:

```sh
bun packages/daemon/dist/main.js --repo <path-to-your-repo>
# prints {"port":…,"token":…}

cd app && bun run dev
# then open http://localhost:5173/?port=<port>&token=<token>
```

## Development

```sh
bun install
bun run build             # the CLI test suite runs the built dist/, so build first
bun run test              # core, cli, daemon — on the Bun runtime
bun run test:app          # the app's own suite
bun run bundle:resources  # the packaged artifact set: CLI, daemon, host, manifest
bun run smoke:resources   # the release smoke on that set, in a disposable home
```

### One build ID, in development too

A development checkout is a build like any other. `bun run build`, `vite`,
`tauri dev` and the test suites each make sure `ork-build.json` exists at the
repo root and still describes the tree (`scripts/build-manifest.mjs`: the
manifest carries a digest of the source, and a changed tree gets a fresh ID),
and every artifact run out of the checkout — the `dist` daemon and CLI, the
page vite serves, the chassis — reads that one file. So a dev daemon and a dev
CLI are one build with one ID, and a literal `dev` never reaches a handshake.

**A change to daemon/client contract code needs a coordinated rebuild and
restart.** The contract is the wire protocol (`@ork/core`'s protocol and node
model), the app's connection and build modules, and the chassis IPC surface;
they are outside the hot-reload boundary, so an edit to one triggers a full
page reload rather than a hot swap, and `app/src/build/hotBoundary.test.ts`
fails if a module becomes a contract module without being declared. Rebuild
(`bun run build`, or `bun run bundle:resources` for the packaged artifacts) and
restart the daemon; a running daemon from before the change is a different
build and will refuse the new client with `ORK_BUILD_MISMATCH`, which is the
intended behaviour rather than a bug to work around.

Tests are vitest throughout. The workspace `test` script runs the suites
with `bun --bun`, which puts the test workers on Bun; a plain `bun run
vitest` or `bunx vitest` would spawn Node workers and prove nothing about
the runtime.

## Contributing

Issues and pull requests are welcome. Fair warning about the shape of the
project: this public repository mirrors `main` from a private working
repository — where ork is developed *with* ork, plan-graph and all. Accepted
changes are pulled into the working repo and arrive back here in a mirror
push, so your PR may close without a merge commit even though your commits
(and authorship) land on `main`. Open an issue first for anything larger
than a fix, and expect the taxonomy and on-disk format to still be in
motion.

## License

[MIT](LICENSE) © 2026 Nicholas Birkbeck. Portions of the generated skill
content are adapted from Matt Pocock's skills, MIT © 2026 Matt Pocock — see
[NOTICE](NOTICE).
