---
name: ork
description: Read and update the ork context graph — the plan/spec/feature nodes for this repository — via the ork CLI. Use when you need task context, want to record findings or decisions, create or link nodes, or close out a work session.
---

# ork — context graph CLI

The repository's plan lives as markdown nodes on the `orchestrator` git
branch. The `ork` CLI is how sessions read context and record results.
Every command accepts `--json` for machine-readable output; errors exit 1
(JSON errors print `{"error":{"code","message"}}`).

Node refs: full ULID, unique ULID prefix, or a filename slug fragment.

## Taxonomy

Node types in this repository:

- `feature` — bindings: pr, branch; gets a git worktree; takeable work
- `bug` — bindings: pr, branch; gets a git worktree; takeable work
- `spike` — bindings: branch; gets a git worktree; takeable work
- `doc`
- `research` — read-only sessions
- `session` — app-generated; never create by hand
- `diagram`
- `group`
- `decision` — frozen once `ruled` or `moot`; takeable work

Edge types: `relates` | `implements` | `supersedes` | `blocks`

Statuses are declared per type, and every name maps to one of four fixed
categories — `todo` | `active` | `done` | `dropped`. People read the name; every
cross-type question asks by category (`--category`), never by name:

- `feature`, `bug`, `spike`, `research`, `group`: `todo` | `active` | `done` | `dropped`
- `doc`: `planned` | `draft` | `living` | `filed` | `retired`
- `session`: `closed`
- `diagram`: `draft` | `current` | `retired`
- `decision`: `proposed` | `deciding` | `ruled` | `moot`

`archived` is not a status. It is a separate flag — `ork archive <ref>` sets it,
`ork restore <ref>` clears it — that hides a node from listings without touching
what happened to it. What a node's status says it is stays true after it is put
away.

The taxonomy above is data on the data branch, written once when the graph was
created — so a repo that predates a type can still gain one, without editing
`config.yml` by hand:

```sh
ork config add-type <name>       # one type; a built-in name brings its block verbatim
ork migrate --adopt-seed-types   # every built-in type this branch is missing, one commit
```

Both are idempotent — a type the branch already has is a no-op that exits 0 —
and both validate the result before committing, so a block the loader would
reject never lands. A name the built-in taxonomy has never heard of gets a
minimal block, printed for you to edit. Neither rewrites this file: run
`ork write-skill` afterwards.

A new type can carry its own lifecycle instead: repeat
`--status <status>:<category>` once per status, in order, and the first is
where a new node starts. A type the branch already has cannot be redeclared.

## Reading context

```sh
ork ls                     # roots of the graph
ork ls <ref> --tree        # subtree under a node
ork show <ref> --body      # one node with its markdown body
ork search <query>         # substring match over titles, bodies and ids
ork ls --since 30d         # only what was touched recently (also on search)
ork backlinks <ref>        # every node whose edges point AT this one
ork frontier <ref>         # children takeable now: todo, unblocked, unclaimed, unarchived
ork prompt <name>          # a body/session template from the data branch
ork export                 # the whole graph as one JSON document
ork log <ref>              # git history of a node
```

### Recency

Every node carries `lastActivity` — an ISO 8601 timestamp of the newest commit
that touched its file, in `--json` on `ls`, `show`, `search` and `export`.
It is when the node was **touched**, not when it was created; creation is
already in the ULID. A `session` record counts as activity on its parent, so
a ticket somebody closed out yesterday reads as touched yesterday.

`--since` filters on it, on `ls` and `search` alike: `<n>d` is a rolling
window back from now (`7d`, `30d`, `90d`), `YYYY-MM-DD` is a date, read as
local midnight. Anything else is a usage error rather than an empty listing. A
node git knows nothing about — written but not yet committed — is never inside
a window.

## Pointing at a node

```sh
ork zoom <ref>             # frame and select this node in the open ork window
ork zoom <ref> --new-tab   # ... in a new tab, filtered to the node's neighbourhood
```

The one command that drives the app instead of printing to you. Use it when
you are about to talk about a node the person cannot see: they are looking at
the same canvas, and this puts the node in front of them instead of asking
them to go and find it. It prints nothing of substance and changes nothing on
the graph.

It reaches the window whatever repository is in front of it: the node you name
is a node of *your* repository, and the window opens or selects that repository
before it frames anything. If the reader is looking at another one, they are
moved to yours.

Plain `zoom` lands on the tab the reader is in and never opens one. That is
the polite default, and it has one silent failure: a node their filter is
hiding has no card to frame, so the panel opens on it and the canvas does not
move. `--new-tab` is the answer — a tab already anchored at that node if they
have one, otherwise a fresh one showing the node and everything within two hops
of it, framed and selected there. Reach for it when the node may well be
filtered out of what they are looking at, or when what you are about to discuss
is the node *and its surroundings*; reach for plain `zoom` the rest of the
time, since a tab is theirs to close.

It reports what the window did rather than that a frame was sent, so every
failure is one you can branch on:

- `ORK_NO_UI` — no app window is attached. Nothing was sent and nothing was
  launched; ask the person to open ork.
- `ORK_NOT_FOUND` — an unknown ref, exactly as anywhere else.
- `ORK_NAV_REFUSED` — the window could not reach that repository, and says
  why.
- `ORK_NAV_TARGET_INVALID` — the window got there and the graph no longer
  holds that node.
- `ORK_UNKNOWN_DELIVERY`, exit 3 — the window took it and did not answer
  within five seconds. It may well have moved: look at the window, do not send
  it again.

A reader who has locked the camera has locked out your zoom too — that is what
the lock is for. The repository and the tab still change; only the camera
holds, and the command cannot tell.

## Sessions on nodes: tethers

When agent sessions run under **atc**, a session can declare which node it is
working on — a **tether**. The ork app then raises that node's tab when the
user attaches to the session in atc, and shows the session's live state on the
node. A tether is machine-local service state, never written to node files, and
distinct from a **binding** (repo-truth `pr`/`branch`).

A tether names **this repository's** node: `ork tether` and `ork untether`
act on the repository the command is run in, so the same node ID in another
clone is a different node and a different tether.

```sh
ork tether <ref>                    # tether the calling session ($ATC_SESSION_ID) to a node
ork tether <ref> --session <atc-id> # orchestrator fallback: tether a spawned session by atc id
ork tether <ref> --retether         # the only way to move an existing tether to a different node
ork untether <ref>                  # clear that node's tether, whoever holds it — idempotent
ork tethers                         # every tether on this machine, with its repository and state
```

Both sides are **first-wins**. A session already tethered to a *different*
node — in this repository or any other — is refused with `ORK_TETHERED` (the
message names the held node and the `--retether` escape); that guard is what
stops a subagent's inherited `$ATC_SESSION_ID` from silently re-pointing its
parent's tether. A node another session already holds is refused with
`ORK_TETHER_HELD`, which `--retether` does **not** override: the node is
theirs until they release it or their session exits, and the refusal leaves
both bindings exactly as they were. Tethering the same node again is a no-op
success. Every tether command needs the ork service for this home
(a command that cannot reach one fails saying why —
`ORK_SERVICE_STARTING`, `ORK_SERVICE_HOST`,
`ORK_SOCKET_OVERRIDE_STALE`); `ork tether` additionally needs the daemon's
atc connection (`ORK_NO_ATC`), a usable atc session (`ORK_NO_ATC_SESSION`)
and resolution inside the polling deadline (`ORK_ATC_TIMEOUT`).
`ORK_BUILD_MISMATCH` is not about atc at all: the daemon serving this repo
is a different build from the `ork` on PATH, so no ordinary operation may
pass between them — the message names both build IDs, the installation the
running daemon came from, and the recovery (`ork daemon stop`, wait for the
drain, then start again from the installation you mean to run). Tethers are
cleared automatically when the session exits, and they survive a service
restart — listed as unverified until atc's fleet has been seen whole again.

### Spawning a worker (the orchestrator recipe)

Spawn through atc's MCP tool `atc_session_spawn` — `cwd` required;
`name`, `prompt`, `agent` optional — passing the build command as the first
prompt, e.g. the `ork-implement` invocation with the ticket ref. atc injects `$ATC_SESSION_ID` into the worker's environment, and the
**worker tethers itself** as its first act — no polling, no coordination from
you. Do not tether on the worker's behalf; `ork tether <ref> --session` is
the manual fallback for a session that cannot do it itself. No tab appears at
spawn: the node's tab is raised (or spawned) on the user's first attach to the
session, so fanning out five workers adds zero tabs until the user looks.

## Recording work

```sh
ork create <type> "Title" --parent <ref> --body-stdin   # types: feature|bug|spike|doc|research|diagram|group|decision
ork body <ref> --json       # read the body AND the version it is at
ork body <ref> --stdin --expect-body-version <version>   # replace the body you read
ork status <ref> done       # feature: todo | active | done | dropped — per type
ork archive <ref>           # hide it without changing what happened to it
ork edge add <ref> <type> <target>   # relates|implements|supersedes|blocks
ork bind <ref> --pr 142 --branch feat/x
```

**A body write replaces the body you read, and only that one.** `--stdin`
replaces the whole document, so read it first — and the read is what the write
is conditional on: `--expect-body-version` names the version you read, and a
write without it is refused with `ORK_PRECONDITION_REQUIRED`. If somebody
edited the node in between, the write is refused with `ORK_BODY_CONFLICT`
carrying their text and its version; read again, redo your edit on top of what
is there, and save against the version you just read. Nothing is ever written
by a refused save.

Read with `--json` when you are about to write: it answers with `body` and
`bodyVersion` in one read, and two separate reads — the text, then the
version — can straddle somebody else's commit. Metadata is not part of a body
version: a claim, a status or a title moving under you does not conflict your
save.

**Bodies are read in the app, not the terminal.** Every body you write — a
ticket, findings, a close-out — renders as markdown in a panel somebody reads
later. Write a document: headings, lists, blank lines between thoughts. A
terminal-compressed paragraph of run-on clauses is unreadable there, and the
record is the product.

## Claiming work

```sh
ork claim <ref> --owner <label>      # take it: prints the node ID, owner and token
ork claim <ref> --json               # no --owner: read the claim that is there
ork release <ref> --token <token>    # give it back
ork release <ref> --force            # break somebody else's, deliberately
```

**One claim, one winner.** Two sessions racing for one node produce one claim
and one `ORK_CLAIM_CONFLICT` naming the owner — including when both use the
same label, because a label is reusable and an equal label is not proof of the
same claimant. **Keep the token**: a release that does not name the current one
answers `ORK_CLAIM_TOKEN_MISMATCH` and changes nothing.

**If a claim's answer is lost, read it — never claim again.** `ork claim <ref>
--json` says who holds it and with which token, which is exactly the question a
repeated acquisition cannot answer. Claims survive disconnect and restart, and
never expire; `--force` is how a claim whose holder is gone is broken, and it
is a deliberate act, not a retry.

`ork meta` cannot write `claimed` or `claimToken` — it refuses them rather
than appearing to work.

Notes:
- `blocked` is derived from incoming `blocks` edges — never set it.
- Settled `decision` nodes are frozen — at a `done` status and at a
  `dropped` one alike. Record a change of mind as a new node with a
  `supersedes` edge to the old one.
- There is no delete. `ork archive <ref>` is the only removal, and
  `ork restore <ref>` reverses it.

## Planning something too big for one session

Do not try to hold it all at once. The `ork-wayfinder` skill charts an oversized
effort as a map of decision tickets on this graph and resolves them one at a
time, and `ork frontier <map>` is how a session finds what it may take. When the
next question is one only the user can answer, the `ork-interview` skill runs
that conversation in rounds and records what was decided.

Once the map's decisions are all resolved, `ork-spec` synthesizes them into one
build-ready spec document, and `ork-tickets` cuts that spec into the build
tickets agents work from — one of which an agent session holding just its ref
then works end to end with `ork-implement`.

## Closing a session (required)

Before you finish, write a close-out summary. Blank summaries are refused.

The summary is a markdown document written for the **next** session: decisions
with their why, what moved with pointers, open questions phrased sharply enough
to act on cold — not a recap of your activity. `ork prompt close.md` prints
the shape; fill every section:

```sh
ork session close --node <ref> --stdin <<'EOF'
## What changed
- ...
## Decisions made
- ...
## Open questions
- ...
## Links
- Commits: ...
EOF
```
