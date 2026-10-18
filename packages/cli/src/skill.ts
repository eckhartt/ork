import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  statusNames,
  statusesOf,
  type OrkConfig,
  type StatusCategory,
  type TypeRule,
} from '@ork/core';

/**
 * `ork write-skill` installs the tool's skill file into per-agent skill
 * directories (gh-issue-sync convention). CLI-first is the worker-facing
 * contract: a skill costs nothing until invoked, unlike MCP schemas.
 *
 * The taxonomy is rendered from the live config rather than spelled out
 * here: a second copy of the type, edge and status lists drifts the moment
 * config.yml changes, and the skill is what agent sessions believe.
 * Everything is composed by interpolation — no placeholder substitution,
 * so config values can never be read as replacement patterns.
 */

/**
 * The name a type gives a category. Every status word in every skill below
 * comes through here: the generator knows which type each instruction operates
 * on and asks the live config what that type calls the state, so renaming a
 * status in config moves the instruction with it. Nothing below spells one out.
 *
 * The prose *about* a status is keyed by category and lives here, because what
 * `dropped` means to a map does not change when a repo renames it; only the
 * word does.
 *
 * A type declaring no name for a category falls back to the one it is born at —
 * an instruction carrying a real command has to name something the CLI accepts.
 */
export function statusFor(config: OrkConfig, type: string, category: StatusCategory): string {
  const declared = statusesOf(type, config);
  return declared.find((status) => status.category === category)?.name ?? declared[0]!.name;
}

/**
 * The two done-category intents a document type distinguishes, told apart by
 * declaration order — order is data in a `statuses:` list. The living one is
 * first: current, editable forever, ended only by being superseded. The record
 * a document becomes once it is finished is last. A type with one done name
 * means the same thing by both, which is every work type.
 */
export function livingStatus(config: OrkConfig, type: string): string {
  return statusFor(config, type, 'done');
}

export function recordStatus(config: OrkConfig, type: string): string {
  const done = statusesOf(type, config).filter((status) => status.category === 'done');
  return done.length > 0 ? done[done.length - 1]!.name : statusFor(config, type, 'done');
}

/** Only the rules that change what an agent should do with a type. */
export function typeNotes(config: OrkConfig, name: string, rule: TypeRule): string {
  const notes: string[] = [];
  if (rule.humanAuthored === false) notes.push('app-generated; never create by hand');
  if (rule.freezeAtTerminal) {
    const terminal = new Set([
      statusFor(config, name, 'done'),
      statusFor(config, name, 'dropped'),
    ]);
    notes.push(`frozen once ${[...terminal].map((status) => `\`${status}\``).join(' or ')}`);
  }
  if (rule.bindings?.length) notes.push(`bindings: ${rule.bindings.join(', ')}`);
  if (rule.worktree) notes.push('gets a git worktree');
  if (rule.session?.permissionMode === 'readOnly') notes.push('read-only sessions');
  if (rule.actionable) notes.push('takeable work');
  return notes.length ? ` — ${notes.join('; ')}` : '';
}

/**
 * Statuses are per type now, so the skill lists them per type — but types that
 * share a vocabulary share a line, because five identical lists is noise a
 * reader skips rather than reads.
 */
export function statusVocabularies(config: OrkConfig): string {
  const groups: { names: string[]; types: string[] }[] = [];
  for (const type of Object.keys(config.types)) {
    const names = statusNames(type, config);
    const key = names.join(' | ');
    const group = groups.find((entry) => entry.names.join(' | ') === key);
    if (group) group.types.push(type);
    else groups.push({ names, types: [type] });
  }
  const quoted = (words: string[]): string[] => words.map((word) => `\`${word}\``);
  return groups
    .map(({ names, types }) => `- ${quoted(types).join(', ')}: ${quoted(names).join(' | ')}`)
    .join('\n');
}

export function renderSkill(config: OrkConfig): string {
  const types = Object.entries(config.types);
  const authorable = types.filter(([, rule]) => rule.humanAuthored !== false).map(([name]) => name);
  // The types whose nodes ARE a record that somebody was here — the same
  // `humanAuthored: false` flag the snapshot's activity roll-up reads, so the
  // sentence below cannot name a type this repo does not have.
  const records = types.filter(([, rule]) => rule.humanAuthored === false).map(([name]) => name);
  const frozen = types.filter(([, rule]) => rule.freezeAtTerminal).map(([name]) => name);
  const list = (names: string[]): string => names.map((name) => `\`${name}\``).join(' | ');
  // The `ork status` example needs a type to speak for: the one an agent is
  // most likely to be holding — what this repo builds from — falling back to
  // whatever it can author at all.
  const example = ticketsTaxonomy(config)?.build ?? authorable[0] ?? types[0]?.[0] ?? 'feature';

  const rules = [
    ...(config.edgeTypes.includes('blocks')
      ? ['- `blocked` is derived from incoming `blocks` edges — never set it.']
      : []),
    ...(frozen.length && config.edgeTypes.includes('supersedes')
      ? [
          `- Settled ${list(frozen)} nodes are frozen — at a \`done\` status and at a
  \`dropped\` one alike. Record a change of mind as a new node with a
  \`supersedes\` edge to the old one.`,
        ]
      : []),
    `- There is no delete. \`ork archive <ref>\` is the only removal, and
  \`ork restore <ref>\` reverses it.`,
  ];

  return `---
name: ork
description: Read and update the ork context graph — the plan/spec/feature nodes for this repository — via the ork CLI. Use when you need task context, want to record findings or decisions, create or link nodes, or close out a work session.
---

# ork — context graph CLI

The repository's plan lives as markdown nodes on the \`orchestrator\` git
branch. The \`ork\` CLI is how sessions read context and record results.
Every command accepts \`--json\` for machine-readable output; errors exit 1
(JSON errors print \`{"error":{"code","message"}}\`).

Node refs: full ULID, unique ULID prefix, or a filename slug fragment.

## Taxonomy

Node types in this repository:

${types.map(([name, rule]) => `- \`${name}\`${typeNotes(config, name, rule)}`).join('\n')}

Edge types: ${list(config.edgeTypes)}

Statuses are declared per type, and every name maps to one of four fixed
categories — \`todo\` | \`active\` | \`done\` | \`dropped\`. People read the name; every
cross-type question asks by category (\`--category\`), never by name:

${statusVocabularies(config)}

\`archived\` is not a status. It is a separate flag — \`ork archive <ref>\` sets it,
\`ork restore <ref>\` clears it — that hides a node from listings without touching
what happened to it. What a node's status says it is stays true after it is put
away.

The taxonomy above is data on the data branch, written once when the graph was
created — so a repo that predates a type can still gain one, without editing
\`config.yml\` by hand:

\`\`\`sh
ork config add-type <name>       # one type; a built-in name brings its block verbatim
ork migrate --adopt-seed-types   # every built-in type this branch is missing, one commit
\`\`\`

Both are idempotent — a type the branch already has is a no-op that exits 0 —
and both validate the result before committing, so a block the loader would
reject never lands. A name the built-in taxonomy has never heard of gets a
minimal block, printed for you to edit. Neither rewrites this file: run
\`ork write-skill\` afterwards.

A new type can carry its own lifecycle instead: repeat
\`--status <status>:<category>\` once per status, in order, and the first is
where a new node starts. A type the branch already has cannot be redeclared.

## Reading context

\`\`\`sh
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
\`\`\`

### Recency

Every node carries \`lastActivity\` — an ISO 8601 timestamp of the newest commit
that touched its file, in \`--json\` on \`ls\`, \`show\`, \`search\` and \`export\`.
It is when the node was **touched**, not when it was created; creation is
already in the ULID.${
    records.length > 0
      ? ` A \`${records[0]}\` record counts as activity on its parent, so
a ticket somebody closed out yesterday reads as touched yesterday.`
      : ''
  }

\`--since\` filters on it, on \`ls\` and \`search\` alike: \`<n>d\` is a rolling
window back from now (\`7d\`, \`30d\`, \`90d\`), \`YYYY-MM-DD\` is a date, read as
local midnight. Anything else is a usage error rather than an empty listing. A
node git knows nothing about — written but not yet committed — is never inside
a window.

## Pointing at a node

\`\`\`sh
ork zoom <ref>             # frame and select this node in the open ork window
ork zoom <ref> --new-tab   # ... in a new tab, filtered to the node's neighbourhood
\`\`\`

The one command that drives the app instead of printing to you. Use it when
you are about to talk about a node the person cannot see: they are looking at
the same canvas, and this puts the node in front of them instead of asking
them to go and find it. It prints nothing of substance and changes nothing on
the graph.

It reaches the window whatever repository is in front of it: the node you name
is a node of *your* repository, and the window opens or selects that repository
before it frames anything. If the reader is looking at another one, they are
moved to yours.

Plain \`zoom\` lands on the tab the reader is in and never opens one. That is
the polite default, and it has one silent failure: a node their filter is
hiding has no card to frame, so the panel opens on it and the canvas does not
move. \`--new-tab\` is the answer — a tab already anchored at that node if they
have one, otherwise a fresh one showing the node and everything within two hops
of it, framed and selected there. Reach for it when the node may well be
filtered out of what they are looking at, or when what you are about to discuss
is the node *and its surroundings*; reach for plain \`zoom\` the rest of the
time, since a tab is theirs to close.

It reports what the window did rather than that a frame was sent, so every
failure is one you can branch on:

- \`ORK_NO_UI\` — no app window is attached. Nothing was sent and nothing was
  launched; ask the person to open ork.
- \`ORK_NOT_FOUND\` — an unknown ref, exactly as anywhere else.
- \`ORK_NAV_REFUSED\` — the window could not reach that repository, and says
  why.
- \`ORK_NAV_TARGET_INVALID\` — the window got there and the graph no longer
  holds that node.
- \`ORK_UNKNOWN_DELIVERY\`, exit 3 — the window took it and did not answer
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
distinct from a **binding** (repo-truth \`pr\`/\`branch\`).

A tether names **this repository's** node: \`ork tether\` and \`ork untether\`
act on the repository the command is run in, so the same node ID in another
clone is a different node and a different tether.

\`\`\`sh
ork tether <ref>                    # tether the calling session ($ATC_SESSION_ID) to a node
ork tether <ref> --session <atc-id> # orchestrator fallback: tether a spawned session by atc id
ork tether <ref> --retether         # the only way to move an existing tether to a different node
ork untether <ref>                  # clear that node's tether, whoever holds it — idempotent
ork tethers                         # every tether on this machine, with its repository and state
\`\`\`

Both sides are **first-wins**. A session already tethered to a *different*
node — in this repository or any other — is refused with \`ORK_TETHERED\` (the
message names the held node and the \`--retether\` escape); that guard is what
stops a subagent's inherited \`$ATC_SESSION_ID\` from silently re-pointing its
parent's tether. A node another session already holds is refused with
\`ORK_TETHER_HELD\`, which \`--retether\` does **not** override: the node is
theirs until they release it or their session exits, and the refusal leaves
both bindings exactly as they were. Tethering the same node again is a no-op
success. Every tether command needs the ork service for this home
(a command that cannot reach one fails saying why —
\`ORK_SERVICE_STARTING\`, \`ORK_SERVICE_HOST\`,
\`ORK_SOCKET_OVERRIDE_STALE\`); \`ork tether\` additionally needs the daemon's
atc connection (\`ORK_NO_ATC\`), a usable atc session (\`ORK_NO_ATC_SESSION\`)
and resolution inside the polling deadline (\`ORK_ATC_TIMEOUT\`).
\`ORK_BUILD_MISMATCH\` is not about atc at all: the daemon serving this repo
is a different build from the \`ork\` on PATH, so no ordinary operation may
pass between them — the message names both build IDs, the installation the
running daemon came from, and the recovery (\`ork daemon stop\`, wait for the
drain, then start again from the installation you mean to run). Tethers are
cleared automatically when the session exits, and they survive a service
restart — listed as unverified until atc's fleet has been seen whole again.

### Spawning a worker (the orchestrator recipe)

Spawn through atc's MCP tool \`atc_session_spawn\` — \`cwd\` required;
\`name\`, \`prompt\`, \`agent\` optional — passing the build command as the first
prompt${
    ticketsTaxonomy(config)
      ? ', e.g. the `ork-implement` invocation with the ticket ref'
      : ''
  }. atc injects \`$ATC_SESSION_ID\` into the worker's environment, and the
**worker tethers itself** as its first act — no polling, no coordination from
you. Do not tether on the worker's behalf; \`ork tether <ref> --session\` is
the manual fallback for a session that cannot do it itself. No tab appears at
spawn: the node's tab is raised (or spawned) on the user's first attach to the
session, so fanning out five workers adds zero tabs until the user looks.

## Recording work

\`\`\`sh
ork create <type> "Title" --parent <ref> --body-stdin   # types: ${authorable.join('|')}
ork body <ref> --json       # read the body AND the version it is at
ork body <ref> --stdin --expect-body-version <version>   # replace the body you read
ork status <ref> ${statusFor(config, example, 'done')}       # ${example}: ${statusNames(example, config).join(' | ')} — per type
ork archive <ref>           # hide it without changing what happened to it
ork edge add <ref> <type> <target>   # ${config.edgeTypes.join('|')}
ork bind <ref> --pr 142 --branch feat/x
\`\`\`

**A body write replaces the body you read, and only that one.** \`--stdin\`
replaces the whole document, so read it first — and the read is what the write
is conditional on: \`--expect-body-version\` names the version you read, and a
write without it is refused with \`ORK_PRECONDITION_REQUIRED\`. If somebody
edited the node in between, the write is refused with \`ORK_BODY_CONFLICT\`
carrying their text and its version; read again, redo your edit on top of what
is there, and save against the version you just read. Nothing is ever written
by a refused save.

Read with \`--json\` when you are about to write: it answers with \`body\` and
\`bodyVersion\` in one read, and two separate reads — the text, then the
version — can straddle somebody else's commit. Metadata is not part of a body
version: a claim, a status or a title moving under you does not conflict your
save.

**Bodies are read in the app, not the terminal.** Every body you write — a
ticket, findings, a close-out — renders as markdown in a panel somebody reads
later. Write a document: headings, lists, blank lines between thoughts. A
terminal-compressed paragraph of run-on clauses is unreadable there, and the
record is the product.

## Claiming work

\`\`\`sh
ork claim <ref> --owner <label>      # take it: prints the node ID, owner and token
ork claim <ref> --json               # no --owner: read the claim that is there
ork release <ref> --token <token>    # give it back
ork release <ref> --force            # break somebody else's, deliberately
\`\`\`

**One claim, one winner.** Two sessions racing for one node produce one claim
and one \`ORK_CLAIM_CONFLICT\` naming the owner — including when both use the
same label, because a label is reusable and an equal label is not proof of the
same claimant. **Keep the token**: a release that does not name the current one
answers \`ORK_CLAIM_TOKEN_MISMATCH\` and changes nothing.

**If a claim's answer is lost, read it — never claim again.** \`ork claim <ref>
--json\` says who holds it and with which token, which is exactly the question a
repeated acquisition cannot answer. Claims survive disconnect and restart, and
never expire; \`--force\` is how a claim whose holder is gone is broken, and it
is a deliberate act, not a retry.

\`ork meta\` cannot write \`claimed\` or \`claimToken\` — it refuses them rather
than appearing to work.

Notes:
${rules.join('\n')}
${
  wayfinderTaxonomy(config)
    ? `
## Planning something too big for one session

Do not try to hold it all at once. The \`ork-wayfinder\` skill charts an oversized
effort as a map of decision tickets on this graph and resolves them one at a
time, and \`ork frontier <map>\` is how a session finds what it may take. When the
next question is one only the user can answer, the \`ork-interview\` skill runs
that conversation in rounds and records what was decided.

Once the map's decisions are all resolved, \`ork-spec\` synthesizes them into one
build-ready spec document${
        ticketsTaxonomy(config)
          ? `, and \`ork-tickets\` cuts that spec into the build
tickets agents work from — one of which an agent session holding just its ref
then works end to end with \`ork-implement\``
          : ''
      }.
`
    : ''
}
## Closing a session (required)

Before you finish, write a close-out summary. Blank summaries are refused.

The summary is a markdown document written for the **next** session: decisions
with their why, what moved with pointers, open questions phrased sharply enough
to act on cold — not a recap of your activity. \`ork prompt close.md\` prints
the shape; fill every section:

\`\`\`sh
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
\`\`\`
`;
}

/**
 * The node and edge names the wayfinder workflow needs, taken from live config
 * by the behavior each one is chosen for rather than by its name — so a repo
 * that renames a type gets a correct skill, and a repo that drops the behavior
 * gets no wayfinder skill instead of one that lies.
 */
export interface WayfinderTaxonomy {
  /** Container the map itself is. */
  map: string;
  /** Ticket type: frozen once settled, so its body is the durable resolution. */
  ticket: string;
  /** Read-only type a research ticket hangs its findings on, if the repo has one. */
  research: string | null;
  /** The edge that orders the map. Without it there is no frontier. */
  blocks: string;
  /** How a resolved ticket is revised, if the repo has the edge for it. */
  supersedes: string | null;
}

const authorable = (rule: TypeRule): boolean => rule.humanAuthored !== false;

/**
 * The map is a plain container: authorable, spawns no session, holds no
 * bindings, gets no worktree, and is not the ticket type. The concept mapping
 * fixes it as `group`, so that name wins when it is present; the fallback picks
 * the lightest such type by context weight, which is what a container is —
 * the node that contributes least on its own because its children carry it.
 */
function containerType(config: OrkConfig, ticket: string): string | null {
  const candidates = Object.entries(config.types).filter(
    ([name, rule]) =>
      name !== ticket &&
      authorable(rule) &&
      !rule.session &&
      !rule.bindings?.length &&
      !rule.worktree &&
      !rule.freezeAtTerminal,
  );
  if (candidates.length === 0) return null;
  const byName = candidates.find(([name]) => name === 'group');
  if (byName) return byName[0];
  return candidates.reduce((best, entry) =>
    (entry[1].contextWeight ?? 1) < (best[1].contextWeight ?? 1) ? entry : best,
  )[0];
}

export function wayfinderTaxonomy(config: OrkConfig): WayfinderTaxonomy | null {
  if (!config.edgeTypes.includes('blocks')) return null;
  const ticket = Object.entries(config.types).find(([, rule]) => rule.freezeAtTerminal)?.[0];
  if (!ticket) return null;
  const map = containerType(config, ticket);
  if (!map) return null;
  return {
    map,
    ticket,
    research:
      Object.entries(config.types).find(
        ([, rule]) => rule.session?.permissionMode === 'readOnly',
      )?.[0] ?? null,
    blocks: 'blocks',
    supersedes: config.edgeTypes.includes('supersedes') ? 'supersedes' : null,
  };
}

/**
 * What each status means to a map, keyed by **category** — the layer that is
 * fixed. A repo that renames `ruled` to `settled` changes the word the skill
 * prints, never the meaning printed beside it, and a config that adds a name
 * gets prose for it for free. Keying this by name is what let the old copy go
 * stale the moment the vocabulary moved.
 *
 * `archived` is deliberately absent: it left the status axis and became a flag.
 * ARCHIVED_ROLE below is where the skill says so.
 */
export const STATUS_ROLE: Record<StatusCategory, string> = {
  todo: '**open**. The question is asked and nobody has taken it.',
  active: '**being worked**. A session is resolving it right now.',
  done: '**resolved**, and frozen: the body is the answer, permanently.',
  dropped: `**ruled out** — decided against, or past the destination. Frozen exactly
  like a resolution, because a dead question must not be quietly edited into a
  live one.`,
};

/**
 * The archived flag, in the same voice as the statuses it is no longer one of.
 * A ticket's status says what happened to it; the flag says whether you should
 * be looking at it. Two questions, two answers — which is the point of the
 * split, and the thing a session that learned the old model gets wrong.
 */
const ARCHIVED_ROLE = `\`archived\` is **not** one of these. It is a separate flag — \`ork archive <ticket>\`
sets it and \`ork restore <ticket>\` clears it — that hides a ticket from listings
while leaving its status exactly as it was. Ruling a ticket out of scope is both
acts: the status is the verdict, the flag is the housekeeping.`;

/**
 * The wayfinder workflow in ork verbs. Its own skill rather than a section of
 * the ork skill, because charting a map is a heavyweight ritual a user asks
 * for — every session that just wants `ork ls` should not carry it.
 *
 * Null when this repo's taxonomy cannot express wayfinding: no `blocks` edge
 * leaves the frontier undefined, and no type frozen at done leaves a
 * resolution nothing can be recorded in. Half a workflow is worse than none.
 */
export function renderWayfinderSkill(config: OrkConfig): string | null {
  const t = wayfinderTaxonomy(config);
  if (!t) return null;

  const open = statusFor(config, t.ticket, 'todo');
  const working = statusFor(config, t.ticket, 'active');
  const resolved = statusFor(config, t.ticket, 'done');
  const ruledOut = statusFor(config, t.ticket, 'dropped');
  const statuses = statusesOf(t.ticket, config)
    .map((status) => `- \`${status.name}\` — ${STATUS_ROLE[status.category]}`)
    .join('\n');

  const researchFlavor = t.research
    ? `- \`ticket=research\` (AFK) — a fact outside this working directory that a
  decision waits on: docs, a third-party API, prior art. Resolve it with a
  subagent, then park the findings on their own \`${t.research}\` node parented to
  the ticket, and put the answer the decision needs in the ticket body.
  Research is the one flavor exempt from one-ticket-per-session: fire them in
  parallel.`
    : `- \`ticket=research\` (AFK) — a fact outside this working directory that a
  decision waits on. Resolve it with a subagent and write the findings into the
  ticket body. Research is the one flavor exempt from one-ticket-per-session:
  fire them in parallel.`;

  const revision = t.supersedes
    ? `Changed your mind about a resolved ticket? You cannot edit it — it is frozen.
Create a new \`${t.ticket}\` carrying the new answer and point it at the old one:
\`ork edge add <new> ${t.supersedes} <old>\`. The old ticket stays as the record of what
was believed, and when.`
    : `A resolved ticket is frozen and cannot be edited. Record a change of mind as
a new \`${t.ticket}\` that says what it replaces.`;

  return `---
name: ork-wayfinder
description: Plan an effort too big for one agent session as a map of decision tickets on the ork graph, then resolve them one at a time until the way to the destination is clear. Use when the user asks to chart a wayfinder map, work through one, or plan something too large to hold in one session.
---

# ork-wayfinder

A loose idea has arrived — too big for one session, and wrapped in fog: the way
from here to the **destination** is not visible yet. Wayfinding is about finding
that way, not charging at the destination. This skill charts the way as a **map**
on the ork context graph, then works its **decision tickets** — questions whose
resolution is a decision, not slices of a build to execute — one at a time until
the route is clear.

The destination varies per effort, and naming it is the first act of charting:
it might be a spec to hand off, a decision to lock before planning starts, or a
change made in place. Naming it fixes the scope, so it is settled first.

## Plan, don't do

Wayfinder is **planning** by default: each ticket resolves a decision, and the
map is done when nothing is left to decide before someone goes and builds. The
pull to just do the work is usually the signal you have reached the edge of the
map and it is time to hand off. An effort can override this in its **Notes** —
carrying execution into the map itself — but absent that, produce decisions, not
deliverables.

## Refer by name

Every node has a title and a short id. In everything a human reads — narration,
map prose, commit messages — name the node and give its short id: "Choose the
store (\`01kz9v2q3r\`)". Never a bare ULID. A wall of ids is illegible; titles read
at a glance. \`ork\` accepts the short id, a unique id prefix, or a slug fragment
wherever a ref is wanted, so the readable form is also the usable one.

## What the map is made of

| wayfinder | ork |
| --- | --- |
| the map | a \`${t.map}\` node |
| a ticket | a \`${t.ticket}\` node, child of the map |
| the question | the ticket's body, while it is open |
| the resolution | the same body, rewritten before the ticket is closed |
| blocking | a \`${t.blocks}\` edge — \`A ${t.blocks} B\` means A must close before B is takeable |
| the frontier | \`ork frontier <map>\` |
| a claim | \`ork claim\` and \`ork release\` — the \`claimed\` key with its token |
| the fog | prose in the map body, under "Not yet specified" |
| out of scope | a \`${ruledOut}\` ticket, archived, plus a line in the map body |

Ticket status is the whole lifecycle:

${statuses}

${ARCHIVED_ROLE}

## The map body

The whole effort at low resolution, loaded once per session. Start from the
shipped template:

\`\`\`sh
ork prompt wayfinder-map.md
\`\`\`

Its sections are **Destination**, **Notes**, **Not yet specified** and **Out of
scope**. There is deliberately **no "Decisions so far" index**: the listing of
the map's resolved children is the index, and each resolved ticket's frozen body
is the detail.

\`\`\`sh
ork ls <map> --status ${resolved}     # the index — every decision made, in order
ork ls <map>                   # every live ticket under the map
\`\`\`

Never restate a resolution in the map body. Two copies of an answer is one copy
too many, and the one you forget to update is the one the next session reads.

## Tickets

A ticket's body is **the question**, sized to one session — nothing else. The
answer is not in the body while the ticket is open; it *replaces* the body when
the ticket is resolved.

\`\`\`sh
ork create ${t.ticket} "Which store backs the queue?" --parent <map> --body-stdin
\`\`\`

Every ticket carries a flavor in meta, and is either **HITL** — worked *with* a
human who speaks for themselves — or **AFK**, driven by the agent alone. A HITL
ticket only resolves through that live exchange; an agent that answers the
human's side of it has broken the ticket, not resolved it.

${researchFlavor}
- \`ticket=prototype\` (HITL) — build something cheap and concrete to react to
  when "how should it look" or "how should it behave" is the real question.
- \`ticket=grilling\` (HITL) — conversation. The default case. Resolve it with the
  \`ork-interview\` skill, which runs the questions in rounds and writes the
  resolution back here.
- \`ticket=task\` (HITL or AFK) — manual work that must happen before a decision
  can be made: provisioning access, moving data so its shape can be seen. The
  one flavor that *does* rather than decides, and it earns its place only by
  unblocking a decision.

\`\`\`sh
ork meta <ticket> ticket=grilling hitl=yes
\`\`\`

Mark every HITL ticket \`hitl=yes\` when you create it. It is the flag that tells
a later session it may not resolve this one alone.

## Blocking and the frontier

Wire blocking in a **second pass**, after the tickets exist — nodes need ids
before they can reference each other.

\`\`\`sh
ork edge add <blocker> ${t.blocks} <blocked>
\`\`\`

\`\`\`sh
ork frontier <map>              # takeable now: ${open}, unblocked, unclaimed, unarchived
ork frontier <map> --blocked    # what is waiting, and on what
ork frontier <map> --tree       # widen past direct children
\`\`\`

A ticket leaves the frontier the moment it is claimed, blocked, or resolved. A
blocker stops blocking once it is settled either way — \`${resolved}\` or \`${ruledOut}\` — or
once it is archived. Resolving a ticket and ruling one out of scope both open
the way past it.

## Fog of war

The map is *deliberately* incomplete: do not chart what you cannot yet see.
Beyond the live tickets lies the fog — decisions you can tell are coming but
cannot pin down, because they hang on questions still open. The map body's **Not
yet specified** section is where that dim view is written, as prose. It is not
tickets, and it is not nodes.

**Fog or ticket?** The test is whether you can state the question *now* — not
whether you can answer it now.

- **Ticket** when the question is already sharp, even if it is blocked.
- **Fog** when you cannot yet phrase it that sharply. Do not pre-slice fog into
  ticket-sized pieces: one patch may graduate into several tickets, or none.

Resolving a ticket clears the fog ahead of it. Graduate whatever is now
specifiable into fresh tickets and delete that patch from **Not yet specified**,
so it lives in exactly one place.

## Out of scope

Fog only ever gathers *toward* the destination, so work beyond the destination
is not fog — it is out of scope, and it never graduates. When a ticket turns out
to sit past the destination, do not resolve it. Say why, rule it out, then put
it away:

\`\`\`sh
ork meta <ticket> scope=out reason="past the destination — separate effort"
ork status <ticket> ${ruledOut}
ork archive <ticket>
\`\`\`

**Both acts, in that order.** \`${ruledOut}\` is the verdict — it is what the graph
answers with forever after when asked what became of this ticket — and
archiving is what takes it out of the way. Archiving alone would hide the
ticket while saying nothing about why, and a later reader could not tell a
ruling from a tidy-up. The scope note goes on first because a \`${t.ticket}\` freezes
the moment its status is settled, and after that the flag is the only thing
left that may be written.

Then leave one line in the map body's **Out of scope** section: the gist, why it
is out, and the ticket's title and short id. Ruling out of scope is a scoping
act, not a step on the route, which is why it does not belong in the index of
decisions.

Rule a ticket out **while it is still open**. Once it is settled — \`${resolved}\` as
much as \`${ruledOut}\` — it is frozen, and a frozen ticket will not take the scope
note. For a resolved one that is the right answer, because a resolved ticket
was on the route.

## Chart the map

The user arrives with a loose idea.

1. **Name the destination.** Interview the user until you can state in one or
   two lines what reaching the end of this map looks like.
2. **Map the frontier**, breadth-first: fan out across the whole space rather
   than deep on any one thread, surfacing the open decisions and the first steps
   takeable now. **If this surfaces no fog** — the way is already clear and the
   whole journey fits one session — say so and stop. There is nothing to chart.
3. **Create the map** from the template, with Destination and Notes filled in
   and the fog sketched into "Not yet specified":
   \`\`\`sh
   ork prompt wayfinder-map.md > /tmp/map.md   # then edit it
   ork create ${t.map} "<destination in a phrase>" --body-file /tmp/map.md
   \`\`\`
4. **Create the tickets you can specify now** as children of the map, each body
   the question and each with its flavor meta.
5. **Wire the \`${t.blocks}\` edges in a second pass.** Wiring is what sorts the
   tickets into the frontier and the blocked.
6. **Fire the research tickets** — they are the exception to one per session.
7. **Stop.** Charting resolves nothing. Report the map's title and short id, the
   frontier, and what is still fog.

## Work through the map

The user arrives with a map. Without a named ticket, you pick the next one.

1. **Load the map body** — the low-resolution view. Not every ticket body.
2. **Choose a ticket**: the one the user named, else the first from
   \`ork frontier <map>\`. **Claim it before any work**, so concurrent sessions
   skip it:
   \`\`\`sh
   ork claim <ticket> --owner <your name>   # prints the claim's token — keep it
   ork status <ticket> ${working}
   \`\`\`
   **The claim is one operation and it either wins or it does not.** A ticket
   somebody already holds answers \`ORK_CLAIM_CONFLICT\` naming its owner — even
   under your own label, because a label is not proof of a claimant. **Keep the
   token it printed**: it is what releases the claim, and \`ork claim <ticket>
   --json\` reads it back if you lose it. Moving the status is the courtesy
   half: it tells a human reading the map what is happening. Neither
   substitutes for the other.
3. **Check the flag.** \`hitl=yes\` means the human resolves it with you. If they
   are not here, release the claim (\`ork release <ticket> --token <token>\`),
   set the status back to \`${open}\`, and say so. Do not answer it for them.
4. **Resolve it.** Zoom as needed: \`ork show <ref> --body\` on any related or
   resolved ticket, \`ork backlinks <ref>\` for what points at it. Follow whatever
   the map's **Notes** section tells you to.
5. **Write the resolution into the ticket body, and only then close it:**
   \`\`\`sh
   ork body <ticket> --json       # the question, and the version it is at
   ork body <ticket> --stdin --expect-body-version <version>   # the answer, and what it rules out
   ork status <ticket> ${resolved}       # freezes the body — irreversibly
   \`\`\`
   **This order is not a style preference.** A \`${t.ticket}\` freezes the instant it
   reaches \`${resolved}\`. Close first and the body is frozen as the question, with no
   way to ever write the answer into it — the resolution is bricked, and the
   only repair is a whole new ticket. Write, verify with \`ork body <ticket>\`,
   then close.

   The write is conditional on the read: \`--expect-body-version\` names the
   version the \`--json\` read answered with, and a write without it is refused
   with \`ORK_PRECONDITION_REQUIRED\`. \`ORK_BODY_CONFLICT\` means somebody
   edited the ticket while you were composing — it carries their text, and
   nothing was written; read again and redo your answer on top of theirs.
6. **Update the map.** Graduate the fog this answer made specifiable into new
   tickets (create, then wire \`${t.blocks}\` in a second pass) and clear those
   patches from "Not yet specified". If the answer put a ticket past the
   destination, rule it out of scope — \`${ruledOut}\`, then archive — rather than
   resolving it. Do not append anything to a "Decisions so far" list — there is
   none, by design.
7. **Close the session.** \`ork prompt close.md\` prints the close-out shape;
   fill it as a markdown document — decisions with their why, what moved with
   pointers, open questions sharp enough to act on cold — and pipe it to
   \`ork session close --node <ticket> --stdin\`. The record is for the next
   session, not a recap of this one.

**Never resolve more than one ticket per session** — research tickets excepted.
Each resolution changes what the next question should be, and a session that
resolves three has answered the second and third against a map it stopped
reading after the first.

${revision}

## When the map is finished

The frontier is empty, every ticket is resolved or ruled out of scope, and
there is nothing left to decide before someone builds. **The way is clear — the
map is done.** What follows is a different job, with its own skill:

- **\`ork-spec\`** synthesizes the map's frozen decisions into one build-ready
  spec document, puts it through a mandatory adversarial review, and freezes it
  at the owner's ACK.${
    ticketsTaxonomy(config)
      ? `
- Once that spec is ACKed, **\`ork-tickets\`** cuts it into the build tickets
  agents actually work from, in their own build group beside this map.`
      : ''
  }

Do not start ${ticketsTaxonomy(config) ? 'either one' : 'it'} here. A session that charts, resolves and then keeps
going has stopped reading the map it is acting on.

## The ork facts this workflow assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes \`--json\`; failures exit 1.
- \`ork ls <ref>\`, \`ork show <ref> --body\`, \`ork search <query>\`,
  \`ork backlinks <ref>\` read; \`ork create\`, \`ork body\`, \`ork status\`,
  \`ork meta\`, \`ork edge add\`, \`ork archive\`, \`ork restore\` write.
- \`ork meta <ref> <key>=\` with an empty value deletes the key — every key but
  the two a claim is made of. \`claimed\` and \`claimToken\` are protected, and
  \`ork meta\` refuses them outright rather than appearing to work.
- \`ork claim <ref> --owner <label>\` takes a claim and prints its token,
  \`ork claim <ref> --json\` reads the claim that is there, \`ork release <ref>
  --token <token>\` gives it back, \`ork release <ref> --force\` breaks it.
- \`ork body <ref> --stdin --expect-body-version <version>\` **replaces** the
  body, and requires that version from a read first — \`ork body <ref>
  --json\` answers with \`body\` and \`bodyVersion\` together.
- **There is no delete.** \`ork archive\` is the only removal, \`ork restore\`
  reverses it, and archived nodes stay readable with \`--all\`.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners.
- Concurrent sessions may be working the same map. The claim is what keeps you
  off each other's tickets, so claim first and release what you do not finish.
`;
}

/**
 * The wayfinder names plus the one the interview adds: somewhere to keep the
 * ubiquitous language. Same derivation discipline — behavior, not names.
 */
export interface InterviewTaxonomy extends WayfinderTaxonomy {
  /** Type of the living glossary doc: authorable, never frozen, no session. */
  glossary: string;
}

/**
 * The glossary is a plain document: the same candidate pool a map is drawn
 * from, ranked the opposite way. A container is the type that contributes
 * least on its own because its children carry it; a reference document is the
 * one that carries the most on its own, which is why context weight sorts them
 * apart. The concept mapping fixes it as `doc`, so that name wins when present.
 */
function documentType(config: OrkConfig, ticket: string, map: string): string {
  const candidates = Object.entries(config.types).filter(
    ([name, rule]) =>
      name !== ticket &&
      authorable(rule) &&
      !rule.session &&
      !rule.bindings?.length &&
      !rule.worktree &&
      !rule.freezeAtTerminal,
  );
  const byName = candidates.find(([name]) => name === 'doc');
  if (byName) return byName[0];
  const notTheMap = candidates.filter(([name]) => name !== map);
  if (notTheMap.length === 0) return map;
  return notTheMap.reduce((best, entry) =>
    (entry[1].contextWeight ?? 1) > (best[1].contextWeight ?? 1) ? entry : best,
  )[0];
}

/**
 * Null on exactly the taxonomies wayfinding cannot express, because the
 * interview is how a ticket gets resolved: no type frozen at done means no
 * durable resolution to write, and no `blocks` edge means a branch that
 * outgrows the session has nothing to graduate into. A glossary type always
 * exists once those hold — the map's own type is the floor.
 */
export function interviewTaxonomy(config: OrkConfig): InterviewTaxonomy | null {
  const t = wayfinderTaxonomy(config);
  if (!t) return null;
  return { ...t, glossary: documentType(config, t.ticket, t.map) };
}

/**
 * Grilling and domain modeling as one loop, in ork verbs. Its own skill rather
 * than a section of `ork-wayfinder`, because "grill me about this" is a thing
 * users ask for with no map anywhere — burying it inside the charting ritual
 * would make the smaller, more common case unreachable.
 */
export function renderInterviewSkill(config: OrkConfig): string | null {
  const t = interviewTaxonomy(config);
  if (!t) return null;

  const open = statusFor(config, t.ticket, 'todo');
  const working = statusFor(config, t.ticket, 'active');
  const resolved = statusFor(config, t.ticket, 'done');
  // The glossary is the living document the whole skill turns on; a parked
  // summary is a record. Same type, opposite intents, so they take opposite
  // done-category names.
  const living = livingStatus(config, t.glossary);
  const filed = recordStatus(config, t.glossary);

  const findings = t.research
    ? `A substantial answer gets its own \`${t.research}\` node so the next session can
read it too; a one-line fact just goes in the round.`
    : `A fact worth keeping outlives the round: put it in the ticket body, not only
in the transcript.`;

  const revision = t.supersedes
    ? `A resolved ${t.ticket} is frozen. Reopening it later means a new \`${t.ticket}\`
carrying the new ruling and \`ork edge add <new> ${t.supersedes} <old>\` — the old one
stays as the record of what was believed, and when.`
    : `A resolved ${t.ticket} is frozen. Reopening it later means a new \`${t.ticket}\`
that says what it replaces.`;

  return `---
name: ork-interview
description: Interview a human in rounds until you reach shared understanding — grill a plan, decision or idea, sharpen the domain language it is phrased in, and record the resolution on the ork graph. Use when the user asks to be grilled or to stress-test their thinking, when resolving a HITL decision ticket, or when domain terminology needs pinning down.
---

# ork-interview

Interview the human until you reach a **shared understanding**, then record it
where the next session will find it. Two disciplines run as one loop: **grilling**
— working the design tree in rounds of questions — and **domain modeling** —
sharpening the words the answers are phrased in, as they are spoken.

The point is not to gather requirements and go build. It is to leave nothing
being decided by a guess: yours, silently, later.

## Two ways in

- **A ticket.** A \`${t.ticket}\` node marked \`hitl=yes\` — usually \`ticket=grilling\` —
  under a map. The resolution belongs in its body. See \`ork-wayfinder\` for how
  maps and tickets work; this skill is how one of them gets resolved.
- **Standalone.** "Grill me about X", no map, no ticket. The loop below is
  identical; only the recording differs.

## The frontier of questions

Map the problem as a **design tree**: every decision branches into the decisions
that hang off it. The **frontier** is every question whose prerequisites are
already settled — what you can ask *now* without guessing at answers you have
not heard yet.

This is a map's frontier one scale down: there, tickets across sessions; here,
questions inside one conversation. Same rule governs both — nothing is takeable
until what it depends on has settled. When the tree outgrows the conversation,
the graph is where it goes on living.

## Rounds

Ask the whole frontier in one round, then stop and wait for the answers.

- **Number and title every question.** A titled question can be answered out of
  order and referred back to; an unlabelled wall of prose cannot.
- **Give your recommended answer, first.** Always have one, and say why in a
  line. An interview with no recommendations is an interrogation: it hands the
  work back to the human, who came to you precisely to not do it.
- **Hold the dependents.** A question whose answer depends on another question
  still open *in this round* belongs to a later round. Asking it now forces the
  human to answer two things at once and gets you a muddle.

\`\`\`
Q1 — <short title>
<the question, and the live options as you see them>
Recommended: <your answer, and the reason in one line>

Q2 — <short title>
...
\`\`\`

If your harness has a structured question tool, use it for these — choosing
among live options is what it is for — and put the recommended option first in
the list; the block above is the fallback shape. It is for round questions
only: never put a summary, a resolution, or an ACK inside it.

Each round's answers reshape the tree: settled decisions push the frontier
outward and unblock what depended on them. Recompute the frontier and ask the
next round. Answers that contradict an earlier one are not a nuisance — say so
plainly and re-ask the question they invalidated.

## Never ask what you can look up

**Facts are your job. Decisions are theirs.** Anything answerable from the
filesystem, the repo, the graph or the docs goes to a sub-agent — and it goes
*mid-round*, not as a reason to delay the round.

Do not block on it. A running investigation is an unsettled prerequisite, so
only the questions downstream of it wait; ask the rest of the frontier now and
fold the findings in when they land.

${findings}

The graph is a lookup too: \`ork search <query>\`, \`ork show <ref> --body\`,
\`ork backlinks <ref>\`. A question a resolved ticket already answers is not a
question — it is homework you skipped.

## When a branch outgrows the session

Some branch will be too big to settle here. Do not force it into this
conversation, and do not let it die in scrollback.

- **Under a map**, graduate it into its own ticket:
  \`\`\`sh
  ork create ${t.ticket} "<the question, sharply phrased>" --parent <map> --body-stdin
  ork meta <new> ticket=grilling hitl=yes
  ork edge add <new> ${t.blocks} <whatever it now blocks>
  \`\`\`
  Wire the \`${t.blocks}\` edges in a second pass, once the new tickets have ids.
- **Standalone**, with nowhere to put a ticket: name the branch in the
  resolution summary as an open question, in enough detail that it can be asked
  again cold. An unresolved branch that is *written down* is a finding; one that
  is only remembered is a leak.

## Done is an ACK, not an empty frontier

The interview is over when all three hold:

1. The frontier is empty — every branch visited or explicitly graduated.
2. Nothing is silently assumed. Anything you filled in yourself is stated as
   yours, out loud, and confirmed.
3. **The human has explicitly ACKed a resolution summary.** Write the summary —
   what was decided, what it rules out, what graduated, what is still open — **as
   prose in the conversation**, then ask for confirmation in plain text:
   "confirm, or tell me what to change." Do not wrap the summary in a structured
   question tool — it is text to read, not a choice among options, and a picker
   holding a wall of decisions is unreadable exactly when reading matters most.

**Take no action on the decision before that ACK.** Not a commit, not a file, not
a status change. Silence is not agreement, "sounds good" to some other question
is not an ACK of the summary, and anything short of clear agreement is not an
ACK either.

## Recording it — the ticket case

Claim the ticket before the first question, so a concurrent session does not
work it too:

\`\`\`sh
ork claim <ticket> --owner <your name>   # prints the claim's token — keep it
ork status <ticket> ${working}
\`\`\`

**The claim either wins or it does not.** A ticket somebody already holds
answers \`ORK_CLAIM_CONFLICT\` naming its owner, under your own label as much as
anybody's; the status beside a won claim is how a human reading the map sees
that somebody is on it. Setting the status claims nothing on its own.

**Keep the token the acquisition printed** — it is what releases the claim.
\`ork claim <ticket> --json\` reads it back if it is lost, which is the whole
recovery path: never claim twice to find out whether you claimed.

\`hitl=yes\` means this ticket resolves **only** through live exchange. If the
human is not here — or leaves mid-interview — release it and stop:

\`\`\`sh
ork release <ticket> --token <token>
ork status <ticket> ${open}
\`\`\`

An agent that answers the human's side of a HITL ticket has not resolved it, it
has broken it: the ticket now reads as settled, and the one thing it was for —
the human's actual opinion — never happened. Releasing an unfinished claim
costs nothing. Faking the other half costs the decision.

Once ACKed, write the resolution into the body **before** closing:

\`\`\`sh
ork body <ticket> --json       # the question, and the version it is at
ork body <ticket> --stdin --expect-body-version <version>
                               # the question as finally understood, the answer,
                               # the alternatives weighed and why they lost
ork body <ticket>              # read it back
ork status <ticket> ${resolved}       # freezes the body — irreversibly
\`\`\`

**The order is the whole point.** A \`${t.ticket}\` freezes the instant it reaches
\`${resolved}\`. Close first and you have frozen the question with no answer in it, and
no way to add one — the interview is spent and the record is empty. Write,
verify, then close.

The body is the minutes: someone who was not in the room should be able to read
it and know not just what was decided but what was rejected. Write it as a
markdown document — headings, lists, blank lines — it renders in the app's
panel, not a terminal. Then close the session record the same way:
\`ork prompt close.md\` prints the shape; fill it and pipe it to
\`ork session close --node <ticket> --stdin\`.

${revision}

## Recording it — no ticket, no map

The ACKed summary is still the artifact; the transcript is not. Offer to park it
as a record — written once, finished when it lands:

\`\`\`sh
ork create ${t.glossary} "<what was decided, in a phrase>" --status ${filed} --body-stdin
\`\`\`

with the decisions, the rejected alternatives, and the branches left open. If
the user would rather not, say plainly that this interview now lives only in
this transcript — then let it go. It is their call, not yours.

## Sharpen the language as it is spoken

Domain modeling is not a phase after the interview. It runs *inside* the rounds:

- **Challenge terminology that contradicts the glossary** — immediately, not in
  a tidy-up pass. "The glossary defines *claim* as X, but you are using it as Y
  — which is it?" Accommodate nothing silently. A word that quietly means two
  things becomes two implementations, and the merge is somebody's week.
- **Refine fuzzy terms into precise ones.** When a term is vague or overloaded,
  propose the canonical one: "you said *account* — the Customer, or the login?"
  Then use the winner for the rest of the interview.
- **Stress-test boundaries with concrete scenarios.** Invent the awkward case
  and make them rule on it: "what happens when a claimed ticket's blocker
  reopens?" Models are wrong at their edges, and a specific scenario finds the
  edge without an argument about definitions.
- **Cross-reference the code.** When stated behavior and the implementation
  might disagree, send an investigator to check while the round continues. If
  they contradict each other, put the contradiction to the human — do not
  quietly pick the one you like. "The code archives the whole node; you just
  said a field can be archived on its own — which is right?"

## The glossary

The ubiquitous language lives in one living \`${t.glossary}\` node. **Find it — never
hardcode an id:**

\`\`\`sh
ork search "domain glossary" --type ${t.glossary}
ork ls --type ${t.glossary}   # if the search comes up empty
\`\`\`

**Update it the moment a term resolves** — same session, same round, before the
next question:

\`\`\`sh
ork body <glossary> --json           # read it whole, and the version it is at
ork body <glossary> --stdin --expect-body-version <version>   # write it back whole
\`\`\`

A body write replaces the whole body, so read before you write — and the write
says which body it replaces. \`--expect-body-version\` names the version that
read answered with; without it the write is refused
(\`ORK_PRECONDITION_REQUIRED\`), and if another session added a term while you
were composing, \`ORK_BODY_CONFLICT\` hands you their glossary instead of
overwriting it. Read again, add your entry to theirs, save against the version
you just read. Do not batch
glossary updates to the end: the batch is what gets dropped when the session
runs long, and the term you did not write down is the one the next session
re-litigates.

Keep it a glossary. It says what words **mean** here — not how they are
implemented, not what is planned, not a scratch pad. It stays \`${living}\`: a
document that is current and editable forever, never a finished record.

**No glossary yet?** Do not create one preemptively. At the first term that
actually resolves, propose it:

\`\`\`sh
ork create ${t.glossary} "domain glossary" --status ${living} --body-stdin
\`\`\`

## When a ruling deserves its own node

An interview produces many small rulings. Most of them belong in the ticket body
or the brief of the work they govern. A ruling earns its **own \`${t.ticket}\` node**
only when all three hold:

1. **Reversal costs something real** — changing your mind later is not free.
2. **A future reader needs the context** — they will ask "why is it like this?"
3. **Genuine alternatives existed** — and one was chosen, for reasons.

Miss one and skip it. A graph full of ceremonial decisions is a graph nobody
reads, and the ruling that mattered is lost among them. Below the bar, the
ruling lives where the work is.

## The ork facts this loop assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes \`--json\`; failures exit 1.
- Refer to nodes by title and short id in anything a human reads — "the glossary
  (\`01kz9v2q3r\`)" — never a bare ULID.
- \`ork meta <ref> <key>=\` with an empty value deletes the key — every key but
  the two a claim is made of. \`claimed\` and \`claimToken\` are protected, and
  \`ork meta\` refuses them outright rather than appearing to work.
- \`ork claim <ref> --owner <label>\` takes a claim and prints its token,
  \`ork claim <ref> --json\` reads the claim that is there, \`ork release <ref>
  --token <token>\` gives it back, \`ork release <ref> --force\` breaks it.
- \`ork body <ref> --stdin --expect-body-version <version>\` **replaces** the
  body, and only the body you read: \`ork body <ref> --json\` answers with
  \`body\` and \`bodyVersion\` together, and the write names that version.
  Without it: \`ORK_PRECONDITION_REQUIRED\`. Against a version somebody has
  moved past: \`ORK_BODY_CONFLICT\`, carrying their text, nothing written.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners.
- There is no delete. \`ork archive <ref>\` is the only removal, and
  \`ork restore <ref>\` reverses it.
`;
}

/**
 * The interview's names plus the role the spec plays among them. A spec is a
 * document, and a repo has one notion of what a document is — so the type is
 * the same one the glossary lives in, named here for the role it fills rather
 * than resolved a second way.
 */
export interface SpecTaxonomy extends InterviewTaxonomy {
  /** Type the spec document is. */
  spec: string;
  /** Plain association, if the repo has it: spec ↔ its review. */
  relates: string | null;
}

/**
 * Null on exactly the taxonomies the interview cannot express, and for the
 * same reason one step later: a spec synthesizes resolved tickets, so no type
 * frozen at done means there are no frozen resolutions to synthesize, and no
 * `blocks` edge means no map was ever ordered into one.
 */
export function specTaxonomy(config: OrkConfig): SpecTaxonomy | null {
  const t = interviewTaxonomy(config);
  if (!t) return null;
  return {
    ...t,
    spec: t.glossary,
    relates: config.edgeTypes.includes('relates') ? 'relates' : null,
  };
}

/**
 * Synthesis of a finished map into one build-ready document, plus the review
 * that has to survive before anyone builds from it. Its own skill rather than
 * a phase of `ork-wayfinder`, because it runs once at the end of a map and a
 * session doing it holds a different job entirely: not deciding anything, only
 * writing down what was already decided.
 */
export function renderSpecSkill(config: OrkConfig): string | null {
  const t = specTaxonomy(config);
  if (!t) return null;
  // Only point at the skill downstream when this repo actually generates it —
  // a cross-reference to a skill that was gated out is a dead end, and the
  // session that follows it has no way to tell that from its own mistake.
  const tickets = ticketsTaxonomy(config) !== null;

  const resolved = statusFor(config, t.ticket, 'done');
  const draft = statusFor(config, t.spec, 'active');
  // A spec is a record, not a living document: the whole discipline below is
  // that it is never edited in place, and a revision is a new node. That is
  // the record intent exactly, so it takes the record name.
  const acked = recordStatus(config, t.spec);

  const revision = t.supersedes
    ? `\`\`\`sh
ork create ${t.spec} "<title> (rev 2)" --parent <map> --status ${draft} \\
  --edge ${t.supersedes}:<old spec> --body-file /tmp/spec-rev2.md
# review it and get it ACKed exactly like the first one, then:
ork status <new> ${acked}
ork archive <old spec>
\`\`\``
    : `Create a new \`${t.spec}\` carrying the revision, name in its opening lines which
spec it replaces and why, review and ACK it exactly like the first one, then
\`ork archive <old spec>\`.`;

  return `---
name: ork-spec
description: Synthesize a finished wayfinder map into one build-ready spec document on the ork graph, put it through a mandatory adversarial review, and freeze it at the owner's ACK. Use when a map's decisions are all resolved and it is time to write the spec, or when a spec needs reviewing or revising.
---

# ork-spec

A map's decisions are resolved and the way to the destination is clear. What is
left is to write it down as **one document somebody can build from**. This skill
synthesizes that map into a **spec** — a \`${t.spec}\` node, child of the map — and
does not let it reach \`${acked}\` until a fresh adversarial reader has attacked it
and the owner has ACKed what survived.

## Synthesis, not an interview

Every decision this spec contains was already made, and is already frozen on the
map. Do not re-open them. Do not ask the user to re-confirm them. Do not ask
anything you could answer by reading the graph and the code — the one question
this skill asks the user is the ACK at the end.

If a decision turns out never to have been made, that is a **gap in the map**,
not a thing to settle here in prose nobody ruled on. Name it, and go resolve it
as a ticket with \`ork-wayfinder\` first.

## What the spec is made of

| spec | ork |
| --- | --- |
| the spec | a \`${t.spec}\` node, child of the map |
| the draft | status \`${draft}\` |
| the ACKed spec | status \`${acked}\` — a finished record, never edited again |
| what it synthesizes | the map's resolved \`${t.ticket}\` children |
| what it rules out | the map body's out-of-scope, plus the tickets ruled out |
| a revision | a new \`${t.spec}\`${t.supersedes ? `, a \`${t.supersedes}\` edge, and the old one archived` : ' that names what it replaces, and the old one archived'} |
| what it feeds | ${tickets ? 'the build tickets `ork-tickets` cuts from it' : 'the build'}, once it is \`${acked}\` |

## Refer by name

Every node has a title and a short id. In everything a human reads — the spec's
own prose, narration, commit messages — name the node and give its short id:
"Choose the store (\`01kz9v2q3r\`)". Never a bare ULID.

**This is how the spec links its decisions, and the only way it links them.** Do
not wire an edge from the spec to every decision it draws on. Forty edges out of
one node is unreadable on the canvas and tells a reader nothing the sentence
next to the id already told them.

## Read the whole map first

The spec is only as good as what you loaded. Read every resolved ticket body
whole — the frozen body *is* the decision, and its rejected alternatives are
often the thing that stops an implementer relitigating it.

\`\`\`sh
ork show <map> --body              # Destination, Notes, Out of scope
ork ls <map> --status ${resolved}        # the index of decisions, in order
ork show <ref> --body              # every one of them
ork ls <map> --archived            # what was ruled out of scope, and why
ork search "domain glossary" --type ${t.glossary}
\`\`\`

Then check the map is actually finished:

\`\`\`sh
ork frontier <map>                 # must be empty
ork ls <map> --category todo
ork ls <map> --category active
\`\`\`

**Do not synthesize around an open decision.** Anything still in the \`todo\` or
\`active\` category is a hole the spec would have to paper over with a guess.
Report which tickets are open, by title and short id, and stop.

Use the glossary's vocabulary throughout the spec. A spec that renames the
domain's own terms makes every reader translate.

## The shape

\`\`\`markdown
## Problem Statement

The problem being solved, from the user's perspective.

## Solution

The solution, from the user's perspective.

## User Stories

A long, numbered list, each one "As an <actor>, I want <feature>, so that
<benefit>". Cover every aspect of the feature — this list is where a reader
checks whether the spec forgot their case.

## Implementation Decisions

What was decided and what it commits to: the modules built or modified and
their interfaces, architectural rulings, schema changes, API contracts,
specific interactions. Name each decision by title and short id, so a reader
who wants the alternatives can go read the frozen ticket.

## Testing Decisions

The seams the feature will be tested at, what makes a good test here (external
behavior, never implementation details), which modules get tested, and the
prior art in this codebase to follow.

## Out of Scope

What this spec deliberately does not cover, and why.

## Further Notes

Anything else a builder needs and nothing above it holds.
\`\`\`

**No file paths, no code snippets.** They go stale faster than the spec does.
The exception is a snippet that encodes a decision more precisely than prose can
— a state machine, a schema, a type shape — inlined in the decision it belongs
to, trimmed to the decision-rich part. Not a working demo.

**Write it self-contained.** The reader is an agent holding this document and
nothing else: no conversation, no map. Every term it leans on is defined in it
or in the glossary, and every claim it makes stands without a link.

## Testing seams

Identify the seams **as you synthesize**, and record them in Testing Decisions.
Prefer seams that already exist; use the highest one that works. The fewer seams
across the codebase the better — one is the ideal.

Do not stop to confirm the seams with the user. That check belongs to the
reviewer and the ACK, both of which are coming, and a confirmation round here
would turn synthesis back into an interview.

## Draft it

\`\`\`sh
ork create ${t.spec} "<what it specifies> — spec" --parent <map> --status ${draft} \\
  --body-file /tmp/spec.md
\`\`\`

\`${draft}\` means drafted, not agreed. The spec is not something to build from
until it is \`${acked}\`, and it does not get there without the two gates below.

## The adversarial review (mandatory)

Hand the draft to a **fresh subagent that has none of your context** and brief it
to attack the document, not to admire it:

- **Gaps** — every place an implementer would have to stop and ask, or guess.
  Two competent implementers building from this must not ship different things.
- **Contradictions** — two sections that cannot both be true.
- **Untestable claims** — anything asserted that no test could catch failing.
  **An untestable claim is a blocker**, not a nitpick: it is a promise with no
  mechanism behind it.

More than one reader is better, each with its own lens: an
implementation-readiness walk that builds the thing mentally and records every
stop-or-guess, an ambiguity and contradiction hunt, and a cross-check of every
external claim the spec makes against the real source. Ask each for a verdict,
ranked findings, and — just as usefully — what checked out, so the next round
does not re-litigate it.

**You cannot review your own draft.** An agent that wrote the spec has already
silently resolved every ambiguity in it; that resolution lives in its head and
not in the document, which is the exact defect the review is looking for. Fresh
context is the whole mechanism.

Park the review as its own \`${t.spec}\` node under the map, so the next reader can
see what was attacked and what held:

\`\`\`sh
ork create ${t.spec} "Adversarial reader review — <spec title>" --parent <map> --status ${acked} --body-stdin${
    t.relates
      ? `
ork edge add <spec> ${t.relates} <review>`
      : ''
  }
\`\`\`

**Every blocker is resolved before the ACK** — fixed in the spec, or explicitly
ruled out of scope with the reason written into Out of Scope. None is left
"noted". A blocker acknowledged and not answered is the same document with a
disclaimer.

## The ACK

The owner ACKs the spec, and only the owner. The reviewer runs AFK and its
verdict is not an ACK; neither is silence, nor "sounds good" to some other
question.

Write the summary **as prose in the conversation** — what the spec says, what
the review found, how each blocker was resolved, what it rules out of scope —
then ask for confirmation in plain text: "confirm, or tell me what to change."
Do not wrap it in a structured question tool: it is text to read, not a choice
among options.

**Take no action before that ACK.** Do not set the spec \`${acked}\`, and do not start
breaking it into work — tickets exist to decompose an *agreed* spec, and a build
queue cut from an unagreed one is a queue of agreed-looking mistakes.

Once ACKed:

\`\`\`sh
ork body <spec>                # read it back whole
ork status <spec> ${acked}         # this is the handoff, not a bookkeeping step
\`\`\`

## Revisions are new documents

Changed your mind after the spec is \`${acked}\`? **Never edit it in place.** A
\`${t.spec}\` is not frozen by the store the way a \`${t.ticket}\` is — \`ork body\` will
happily rewrite an ACKed spec, and nothing will stop you. The rule is discipline,
and it is load-bearing: agents may already be building from that text, and a
silent edit changes the contract under them mid-flight. "What did the builders
read?" must always have an answer.

${revision}

The old spec stays readable (\`ork show <ref> --body\`, archived nodes need
\`--all\` in listings) as the record of what was believed, and when.

## When the map has a ticket for this

Often the map's last ticket is "assemble the spec". Claim it before you start,
so a concurrent session does not do it too:

\`\`\`sh
ork claim <ticket> --owner <your name>   # keep the token it prints
ork status <ticket> ${statusFor(config, t.ticket, 'active')}
\`\`\`

An already-claimed ticket answers \`ORK_CLAIM_CONFLICT\` naming its owner, so a
concurrent session cannot take it from you and you cannot take it from one.
Release it with \`ork release <ticket> --token <token>\` if you stop short.

Its resolution — written into the body **before** \`ork status <ticket> ${resolved}\`,
which freezes it irreversibly — is a short pointer: the spec exists, here is its
title and short id, here is what the review found. Not a second copy of the
spec. Two copies of a document is one copy too many, and the one you forget to
update is the one the next session reads.

${
    tickets
      ? `## Then hand it off

An ACKed spec is the input to \`ork-tickets\`, which breaks it into the build
tickets agents work from. Do not start decomposing here — that skill has its own
approval gate, and it is a different session's job.

`
      : ''
  }## Closing the session

\`ork prompt close.md\` prints the close-out shape. Fill it as a markdown document
— what moved with pointers, decisions with their why, open questions sharp
enough to act on cold — and pipe it to \`ork session close --node <spec> --stdin\`.

## The ork facts this workflow assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes \`--json\`; failures exit 1.
- \`ork body <ref> --stdin --expect-body-version <version>\` **replaces** the
  body, and only the body you read: \`ork body <ref> --json\` answers with
  \`body\` and \`bodyVersion\` together, and the write names that version.
  Without it: \`ORK_PRECONDITION_REQUIRED\`. Against a version somebody has
  moved past: \`ORK_BODY_CONFLICT\`, carrying their text, nothing written.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners. The record is the
  product here more than anywhere else: the spec *is* the deliverable.
- \`ork meta <ref> <key>=\` with an empty value deletes the key — every key but
  the two a claim is made of. \`claimed\` and \`claimToken\` are protected, and
  \`ork meta\` refuses them outright rather than appearing to work.
- \`ork claim <ref> --owner <label>\` takes a claim and prints its token,
  \`ork claim <ref> --json\` reads the claim that is there, \`ork release <ref>
  --token <token>\` gives it back, \`ork release <ref> --force\` breaks it.
- There is no delete. \`ork archive <ref>\` is the only removal, and
  \`ork restore <ref>\` reverses it.
`;
}

/**
 * The spec's names plus what gets built from it. A build ticket is not the
 * planning ticket type: it is whatever this repo gives a worktree and repo
 * bindings to — the type an agent actually opens a branch and a PR against.
 */
export interface TicketsTaxonomy extends SpecTaxonomy {
  /** Type a build ticket is. */
  build: string;
  /** Bindings that type accepts, so the skill teaches only real ones. */
  bindings: string[];
  /** How a build ticket points at the spec it came from, if the repo has it. */
  implements: string | null;
}

/**
 * The build ticket type, chosen by the behavior that makes something buildable
 * — it gets a git worktree, or carries repo bindings, or both — never by the
 * name `feature`. A repo that calls its buildable unit something else gets a
 * skill naming its own type; a repo with no such type gets no `ork-tickets`
 * skill at all, because there is nothing for a build ticket to be.
 *
 * Ranked when several qualify: worktree and bindings together outrank either
 * alone, and context weight breaks the tie. The concept mapping fixes it as
 * `feature`, so that name wins when it is present.
 */
function buildType(config: OrkConfig, ticket: string): string | null {
  const candidates = Object.entries(config.types).filter(
    ([name, rule]) =>
      name !== ticket &&
      authorable(rule) &&
      !rule.freezeAtTerminal &&
      rule.session?.permissionMode !== 'readOnly' &&
      (rule.worktree === true || !!rule.bindings?.length),
  );
  if (candidates.length === 0) return null;
  const byName = candidates.find(([name]) => name === 'feature');
  if (byName) return byName[0];
  const score = ([, rule]: [string, TypeRule]): number =>
    (rule.worktree === true ? 2 : 0) + (rule.bindings?.length ? 1 : 0);
  return candidates.reduce((best, entry) => {
    if (score(entry) !== score(best)) return score(entry) > score(best) ? entry : best;
    return (entry[1].contextWeight ?? 1) > (best[1].contextWeight ?? 1) ? entry : best;
  })[0];
}

export function ticketsTaxonomy(config: OrkConfig): TicketsTaxonomy | null {
  const t = specTaxonomy(config);
  if (!t) return null;
  const build = buildType(config, t.ticket);
  if (!build) return null;
  return {
    ...t,
    build,
    bindings: config.types[build]?.bindings ?? [],
    implements: config.edgeTypes.includes('implements') ? 'implements' : null,
  };
}

/**
 * Decomposition of an ACKed spec into the queue agents build from. Its own
 * skill rather than the back half of `ork-spec`, because the two run in
 * different sessions and gate differently: synthesis needs a finished map,
 * decomposition needs a type that can hold a branch and a PR.
 */
export function renderTicketsSkill(config: OrkConfig): string | null {
  const t = ticketsTaxonomy(config);
  if (!t) return null;

  const todo = statusFor(config, t.build, 'todo');
  const working = statusFor(config, t.build, 'active');
  const built = statusFor(config, t.build, 'done');
  const draft = statusFor(config, t.spec, 'active');
  const acked = recordStatus(config, t.spec);
  const resolved = statusFor(config, t.ticket, 'done');

  const implementsFlag = t.implements ? ` --edge ${t.implements}:<spec>` : '';
  const provenance = t.implements
    ? `Every ticket carries an \`${t.implements}\` edge to the spec. That edge is the answer to
"which document was this built from", and \`ork backlinks <spec>\` is how a later
session finds the whole build from the spec alone.`
    : `This repo has no edge for "realizes that document", so the build group's title
is the only link back to the spec. Name it after the effort the spec specifies,
and name the spec by title and short id in the group's body.`;

  const finish = t.bindings.length
    ? `\`\`\`sh
ork body <ticket> --json               # read it whole, and the version it is at
ork body <ticket> --stdin --expect-body-version <version>   # criteria checked off
ork bind <ticket>${t.bindings.includes('pr') ? ' --pr 142' : ''}${t.bindings.includes('branch') ? ' --branch feat/x' : ''}
ork status <ticket> ${built}
\`\`\``
    : `\`\`\`sh
ork body <ticket> --json               # read it whole, and the version it is at
ork body <ticket> --stdin --expect-body-version <version>   # criteria checked off
ork status <ticket> ${built}
\`\`\``;

  return `---
name: ork-tickets
description: Break an ACKed spec into tracer-bullet build tickets on the ork graph — vertical slices in their own build group, sequenced by blocking edges, published only once the owner approves the breakdown. Use when a spec is done and it is time to produce the queue agents build from.
---

# ork-tickets

A spec has been reviewed and ACKed. This skill turns it into the **work queue**:
**build tickets** — \`${t.build}\` nodes, each a tracer bullet through every layer —
in a new **build group**, sequenced by \`${t.blocks}\` edges, and published only after
the owner has approved the breakdown.

## The spec must be ACKed first

Before anything else:

\`\`\`sh
ork show <spec> --body
\`\`\`

- **\`${acked}\`** — ACKed. Go.
- **\`${draft}\`**, or anything else — still a draft: it has not survived the
  adversarial review or the owner's ACK. **Stop and say so**; \`ork-spec\` is
  what finishes it. Tickets cut from an unagreed spec are a queue of
  agreed-looking mistakes, and by the time anyone notices, agents have claimed
  them.

## What a build ticket is

| tickets | ork |
| --- | --- |
| the build group | a \`${t.map}\` node, sibling of the map |
| a build ticket | a \`${t.build}\` node, child of the build group |
| its flavor | \`ticket=build\` meta |
| what it builds from | ${t.implements ? `an \`${t.implements}\` edge to the spec` : 'the build group it lives in'} |
| blocking | a \`${t.blocks}\` edge — \`A ${t.blocks} B\` means A must close before B is takeable |
| ready for an agent | \`ork frontier <build group>\` |
| a claim | \`ork claim\` and \`ork release\` — the \`claimed\` key with its token |

A build ticket is a **\`${t.build}\`, not a \`${t.ticket}\`**. The planning tickets under a
map each ask a question and freeze the answer; these do work. Nothing here
freezes, and nothing here gets answered — it gets built, and the acceptance
criteria are what say it is finished.

## Refer by name

Name every node and give its short id in anything a human reads — "Stream the
executor's output (\`01kz9v2q3r\`)". Never a bare ULID: a wall of ids is
illegible, and \`ork\` takes the short id anywhere a ref is wanted.

## Read the spec whole first

\`\`\`sh
ork show <spec> --body                  # the whole thing, not the excerpt
ork ls <map> --status ${resolved}             # the decisions behind it, for the why
ork search "domain glossary" --type ${t.glossary}
\`\`\`

Then explore the codebase, if you have not already. Ticket titles and bodies use
the glossary's vocabulary, and respect the decisions the spec names.

Look for **prefactoring** while you are in there: "make the change easy, then
make the easy change." A prefactoring ticket comes first and blocks the tickets
it makes easy.

## Tracer bullets

- Each slice cuts a **narrow but complete** path through every layer — schema,
  API, UI, tests. Vertical, never a horizontal slice of one layer.
- A finished slice is **demoable or verifiable on its own**.
- Each slice fits **one fresh context window**. The session that builds it starts
  cold, holding the ticket body and the spec and nothing else.
- Prefactoring first.

The horizontal ticket is the failure mode: "add all the database tables" is
never demoable, its acceptance criteria all reduce to "the code exists", and
nothing is proved until the last ticket in the row lands.

## Wide refactors: expand, migrate, contract

A **wide refactor** is one mechanical change — rename a column, retype a shared
symbol — whose blast radius fans across the whole codebase, so a single edit
breaks thousands of call sites at once and no vertical slice can land green.
Do not force it into a tracer bullet. Sequence it instead:

1. **Expand** — add the new form beside the old, so nothing breaks. One ticket.
2. **Migrate** — move the call sites over in batches sized by blast radius (per
   package, per directory), **each batch its own ticket**, each blocked by the
   expand. CI stays green batch to batch because the old form still exists.
3. **Contract** — delete the old form once no caller remains, in a ticket
   blocked by every migrate batch.

When even the batches cannot stay green alone, keep the sequence but let them
share an integration branch and all block a final integrate-and-verify ticket.
Green is promised there and only there — say so in the tickets, so a session
does not spend its budget chasing a red suite that was expected.

## Quiz the owner (mandatory)

**Create nothing until the owner approves the breakdown.** Present it as a
numbered prose list, blockers first, each entry giving:

- **Title** — short and descriptive.
- **Blocked by** — the numbers of the tickets that gate it, or "nothing".
- **What it delivers** — the end-to-end behavior this ticket makes work.

Then ask, in plain text:

- Does the granularity feel right — too coarse, too fine?
- Are the blocking edges right: does each ticket depend only on what genuinely
  gates it?
- Should any tickets be merged, or split further?

Iterate until they approve. This is a list to read, not a choice among options,
so do not wrap it in a structured question tool. **Publish on explicit approval
only** — silence is not approval, and neither is a reply about something else.

Publishing early is not a small thing to undo: the moment these nodes exist,
they are claimable, and pulling back a breakdown nobody agreed to means ruling
tickets \`${statusFor(config, t.build, 'dropped')}\` and archiving them while an agent may already be building
one.

## Publish

The tickets go in a **new build group, sibling of the map** — never under the
map. The map is a closed planning artifact: build tickets under it muddy what
its \`${statusFor(config, t.map, 'done')}\` means, and every listing from then on interleaves planning
with build.

\`\`\`sh
ork show <map> --json                       # read its parent
ork create ${t.map} "<effort> — build" --parent <the map's parent>${
    t.relates
      ? `
ork edge add <spec> ${t.relates} <build group>`
      : ''
  }
\`\`\`

If the map is a root, drop \`--parent\` — the build group is a root too.

Then the tickets, **in dependency order, blockers first**, so every ticket
exists before anything needs to reference it:

\`\`\`sh
ork create ${t.build} "<title>" --parent <build group> \\
  --meta ticket=build${implementsFlag} --body-file /tmp/ticket.md
\`\`\`

Set \`ticket=build\` on every one. It is what makes a build ticket legible as one
— on the canvas, and in any listing that mixes it with planning work.

${provenance}

### The ticket body

\`\`\`markdown
## What to build

The end-to-end behavior this ticket makes work, from the user's perspective —
not a layer-by-layer implementation list.

## Acceptance criteria

- [ ] Something observable, that a session can check off
- [ ] ...
\`\`\`

**No "Blocked by" section.** The \`${t.blocks}\` edges are the record, and
\`ork frontier <build group> --blocked\` reads them; a second copy in prose is the
one that goes stale. Leave out file paths and code snippets for the same reason
— they go stale faster than the ticket does. The exception is the spec's: a
snippet that encodes a decision more precisely than prose can, trimmed to the
decision-rich part.

## Wire the blocking in a second pass

Nodes need ids before they can reference each other, so blocking is wired after
every ticket exists:

\`\`\`sh
ork edge add <blocker> ${t.blocks} <blocked>
\`\`\`

\`\`\`sh
ork frontier <build group>              # takeable now
ork frontier <build group> --blocked    # what is waiting, and on what
\`\`\`

## Ready for an agent is the frontier

There is **no \`ready-for-agent\` label** here, and no status convention beyond
the names a \`${t.build}\` declares. A ticket is ready when it is \`${todo}\`, unblocked,
unclaimed and unarchived — which is exactly what \`ork frontier <build group>\`
computes, every time it is asked. Do not add a meta key that duplicates it: a
stored copy of a derived state is wrong the moment a blocker closes, and it is
wrong silently.

## Working a ticket

A session that arrives holding nothing but a ticket ref works it with the
\`ork-implement\` skill, which spells this section out at length — the takeability
check, the self-brief from the graph, the close-out.

Claim it before any work, so concurrent sessions skip it:

\`\`\`sh
ork claim <ticket> --owner <your name>   # keep the token it prints
ork status <ticket> ${working}
\`\`\`

**The claim wins or it conflicts.** A ticket somebody already holds answers
\`ORK_CLAIM_CONFLICT\` naming its owner — a second acquisition is never how you
find out whether the first one landed; \`ork claim <ticket> --json\` is. The
status beside the claim is what tells a human reading the listing that somebody
is on it.

**One slice per session.** A session that builds three has planned the second
and third against a spec it stopped re-reading after the first, and a tracer
bullet nobody demoed is just a horizontal slice with better paperwork. Release
what you do not finish — \`ork release <ticket> --token <token>\` — and put the
status back to \`${todo}\`.

Finish by checking off every acceptance criterion in the body:

${finish}

Then the close-out: \`ork prompt close.md\` prints the shape. Fill it as a
markdown document — what moved with pointers, decisions with their why, open
questions sharp enough to act on cold — and pipe it to
\`ork session close --node <ticket> --stdin\`. It is written for the next session,
not as a recap of yours.

## The ork facts this workflow assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes \`--json\`; failures exit 1.
- \`ork meta <ref> <key>=\` with an empty value deletes the key — every key but
  the two a claim is made of. \`claimed\` and \`claimToken\` are protected, and
  \`ork meta\` refuses them outright rather than appearing to work.
- \`ork claim <ref> --owner <label>\` takes a claim and prints its token,
  \`ork claim <ref> --json\` reads the claim that is there, \`ork release <ref>
  --token <token>\` gives it back, \`ork release <ref> --force\` breaks it.
- \`ork body <ref> --stdin --expect-body-version <version>\` **replaces** the
  body, and only the body you read: \`ork body <ref> --json\` answers with
  \`body\` and \`bodyVersion\` together, and the write names that version.
  Without it: \`ORK_PRECONDITION_REQUIRED\`. Against a version somebody has
  moved past: \`ORK_BODY_CONFLICT\`, carrying their text, nothing written.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners.
- Derived states are never stored: \`blocked\` comes from incoming \`${t.blocks}\`
  edges and the frontier is computed from status, blockers, claims and the
  archived flag.
- There is no delete. \`ork archive <ref>\` is the only removal, and
  \`ork restore <ref>\` reverses it.
`;
}

/**
 * The worker's end of the same pipeline: one build ticket, worked by a session
 * that starts cold holding nothing but its ref. Its own skill rather than the
 * back half of `ork-tickets`, because the two are opposite jobs in opposite
 * sessions — one cuts a whole queue and stops, the other takes a single item
 * off it and builds — and a worker made to load the decomposition doctrine to
 * find its own loop has spent its context learning a job it must not do.
 *
 * Gated exactly where `ork-tickets` is: with no type that can hold a branch and
 * a PR there is no build ticket to work, so there is nothing for a worker skill
 * to name.
 */
export function renderImplementSkill(config: OrkConfig): string | null {
  const t = ticketsTaxonomy(config);
  if (!t) return null;

  const todo = statusFor(config, t.build, 'todo');
  const working = statusFor(config, t.build, 'active');
  const built = statusFor(config, t.build, 'done');
  // By the time a ticket points at a spec, that spec is a finished record —
  // the word this repo's document type uses for that state is the one a worker
  // has to be told not to write over.
  const acked = recordStatus(config, t.spec);

  // How this repo says "which document was this built from" decides how a
  // worker finds the spec at all: the edge when there is one, the build group's
  // own body when there is not. Teaching the edge in a repo without it sends
  // the session looking for a field that will never be in the JSON.
  const specStep = t.implements
    ? `2. **The spec.** The ticket's \`${t.implements}\` edge names it:
   \`\`\`sh
   ork show <ticket> --json           # its edges — the ${t.implements} target is the spec
   ork show <spec> --body             # the whole document, not the excerpt
   \`\`\`
   Read it **whole**. It is the agreed design this ticket cuts one slice
   through, and its Implementation and Testing Decisions are rulings, not
   suggestions. Do not edit it: it is a finished record (\`${acked}\`), and other
   agents are building from that exact text right now.`
    : `2. **The spec.** This repo has no edge for "realizes that
   document", so the build group is the link — \`ork show <ticket> --json\` names
   the parent, and the group's body names the spec by title and short id:
   \`\`\`sh
   ork show <build group> --body
   ork show <spec> --body             # the whole document, not the excerpt
   \`\`\`
   Read it **whole**. It is the agreed design this ticket cuts one slice
   through, and its Implementation and Testing Decisions are rulings, not
   suggestions. Do not edit it: it is a finished record (\`${acked}\`), and other
   agents are building from that exact text right now.`;

  // Same shape `ork-tickets` uses to end a ticket, for the same reason: a
  // binding this type cannot hold is an exit-1 in the middle of the close.
  const finish = t.bindings.length
    ? `\`\`\`sh
ork bind <ticket>${t.bindings.includes('pr') ? ' --pr 142' : ''}${t.bindings.includes('branch') ? ' --branch feat/x' : ''}
ork status <ticket> ${built}
\`\`\``
    : `\`\`\`sh
ork status <ticket> ${built}
\`\`\``;

  return `---
name: ork-implement
description: Work one ork build ticket end to end from its ref alone — check it is takeable, claim it, brief yourself from the graph, build the slice, and leave the record behind. Use when a session is handed a build ticket to implement, or told to take the next one off the frontier.
---

# ork-implement

You are a worker session and you were handed a **ref**. That ref names one build
ticket — a \`${t.build}\` node, one tracer bullet through every layer — and
everything you need to build it is on the graph behind it.

**Nobody assembled a package for you.** No prompt carries the spec, the
decisions under it, or what the last session learned; those are nodes, and
reading them is the first half of this job. A session that starts editing files
from the ticket title alone is guessing at a design somebody already settled.

## The ref is the ticket

\`\`\`sh
ork show <ref> --body
\`\`\`

One ref, one ticket, one session. Check what you were actually given:

- A **\`${t.build}\`** — a build ticket. This skill.
- A **\`${t.ticket}\`** — a planning question, not work: it settles into a ruling,
  not a diff, and \`ork-interview\` is how. Say so and stop.
- Anything else — a \`${t.map}\` is scope, not a slice. Report what it really is;
  if the intent was "take the next one", \`ork frontier <ref>\` names the tickets
  under it and you come back here holding one of those.

## Is it yours to take?

**Before you touch anything.** Four conditions, and all four hold or you do not
start. One command answers all of them:

\`\`\`sh
ork show <ticket> --json      # status, blocked, meta.claimed, archived
\`\`\`

- **\`${todo}\`** — the todo-category status. \`${working}\` means a session is on it
  right now; \`${built}\` means it is already built.
- **Unblocked** — \`blocked: false\`. A blocker is a ticket still in play with a
  \`${t.blocks}\` edge into this one.
- **Unclaimed** — no \`claimed\` key under \`meta\`.
- **Unarchived** — \`archived: false\`.

These are exactly the four \`ork frontier\` computes, so a ticket you just took
off \`ork frontier <build group>\` passes all four — and one handed to you by name
may not.

**If any of them fails, stop and report which, and what it means.** The refusal
is the deliverable in that case; a session that pushed on anyway has produced
work nobody can merge.

\`\`\`sh
ork frontier <parent> --blocked    # what is waiting, and on what — by name
\`\`\`

- **Claimed** — name who holds it. **Never take a claim that is not yours**, and
  never break one to make room. \`ork release --force\` exists and is not yours
  to reach for: the claim is the only protection another session has against
  you, and two sessions inside one slice is the exact failure it exists to
  prevent. If you believe a claim is stale, say so and let a human break it.
- **Blocked** — name the blockers by title and short id. The blocker is work
  that has to land first; building past it is building against a design that has
  not happened yet.
- **Already \`${working}\` or \`${built}\`** — say which, and stop.
- **Archived** — somebody put it away on purpose. Un-archiving is not your call.

## Claim it first

\`\`\`sh
ork claim <ticket> --owner <your name>   # prints the node ID, owner and token
ork status <ticket> ${working}
\`\`\`

**Acquisition is one operation with one winner.** Two sessions racing for one
ticket produce one claim and one \`ORK_CLAIM_CONFLICT\` naming the owner — under
your own label too, because a label is reusable and an equal label is not proof
that the claim is yours. Moving the status is the courtesy half: it tells a
human reading the listing that somebody is on it. Neither substitutes for the
other.

**Keep the token.** It is what releases the claim later, and it is printed once.

**If the acquisition's answer never arrives, read the claim — never claim
again:**

\`\`\`sh
ork claim <ticket> --json     # no --owner: who holds it, and with which token
\`\`\`

It answers with the owner and token if you won and with somebody else's name if
you lost. A second acquisition cannot tell you either thing: it conflicts
whoever holds the claim.

Claim **before** the reading, not after. Reading is the expensive part, and a
ticket claimed at the end of it is a ticket two sessions may both have read.

## Tether your session

Beside the claim, if you are running under atc — \`$ATC_SESSION_ID\` is in your
environment — declare which node your session is on:

\`\`\`sh
ork tether <ticket>
\`\`\`

The tether is machine-local daemon state, never part of the graph: it is what
lets the ork app raise this ticket's tab when the user attaches to your
session, and show your session's live state on the node. It is not the claim
and substitutes for nothing above.

Three failure rules, and only three:

- **\`ORK_TETHERED\`** — this session already holds a tether to a *different*
  node, in this repository or in another. **Stop and report.** You are inside a
  session that already owns other work — most likely a subagent that inherited
  its parent's \`$ATC_SESSION_ID\` — and re-pointing that tether would corrupt
  the fleet view. The error names the node currently held and the
  \`--retether\` escape; using that escape is a deliberate human or
  orchestrator call, not yours.
- **\`ORK_TETHER_HELD\`** — another atc session already holds this ticket's
  node. **Stop and report**, and do not reach for \`--retether\`: it does not
  take a node from its holder, and both bindings are left exactly as they were.
  A node somebody else is working is a question for a human, not a flag.
- **Any other failure** (\`ORK_SERVICE_STARTING\`, \`ORK_NO_ATC\`,
  \`ORK_NO_ATC_SESSION\`, \`ORK_ATC_TIMEOUT\`, \`ORK_BUILD_MISMATCH\`,
  anything else) — log it and proceed untethered. **No retry loop.** The work
  still lands on the graph; only tab-follow is lost. \`ORK_BUILD_MISMATCH\`
  means the running daemon is a different build from this \`ork\`: report it
  to the owner in your close-out and do not invent an explanation involving
  wrappers, guards or worktrees — the message already names both builds and
  the way out.

Tethering the ticket you already hold is a no-op success, so a restarted
session runs the same step again safely.

## Brief yourself from the graph

Read these in order — each one is the context the next is read against.

1. **The ticket body, whole.** What to build, and the acceptance criteria that
   define finished. That is the contract; everything below it is the why.
${specStep}
3. **What each blocker learned.** A blocker is a ticket with a \`${t.blocks}\` edge
   *into* this one, so the blockers are the sources of the incoming edges:
   \`\`\`sh
   ork backlinks <ticket>             # every node pointing at this one, and how
   ork ls <blocker> --hidden          # its session records — hidden by default
   ork show <session> --body          # what that lane actually learned
   \`\`\`
   A close-out is written for exactly this moment: decisions with their why,
   what moved with pointers, the questions the last session could not close.
   That the blocker finished is why you are takeable; what it *learned* lives
   only here.
4. **The domain glossary**, so your names are the same names:
   \`\`\`sh
   ork search "domain glossary" --type ${t.glossary}
   \`\`\`

Only then the code. Reading the repo before reading the ticket is how a session
ends up re-deciding something the spec already ruled on.

## Build one slice

**One ticket per session.** A session that builds three has planned the second
and third against a spec it stopped re-reading after the first. What a build
ticket is — a narrow, complete path through every layer, demoable on its own —
is \`ork-tickets\`, and the tracer-bullet discipline lives there; do not restate
it, build to it.

Work the ticket you were given and nothing else. Something the slice needs that
the ticket does not cover is a finding for the close-out, not a reason to widen
the slice quietly — the breakdown was approved at that granularity.

If you cannot finish, **release it** rather than sit on it:

\`\`\`sh
ork release <ticket> --token <token>   # the token acquisition printed
ork status <ticket> ${todo}
ork untether <ticket>                  # if you tethered — idempotent, safe blind
\`\`\`

A release that names the wrong token, or none, answers
\`ORK_CLAIM_TOKEN_MISMATCH\` and changes nothing — the claim you meant to give
back is still yours. Read the current one with \`ork claim <ticket> --json\` and
release again.

Then close out anyway. A released ticket with a close-out behind it is a head
start for the next session; a released ticket with nothing behind it is the same
ticket, minus your budget.

## Finish

Tick every acceptance criterion in the body. **Read it back before you write
it** — \`--stdin\` replaces the whole body, so a write composed from memory
silently deletes whatever you did not remember:

\`\`\`sh
ork body <ticket> --json               # read it whole, first — body and version
ork body <ticket> --stdin --expect-body-version <version>   # criteria ticked off
\`\`\`

The write names the version that read answered with. Without it the write is
refused (\`ORK_PRECONDITION_REQUIRED\`); if a reviewer edited the ticket while
you were building, \`ORK_BODY_CONFLICT\` hands you their text and writes
nothing — read again, tick your boxes on top of theirs, save against the
version you just read.

A criterion you cannot tick is not finished. Either it is done and the box is
checked, or it is not and this ticket is not \`${built}\` yet — an unticked box
under a closed ticket is a claim the next reader has no way to check.

${finish}

If you tethered, release the tether here, beside the claim you are done with:

\`\`\`sh
ork untether <ticket>
\`\`\`

It is idempotent and needs no atc connection, so run it even when the tether
may already be gone. A finished worker that stays alive without untethering
leaves an idle presence dot on the ticket for as long as the session lives.

Then the close-out, which is the other half of what you were sent to produce.
\`ork prompt close.md\` prints the shape; fill every section as a markdown
document — it renders in the app's panel, and the next session reads it cold:

\`\`\`sh
ork session close --node <ticket> --stdin <<'EOF'
## What changed
- ...
## Decisions made
- ...
## Open questions
- ...
## Links
- Commits: ...
EOF
\`\`\`

Write it for the session that comes after you, not as a recap of yours. You read
your blockers' close-outs to start this ticket; yours is what somebody reads to
start the next one.

## The ork facts this workflow assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes \`--json\`; failures exit 1.
- Refer to nodes by title and short id in anything a human reads — "Stream the
  executor's output (\`01kz9v2q3r\`)" — never a bare ULID.
- \`ork meta <ref> <key>=\` with an empty value deletes the key — every key but
  the two a claim is made of. \`claimed\` and \`claimToken\` are protected, and
  \`ork meta\` refuses them outright rather than appearing to work.
- \`ork claim <ref> --owner <label>\` takes a claim and prints its token,
  \`ork claim <ref> --json\` reads the claim that is there, \`ork release <ref>
  --token <token>\` gives it back, \`ork release <ref> --force\` breaks it.
- \`ork body <ref> --stdin --expect-body-version <version>\` **replaces** the
  body, and only the body you read: \`ork body <ref> --json\` answers with
  \`body\` and \`bodyVersion\` together, and the write names that version.
  Without it: \`ORK_PRECONDITION_REQUIRED\`. Against a version somebody has
  moved past: \`ORK_BODY_CONFLICT\`, carrying their text, nothing written.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners.
- Derived states are never stored: \`blocked\` comes from incoming \`${t.blocks}\`
  edges and the frontier is computed from status, blockers, claims and the
  archived flag.
- Session records are hidden from default listings, so \`ork ls <ref> --hidden\`
  is how you read what earlier sessions left behind.
- There is no delete. \`ork archive <ref>\` is the only removal, and
  \`ork restore <ref>\` reverses it.
`;
}

export interface WriteSkillResult {
  written: string[];
}

/**
 * A skill is one SKILL.md string for the generated skills, or a map of
 * relative path → content for a vendored one that carries reference files
 * beside its SKILL.md.
 */
export type SkillFiles = string | Record<string, string>;

/** One directory per agent, one subdirectory per skill, each holding a SKILL.md. */
export async function writeSkill(
  dirs: string[],
  skills: Record<string, SkillFiles>,
): Promise<WriteSkillResult> {
  const written: string[] = [];
  for (const dir of dirs) {
    for (const [name, content] of Object.entries(skills)) {
      const target = join(dir, name);
      const files: Record<string, string> =
        typeof content === 'string' ? { 'SKILL.md': content } : content;
      for (const [rel, text] of Object.entries(files)) {
        const file = join(target, rel);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
        written.push(file);
      }
    }
  }
  return { written };
}

// ── diagram-design (vendored) ─────────────────────────────────────────

/**
 * The one skill that is not rendered from the taxonomy: a trimmed vendored
 * copy of cathrynlavery/diagram-design (MIT), which teaches an agent to draw
 * self-contained HTML+SVG diagrams. It installs only when the taxonomy
 * declares a `diagram` type — that type is where the output goes, and a
 * drawing skill with nowhere to put a drawing would be noise.
 *
 * The vendor tree keeps the upstream SKILL.md byte-for-byte as
 * UPSTREAM-SKILL.md; the installed SKILL.md is our frontmatter and preamble
 * (what is absent from the trim, and where output goes) followed by the
 * upstream body verbatim. Deviations live in the preamble, never as edits to
 * upstream text — that is what keeps the vendor copy diffable against a new
 * upstream release.
 */
const VENDOR_DIAGRAM_DIR = fileURLToPath(new URL('../vendor/diagram-design/', import.meta.url));

/**
 * Which vendored skills a type name unlocks.
 *
 * The gate is a literal type name, which is exactly why this table exists:
 * `ork config add-type diagram` has to be able to say what the addition just
 * made installable without knowing anything about diagrams, and the loader
 * below has to gate on the same name. Kept as data so the two cannot drift —
 * `cli.test.ts` adds the type through the CLI and then asserts that
 * `write-skill` really does install what the hint promised.
 */
const VENDORED_TYPE_GATES: Readonly<Record<string, readonly string[]>> = {
  diagram: ['diagram-design'],
};

/**
 * The vendored skills a taxonomy that has just gained this type would now
 * install. Empty for every type that gates nothing.
 */
export function gatedSkillsFor(type: string): readonly string[] {
  return VENDORED_TYPE_GATES[type] ?? [];
}

function diagramPreamble(): string {
  return `---
name: diagram-design
description: Create editorial diagrams — architecture, flowchart, sequence, state, ER, timeline, swimlane, quadrant, radar, bar, line, Gantt, Sankey, org chart, and two dozen more — as self-contained HTML+SVG documents stored as diagram nodes on the ork graph. Use when a reader would learn more from a visual than from prose, or when asked to draw, chart, or diagram something.
license: MIT
---

# Diagram Design — ork edition

Vendored from [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design)
(MIT — the upstream license is the LICENSE file beside this one), trimmed for
use inside an ork repository. The upstream document follows the divider below;
everything in this preamble overrides it where they disagree.

## Where output goes

A finished diagram is the **body of a \`diagram\` node** on the ork graph, not a
file in the repo. Write the document to a temp file, then:

\`\`\`sh
ork create diagram "Title" --parent <ref> --body-file <path>   # new diagram
ork body <ref> --json                                          # read: body + version
ork body <ref> --file <path> --expect-body-version <version>   # revise one
\`\`\`

The app renders the body in a **sandboxed iframe with scripts blocked**, so the
document must be fully static:

- **No JavaScript, no animation.** Skip §0's profile machinery, the animation
  reference, and the motion template — they do not exist here. Static is the
  only mode.
- Inline SVG + CSS only, one self-contained document, no external assets —
  except Google Fonts links, which are allowed but must carry real fallback
  font stacks (the document may render offline).

## What the trim removed

This copy ships SKILL.md, the per-type references, the core references
(output-spec, style-guide, semantic-patterns, the annotation/sketchy/terminal
primitives) and the minimal light/dark/terminal templates. Absent: the Python
extractors and validators (\`scripts/\`), the draw.io/Mermaid importers, export,
onboarding, client profiles, the icon set, the animation reference, the
full-editorial template, and every example file. When the upstream text says to
run a script or load one of those references, **skip that step** — do the
checklist items that scripts backed by eye instead. For brand tokens, edit
\`references/style-guide.md\` directly or proceed with the defaults; there is no
onboarding flow.

---

`;
}

async function vendorFiles(dir: string, prefix: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(join(VENDOR_DIAGRAM_DIR, dir))) {
    files[`${prefix}${entry}`] = await readFile(join(VENDOR_DIAGRAM_DIR, dir, entry), 'utf8');
  }
  return files;
}

/**
 * null when the taxonomy has no \`diagram\` type to hold the output — and also,
 * with a loud stderr note, when the vendor tree is missing. An install whose
 * packaging dropped the vendor files (a bundle step that forgot to copy them)
 * should still write every generated skill; dying here would take them all
 * down for the one skill that cannot be produced.
 */
export async function loadDiagramSkill(config: OrkConfig): Promise<Record<string, string> | null> {
  // The literal name `VENDORED_TYPE_GATES` promises `add-type` — same gate,
  // stated twice, checked once by the test named above.
  if (!config.types['diagram']) return null;
  let upstream: string;
  try {
    upstream = await readFile(join(VENDOR_DIAGRAM_DIR, 'UPSTREAM-SKILL.md'), 'utf8');
  } catch {
    process.stderr.write(
      `warning: diagram-design skill skipped — vendor files missing at ${VENDOR_DIAGRAM_DIR} (packaging bug: the bundle step must ship packages/cli/vendor/ beside the CLI)\n`,
    );
    return null;
  }
  // Strip the upstream frontmatter block; ours replaces it.
  const body = upstream.replace(/^---\n[\s\S]*?\n---\n/, '');
  return {
    'SKILL.md': diagramPreamble() + body,
    LICENSE: await readFile(join(VENDOR_DIAGRAM_DIR, 'LICENSE'), 'utf8'),
    ...(await vendorFiles('references', 'references/')),
    ...(await vendorFiles('assets', 'assets/')),
  };
}

/**
 * Repo-local only. Skills are rendered from this repo's live taxonomy, so a
 * global install would leak one repo's taxonomy into every other project's
 * sessions — last repo to run `write-skill` wins, silently. Ork never writes
 * outside the repo it runs in; `--dir` is the explicit escape hatch.
 */
export function defaultSkillDirs(repoRoot: string): string[] {
  return [join(repoRoot, '.claude', 'skills')];
}
