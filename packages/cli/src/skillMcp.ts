import { statusNames, statusesOf, type OrkConfig } from '@ork/core';
import { ABSENT_OBJECT_VERSION } from '@ork/core/remote';
import {
  STATUS_ROLE,
  interviewTaxonomy,
  livingStatus,
  recordStatus,
  specTaxonomy,
  statusFor,
  statusVocabularies,
  ticketsTaxonomy,
  typeNotes,
  wayfinderTaxonomy,
  type WayfinderTaxonomy,
} from './skill.js';

/**
 * `ork write-skill --flavor mcp`: the six workflow skills for an agent that
 * reaches Ork through the service's MCP tools rather than the CLI — a hosted
 * assistant with no checkout and no `ork` binary (Sentinel is the first).
 *
 * Same workflows, same gates, same derivation as the CLI flavour: every role
 * a skill names (the map, the decision ticket, the build ticket, the glossary)
 * and every status word comes from the taxonomy functions in `skill.ts`, so a
 * taxonomy that gets no CLI wayfinder gets no MCP wayfinder either. What
 * differs is everything a CLI line carried implicitly and a tool call has to
 * say out loud:
 *
 * - **Preconditions and receipts.** The CLI reads versions, mints operation
 *   IDs and recovers lost replies on the caller's behalf. Over MCP the agent
 *   does all of it, so every skill carries the same section saying how.
 * - **Taxonomy-agnostic.** A CLI skill is installed in one repository and
 *   describes that repository's graph. An MCP agent holds one grant across
 *   every registered graph, so each skill tells it to call `ork_info` on the
 *   graph in front of it and to pick types by the behaviour each role is
 *   chosen for. The rendered graph's names are shown as what they are: one
 *   graph's answer.
 * - **Absolute time.** The service takes ISO-8601 UTC instants and no
 *   relative windows; the agent converts before it calls.
 *
 * Things with no operation behind them — zoom, tethers, skill writing,
 * taxonomy changes — are left out rather than paraphrased. Taxonomy writes in
 * particular are an owner's act on a shared repository, so these skills never
 * name the tools for them.
 */

/** The skills this flavour renders, in the order `write-skill` lists them. */
export const MCP_SKILL_NAMES = [
  'ork',
  'ork-wayfinder',
  'ork-interview',
  'ork-spec',
  'ork-tickets',
  'ork-implement',
] as const;

const list = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(' | ');

/** How a reader of `ork_info` finds each role a skill relies on. Behaviour, never a name. */
const ROLE_RULES = {
  ticket: 'the type with `freezeAtTerminal: true`',
  map: 'an authorable type with no `session`, `bindings` or `worktree` that does not freeze — `group` when the graph has one',
  research: 'the type whose `session.permissionMode` is `"readOnly"`',
  document: 'from the same pool as the container, the document type — `doc` when the graph has one',
  build: 'an authorable type with `worktree: true` or `bindings`, that does not freeze — `feature` when the graph has one',
} as const;

type Role = keyof typeof ROLE_RULES;

/**
 * The roles table every workflow skill opens with: what to look for in
 * `ork_info`, and what the graph this was rendered from answered.
 */
function rolesTable(rows: Array<[label: string, role: Role, name: string | null]>, edges: string[]): string {
  const body = rows
    .filter(([, , name]) => name !== null)
    .map(([label, role, name]) => `| ${label} | ${ROLE_RULES[role]} | \`${name}\` |`);
  return `| role | how \`ork_info\` shows it | rendered from |
| --- | --- | --- |
${body.join('\n')}
| edges | listed in \`edgeTypes\` | ${edges.map((edge) => `\`${edge}\``).join(', ')} |

A status is named by its **category**. "The ticket's done status" is the entry
in that type's \`statuses\` whose \`category\` is \`"done"\`; a document type with
two done-category names uses the first for a living document and the last for a
finished record.`;
}

/** The section every skill opens with: find the graph, then read its taxonomy. */
function graphFirst(): string {
  return `## Before you act on a graph

Ork serves many graphs, one per repository, through one set of tools. Every
tool is named \`ork_*\` — your harness may prefix it, as \`mcp__ork__ork_resolve\`
— and every graph tool takes a \`graphId\`.

1. **Find the graph.** \`ork_list_graphs {}\` lists every graph the service
   registers, with its \`graphId\` and \`name\`. A graph registered today is in
   it; there is no other list to keep.
2. **Call \`ork_info { graphId }\` on that graph before you act on it.** Its
   \`config\` is the graph's taxonomy: \`types\`, each with its \`statuses\`
   (every status a \`name\` and a \`category\` — \`todo\`, \`active\`, \`done\` or
   \`dropped\`), and \`edgeTypes\`. Graphs differ. The type and status names in
   this skill are the ones the graph it was rendered from declares; where the
   graph in front of you differs, \`ork_info\` wins. Find the type that plays
   each role by the behaviour named for it, and use the names that graph
   declares.

Every answer is an **envelope**: \`ok\`, then \`result\` or \`error\`, and for a
graph tool the graph's \`generation\` and \`revision\`. A refusal is a tool error
carrying an \`ORK_*\` code and a message saying what to do next.`;
}

/**
 * The rules a CLI session never has to know because the CLI follows them for
 * it. Every flavour-`mcp` skill carries this section whole: each is loaded on
 * its own, and the one a session did not load is the one whose rule it breaks.
 */
function preconditionsAndReceipts(): string {
  return `## Preconditions and receipts

Every write is conditional on what you read, and every write carries an id you
mint. These rules are what keep two agents' writes from overwriting each other.

1. **Read the versions first.** \`ork_resolve { graphId, ref }\` is the read a
   node write starts from. It answers with the node — \`fm\` (its frontmatter:
   \`id\`, \`type\`, \`title\`, \`status\`, \`parent\`, \`edges\`, \`meta\`), \`body\`,
   \`bodyVersion\` and \`versions\` — and the envelope's \`generation\`.
2. **Pass \`expectGeneration\` on every write**: the \`generation\` from your
   most recent answer on that graph (writes carry one too). It names the
   graph's authority. \`ORK_STALE_GENERATION\` means it moved: read again, then
   decide. Never just retry.
3. **Name the version of the one thing you change.** Each write compares
   against the token for its own slot, so unrelated edits never conflict:
   - a body: \`expectBodyVersion\` is the \`bodyVersion\` you read;
   - title, status, parent, archived: \`expectVersion\` is \`versions.title\`,
     \`versions.statusType\`, \`versions.parent\` or \`versions.archived\`;
   - meta and bindings: \`expectVersions\` holds one entry per key the patch
     touches, from \`versions.meta\` or \`versions.bindings\`;
   - an edge: \`expectVersion\` is that \`(type, to)\` entry's \`version\` in
     \`versions.edges\`;
   - **a key or edge the node does not carry yet** has the absent version,
     \`${ABSENT_OBJECT_VERSION}\`: name it to say "I expect this not to exist".

   \`ORK_OBJECT_CONFLICT\` or \`ORK_BODY_CONFLICT\` means somebody changed it after
   your read. Nothing was written. Read again, redo your change on top of what
   is there, and write against the version you just read.
4. **Mint one \`operationId\` per write**: a fresh random UUID (16 to 128
   letters, digits, hyphens or underscores). One id names one intended write.
5. **Never reuse an id with other arguments.** The same id with the same
   arguments is the same write and answers with the same receipt; with
   different arguments it refuses (\`ORK_OPERATION_ID_REUSED\`). A new attempt
   after a conflict is a new write, with a new id.
6. **Recover a lost reply with \`ork_operation_status { graphId, operationId }\`**
   — the same id — never by sending again under a new one, which would write
   twice. It answers with the write's receipt. \`ORK_OPERATION_NOT_FOUND\` is not
   proof the write never ran: send the identical call again with the same id,
   which cannot apply twice.
7. **Read the receipt.** A write's answer carries \`receipt\`: \`state\`
   (\`committed\`, \`rejected\`, \`pending\` or \`unknown\`), \`changed\` and
   \`affectedIds\`. Only \`committed\` means it happened, and \`changed: false\` is
   a committed no-op. On \`pending\` or \`unknown\`, ask \`ork_operation_status\`.
8. **Times are absolute.** \`since\` and every other time the service takes is
   an ISO-8601 UTC instant, \`YYYY-MM-DDTHH:MM:SSZ\`. There is no relative
   shorthand: work "the last week" out from the current time yourself — at
   \`2026-10-18T09:30:00Z\` it is \`since: "2026-10-11T09:30:00Z"\`.`;
}

/** Refs, ids and how a human is told about a node. */
function refsAndNames(): string {
  return `## Refs, ids and names

- A **ref** is a full ULID, a unique ULID prefix or a slug fragment. Only
  \`ref\` and \`rootRef\` take one. **Every \`nodeId\`, \`parent\`, \`parentId\` and
  edge \`to\` is a full ULID**: resolve first and use the \`fm.id\` it returns.
- In everything a human reads, name a node by its title and short id — the
  first ten characters of its ULID, lower-case: "Choose the store
  (\`01kz9v2q3r\`)". Never a bare ULID. A wall of ids is illegible; titles read
  at a glance.`;
}

/** Status `name`s of a type, for "the statuses here are …" lines. */
const vocabulary = (config: OrkConfig, type: string): string => list(statusNames(type, config));

/** The claim recipe, shared by every skill that takes work. */
function claimRecipe(working: string): string {
  return `\`\`\`
ork_resolve { graphId, ref: <ticket> }       # its fm.id, versions and generation
ork_claim { graphId, expectGeneration, operationId, nodeId, owner: <your owner label> }
ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${working}", expectVersion: <versions.statusType> }
\`\`\``;
}

/** The close-out recipe every workflow ends with. */
function closeoutRecipe(node: string): string {
  return `\`\`\`
ork_read_prompt { graphId, name: "close.md" }   # the shape: fill every section
ork_closeout { graphId, expectGeneration, operationId, parentId: <${node} id>, markdown }
\`\`\``;
}

/** The facts every workflow skill closes on, in tool terms. */
function facts(extra: string[] = []): string {
  return `- A ref is a full ULID, a unique id prefix or a slug fragment, and only
  \`ref\` and \`rootRef\` take one; every other node argument is a full ULID.
- \`ork_resolve\`, \`ork_body\`, \`ork_list\`, \`ork_search\`, \`ork_frontier\` and
  \`ork_backlinks\` read; \`ork_create\`, \`ork_set_body\`, \`ork_set_status\`,
  \`ork_set_meta\`, \`ork_add_edge\`, \`ork_archive\` and \`ork_restore\` write, each
  under the preconditions above.
- \`ork_set_meta\` with a \`null\` value deletes that key — every key but the two
  a claim is made of. \`claimed\` and \`claimToken\` are protected: \`ork_set_meta\`
  refuses them outright rather than appearing to work.
- \`ork_claim\` takes a claim and answers with its token, \`ork_claim_info\` reads
  the claim that is there, \`ork_release\` gives it back by its token, and
  \`ork_force_release\` breaks it.
- \`ork_set_body\` **replaces** the body, and only the body you read: the write
  names the \`bodyVersion\` that read answered with.
- Bodies render as markdown in the Ork app's panel. Write documents —
  headings, lists, blank lines — never compressed one-liners.
${extra.map((line) => `${line}\n`).join('')}- There is no delete. \`ork_archive\` is the only removal and \`ork_restore\`
  reverses it.`;
}

// ── ork ───────────────────────────────────────────────────────────────

export function renderMcpSkill(config: OrkConfig): string {
  const types = Object.entries(config.types);
  const authorable = types.filter(([, rule]) => rule.humanAuthored !== false).map(([name]) => name);
  const records = types.filter(([, rule]) => rule.humanAuthored === false).map(([name]) => name);
  const frozen = types.filter(([, rule]) => rule.freezeAtTerminal).map(([name]) => name);
  const example = ticketsTaxonomy(config)?.build ?? authorable[0] ?? types[0]?.[0] ?? 'feature';
  const hidden = types.filter(([, rule]) => rule.hiddenByDefault).map(([name]) => name);

  const rules = [
    ...(config.edgeTypes.includes('blocks')
      ? ['- `blocked` is derived from incoming `blocks` edges — never set it.']
      : []),
    ...(frozen.length && config.edgeTypes.includes('supersedes')
      ? [
          `- Settled ${list(frozen)} nodes are frozen — at a \`done\` status and at a
  \`dropped\` one alike — and a write to one refuses with \`ORK_FROZEN\`. Record a
  change of mind as a new node with a \`supersedes\` edge to the old one.`,
        ]
      : []),
    `- There is no delete. \`ork_archive\` is the only removal, and \`ork_restore\`
  reverses it.`,
  ];

  return `---
name: ork
description: Read and update Ork context graphs — plans, specs, tickets, decisions and close-outs — through the Ork MCP tools. Use when you need a node's context, want to record findings or decisions, create or link nodes, claim or release a ticket, or close out a work session.
---

# ork — context graphs over MCP

Plans, specs, tickets, decisions and close-outs live as markdown nodes on Ork
graphs. You read and write them through the Ork service's MCP tools. This is
the base skill: finding a graph, reading it, writing to it safely, claiming
work and closing out.

${graphFirst()}

${preconditionsAndReceipts()}

${refsAndNames()}

## The taxonomy this was rendered from

One graph's answer, for orientation. \`ork_info\` on the graph you are on is the
authority.

Node types:

${types.map(([name, rule]) => `- \`${name}\`${typeNotes(config, name, rule)}`).join('\n')}

Edge types: ${list(config.edgeTypes)}

Statuses are declared per type, and every name maps to one of four fixed
categories — \`todo\` | \`active\` | \`done\` | \`dropped\`. People read the name;
every cross-type question asks by category (\`categories\`), never by name:

${statusVocabularies(config)}

\`archived\` is not a status. It is a separate flag — \`ork_archive\` sets it and
\`ork_restore\` clears it — that hides a node from listings without touching what
happened to it.

A graph's taxonomy is its owner's to change, not yours. If a graph lacks a type
you need, say so and ask; do not work around it with another type.

## Reading context

\`\`\`
ork_resolve { graphId, ref }                 # one node: fm, body, bodyVersion, versions
ork_body { graphId, nodeId }                 # its body and bodyVersion alone
ork_list { graphId, rootRef?, recursive?, types?, statuses?, categories?, archived?, hiddenTypes?, claimed?, since? }
ork_search { graphId, query, types?, statuses?, categories?, archived?, claimed?, since? }
ork_frontier { graphId, rootRef, recursive?, blocked? }
ork_backlinks { graphId, nodeId }            # every node whose edges point AT this one
ork_read_prompt { graphId, name }            # a body or close-out template, e.g. "close.md"
ork_node_history { graphId, nodeId, limit?, cursor? }
ork_activity_log { graphId, limit?, cursor? }
ork_export { graphId }                       # the whole graph as one document
\`\`\`

- \`ork_list\` with no \`rootRef\` lists the graph's roots; with one, that node's
  children; \`recursive: true\` walks the whole subtree.
- Archived nodes are left out of listings unless \`archived\` is \`"include"\`
  (or \`"only"\`).${
    hidden.length
      ? ` Types hidden by default (${list(hidden)}) are left out of \`ork_list\`
  unless \`hiddenTypes\` is \`"include"\` or \`types\` names them — that is how
  you read the session records under a node.`
      : ''
  }
- \`ork_frontier\` answers the children takeable now: in the \`todo\` category,
  unblocked, unclaimed and unarchived. \`blocked: true\` answers the complement
  — what is waiting, and on what.
- \`ork_search\` is a substring match over titles, bodies and ids.

### Recency

Every node carries \`lastActivity\`: an ISO-8601 instant of the newest commit
that touched it. It is when the node was **touched**, not when it was created;
creation is already in the ULID.${
    records.length > 0
      ? ` A \`${records[0]}\` record counts as activity on its parent, so a ticket
somebody closed out yesterday reads as touched yesterday.`
      : ''
  } \`since\` on \`ork_list\` and \`ork_search\` filters on it, and takes an absolute
instant only.

## Recording work

\`\`\`
ork_create { graphId, expectGeneration, operationId, type, title, body?, status?, parent?, edges?, meta?, bindings? }
ork_set_body { graphId, expectGeneration, operationId, nodeId, body, expectBodyVersion }
ork_set_status { graphId, expectGeneration, operationId, nodeId, status, expectVersion }
ork_set_title { graphId, expectGeneration, operationId, nodeId, title, expectVersion }
ork_set_parent { graphId, expectGeneration, operationId, nodeId, parent, expectVersion }
ork_set_meta { graphId, expectGeneration, operationId, nodeId, patch, expectVersions }
ork_add_edge { graphId, expectGeneration, operationId, nodeId, edgeType, to, expectVersion }
ork_remove_edge { graphId, expectGeneration, operationId, nodeId, edgeType, to, expectVersion }
ork_set_bindings { graphId, expectGeneration, operationId, nodeId, patch, expectVersions }
ork_archive { graphId, expectGeneration, operationId, nodeId, expectVersion }
ork_restore { graphId, expectGeneration, operationId, nodeId, expectVersion }
\`\`\`

- \`ork_create\` takes no version token: the node is new. Its \`edges\` (a list of
  \`{ type, to }\`) and \`meta\` are set in the same write, so a node that needs
  them is born with them. Its id is \`result.nodeId\`. Read it back with
  \`ork_resolve\` before you tell anyone it exists.
- \`ork_set_status\` takes \`versions.statusType\`; for a \`${example}\` the
  statuses are ${vocabulary(config, example)} — per type.
- A meta or bindings \`patch\` sets each key it names, and \`null\` deletes one.
  \`expectVersions\` names exactly the keys the patch touches. A patch can never
  name \`claimed\` or \`claimToken\`: \`ork_set_meta\` refuses them rather than
  appearing to work, and a claim moves only through the claim tools below.

**A body write replaces the body you read, and only that one.** \`ork_set_body\`
replaces the whole document, so read it first, and name the \`bodyVersion\` the
read answered with. If somebody edited the node in between, the write refuses
with \`ORK_BODY_CONFLICT\` carrying their text and its version: redo your edit on
top of what is there and save against that version. A refused save writes
nothing. Metadata is not part of a body version: a claim, a status or a title
moving under you does not conflict your save.

**Bodies are read in the Ork app.** Every body you write — a ticket, findings,
a close-out — renders as markdown in a panel somebody reads later. Write a
document: headings, lists, blank lines between thoughts. The record is the
product.

## Claiming work

\`\`\`
ork_claim { graphId, expectGeneration, operationId, nodeId, owner }
ork_claim_info { graphId, nodeId }           # who holds it, with which token, and claimVersion
ork_release { graphId, expectGeneration, operationId, nodeId, token }
ork_force_release { graphId, expectGeneration, operationId, nodeId, expectClaimVersion }
\`\`\`

- **One claim, one winner.** Two sessions racing for one node produce one claim
  and one \`ORK_CLAIM_CONFLICT\` naming the owner — including when both use the
  same label, because a label is reusable and an equal label is not proof of
  the same claimant. \`owner\` is your owner label: the one your deployment gives
  you, else a name for this session.
- **Keep the token** \`ork_claim\` answers with. A release that does not name the
  current one answers \`ORK_CLAIM_TOKEN_MISMATCH\` and changes nothing.
- **If a claim's answer is lost, read it — never claim again.** Ask
  \`ork_operation_status\` with the claim's \`operationId\`, or \`ork_claim_info\`,
  which says who holds it and with which token. A second acquisition cannot
  tell you either: it conflicts with whoever holds the claim.
- Claims survive disconnect and restart, and never expire.
  \`ork_force_release\` breaks a claim — only the one whose \`claimVersion\` you
  inspected with \`ork_claim_info\` — and it is a deliberate act, never a retry.
  Never break a claim that is not yours without the owner's say-so.

Notes:
${rules.join('\n')}
${
  wayfinderTaxonomy(config)
    ? `
## Planning something too big for one session

Do not try to hold it all at once. The \`ork-wayfinder\` skill charts an oversized
effort as a map of decision tickets on a graph and resolves them one at a time,
and \`ork_frontier\` on the map is how a session finds what it may take. When the
next question is one only the human can answer, the \`ork-interview\` skill runs
that conversation in rounds and records what was decided.

Once the map's decisions are all resolved, \`ork-spec\` synthesizes them into one
build-ready spec document${
        ticketsTaxonomy(config)
          ? `, and \`ork-tickets\` cuts that spec into the build
tickets agents work from — one of which a session holding just its ref then
works end to end with \`ork-implement\``
          : ''
      }.
`
    : ''
}
## Closing a session (required)

When a session did graph work, write a close-out on the node it worked before
it finishes. Blank, very short or untouched-template summaries are refused.

The summary is a markdown document written for the **next** session: decisions
with their why, what moved with pointers, open questions phrased sharply enough
to act on cold — not a recap of your activity. The template gives the shape;
fill every section:

${closeoutRecipe('node')}

\`\`\`markdown
## What changed
- ...
## Decisions made
- ...
## Open questions
- ...
## Links
- ...
\`\`\`
`;
}

// ── ork-wayfinder ─────────────────────────────────────────────────────

function wayfinderRoles(t: WayfinderTaxonomy, config: OrkConfig): string {
  return rolesTable(
    [
      ['the map', 'map', t.map],
      ['a decision ticket', 'ticket', t.ticket],
      ['research findings', 'research', t.research],
    ],
    config.edgeTypes,
  );
}

export function renderMcpWayfinderSkill(config: OrkConfig): string | null {
  const t = wayfinderTaxonomy(config);
  if (!t) return null;

  const open = statusFor(config, t.ticket, 'todo');
  const working = statusFor(config, t.ticket, 'active');
  const resolved = statusFor(config, t.ticket, 'done');
  const ruledOut = statusFor(config, t.ticket, 'dropped');
  const statuses = statusesOf(t.ticket, config)
    .map((status) => `- \`${status.name}\` — ${STATUS_ROLE[status.category]}`)
    .join('\n');
  const tickets = ticketsTaxonomy(config) !== null;

  const researchFlavor = t.research
    ? `- \`ticket: "research"\` (AFK) — a fact outside the graph that a decision
  waits on: docs, a third-party API, prior art. Resolve it with a subagent, then
  park the findings on their own \`${t.research}\` node parented to the ticket, and
  put the answer the decision needs in the ticket body. Research is the one
  flavor exempt from one-ticket-per-session: fire them in parallel.`
    : `- \`ticket: "research"\` (AFK) — a fact outside the graph that a decision
  waits on. Resolve it with a subagent and write the findings into the ticket
  body. Research is the one flavor exempt from one-ticket-per-session: fire
  them in parallel.`;

  const revision = t.supersedes
    ? `Changed your mind about a resolved ticket? You cannot edit it — it is frozen.
Create a new \`${t.ticket}\` carrying the new answer, born pointing at the old one:
\`edges: [{ type: "${t.supersedes}", to: <old id> }]\` on its \`ork_create\`. The old
ticket stays as the record of what was believed, and when.`
    : `A resolved ticket is frozen and cannot be edited. Record a change of mind as
a new \`${t.ticket}\` that says what it replaces.`;

  return `---
name: ork-wayfinder
description: Plan an effort too big for one agent session as a map of decision tickets on an Ork graph, then resolve them one at a time until the way to the destination is clear. Use when the human asks to chart a wayfinder map, work through one, or plan something too large to hold in one session.
---

# ork-wayfinder

A loose idea has arrived — too big for one session, and wrapped in fog: the way
from here to the **destination** is not visible yet. Wayfinding is about finding
that way, not charging at the destination. This skill charts the way as a **map**
on an Ork graph, then works its **decision tickets** — questions whose
resolution is a decision, not slices of a build to execute — one at a time until
the route is clear.

The destination varies per effort, and naming it is the first act of charting:
it might be a spec to hand off, a decision to lock before planning starts, or a
change made in place. Naming it fixes the scope, so it is settled first.

${graphFirst()}

The roles this workflow needs:

${wayfinderRoles(t, config)}

${preconditionsAndReceipts()}

${refsAndNames()}

## Plan, don't do

Wayfinder is **planning** by default: each ticket resolves a decision, and the
map is done when nothing is left to decide before someone goes and builds. The
pull to just do the work is usually the signal you have reached the edge of the
map and it is time to hand off. An effort can override this in its **Notes** —
carrying execution into the map itself — but absent that, produce decisions, not
deliverables.

## What the map is made of

| wayfinder | ork |
| --- | --- |
| the map | a \`${t.map}\` node |
| a ticket | a \`${t.ticket}\` node, child of the map |
| the question | the ticket's body, while it is open |
| the resolution | the same body, rewritten before the ticket is closed |
| blocking | a \`${t.blocks}\` edge — \`A ${t.blocks} B\` means A must close before B is takeable |
| the frontier | \`ork_frontier { graphId, rootRef: <map> }\` |
| a claim | \`ork_claim\` and \`ork_release\` — the claim and its token |
| the fog | prose in the map body, under "Not yet specified" |
| out of scope | a \`${ruledOut}\` ticket, archived, plus a line in the map body |

Ticket status is the whole lifecycle:

${statuses}

\`archived\` is **not** one of these. It is a separate flag — \`ork_archive\` sets it
and \`ork_restore\` clears it — that hides a ticket from listings while leaving
its status exactly as it was. Ruling a ticket out of scope is both acts: the
status is the verdict, the flag is the housekeeping.

## The map body

The whole effort at low resolution, loaded once per session. Start from the
graph's template:

\`\`\`
ork_read_prompt { graphId, name: "wayfinder-map.md" }
\`\`\`

Its sections are **Destination**, **Notes**, **Not yet specified** and **Out of
scope**. There is deliberately **no "Decisions so far" index**: the listing of
the map's resolved children is the index, and each resolved ticket's frozen body
is the detail.

\`\`\`
ork_list { graphId, rootRef: <map>, statuses: ["${resolved}"] }   # the index — every decision made
ork_list { graphId, rootRef: <map> }                             # every live ticket under the map
\`\`\`

Never restate a resolution in the map body. Two copies of an answer is one copy
too many, and the one you forget to update is the one the next session reads.

## Tickets

A ticket's body is **the question**, sized to one session — nothing else. The
answer is not in the body while the ticket is open; it *replaces* the body when
the ticket is resolved.

Every ticket carries a flavor in meta, and is either **HITL** — worked *with* a
human who speaks for themselves — or **AFK**, driven by the agent alone. A HITL
ticket only resolves through that live exchange; an agent that answers the
human's side of it has broken the ticket, not resolved it.

${researchFlavor}
- \`ticket: "prototype"\` (HITL) — build something cheap and concrete to react
  to when "how should it look" or "how should it behave" is the real question.
- \`ticket: "grilling"\` (HITL) — conversation. The default case. Resolve it with
  the \`ork-interview\` skill, which runs the questions in rounds and writes the
  resolution back here.
- \`ticket: "task"\` (HITL or AFK) — manual work that must happen before a
  decision can be made: provisioning access, moving data so its shape can be
  seen. The one flavor that *does* rather than decides, and it earns its place
  only by unblocking a decision.

Create a ticket with its flavor in the same write, and mark every HITL ticket
\`hitl: "yes"\` — the flag that tells a later session it may not resolve this one
alone:

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.ticket}", title: "Which store backs the queue?",
             parent: <map id>, body: <the question>, meta: { ticket: "grilling", hitl: "yes" } }
\`\`\`

## Blocking and the frontier

Wire blocking in a **second pass**, after the tickets exist — nodes need ids
before they can reference each other. A new edge has the absent version:

\`\`\`
ork_add_edge { graphId, expectGeneration, operationId, nodeId: <blocker id>, edgeType: "${t.blocks}",
               to: <blocked id>, expectVersion: "${ABSENT_OBJECT_VERSION}" }
\`\`\`

\`\`\`
ork_frontier { graphId, rootRef: <map> }                    # takeable now: ${open}, unblocked, unclaimed, unarchived
ork_frontier { graphId, rootRef: <map>, blocked: true }     # what is waiting, and on what
ork_frontier { graphId, rootRef: <map>, recursive: true }   # widen past direct children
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
it away — three writes, each against the versions your read of the ticket gave:

\`\`\`
ork_set_meta { graphId, expectGeneration, operationId, nodeId,
               patch: { scope: "out", reason: "past the destination — separate effort" },
               expectVersions: { scope: <versions.meta.scope or absent>, reason: <versions.meta.reason or absent> } }
ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${ruledOut}", expectVersion: <versions.statusType> }
ork_archive { graphId, expectGeneration, operationId, nodeId, expectVersion: <versions.archived> }
\`\`\`

**All three, in that order.** \`${ruledOut}\` is the verdict — it is what the graph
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
much as \`${ruledOut}\` — it is frozen (\`ORK_FROZEN\`), and a frozen ticket will not
take the scope note. For a resolved one that is the right answer, because a
resolved ticket was on the route.

## Chart the map

The human arrives with a loose idea.

1. **Name the destination.** Interview the human until you can state in one or
   two lines what reaching the end of this map looks like.
2. **Map the frontier**, breadth-first: fan out across the whole space rather
   than deep on any one thread, surfacing the open decisions and the first steps
   takeable now. **If this surfaces no fog** — the way is already clear and the
   whole journey fits one session — say so and stop. There is nothing to chart.
3. **Create the map** from the template, with Destination and Notes filled in
   and the fog sketched into "Not yet specified": read
   \`wayfinder-map.md\` with \`ork_read_prompt\`, fill it in, then
   \`ork_create { graphId, expectGeneration, operationId, type: "${t.map}", title: <destination in a phrase>, body }\`.
4. **Create the tickets you can specify now** as children of the map, each body
   the question and each with its flavor meta.
5. **Wire the \`${t.blocks}\` edges in a second pass.** Wiring is what sorts the
   tickets into the frontier and the blocked.
6. **Fire the research tickets** — they are the exception to one per session.
7. **Stop.** Charting resolves nothing. Report the map's title and short id, the
   frontier, and what is still fog.

## Work through the map

The human arrives with a map. Without a named ticket, you pick the next one.

1. **Load the map body** — the low-resolution view. Not every ticket body.
2. **Choose a ticket**: the one the human named, else the first from
   \`ork_frontier\` on the map. **Claim it before any work**, so concurrent
   sessions skip it:
   ${claimRecipe(working).split('\n').join('\n   ')}
   **The claim is one operation and it either wins or it does not.** A ticket
   somebody already holds answers \`ORK_CLAIM_CONFLICT\` naming its owner — even
   under your own label, because a label is not proof of a claimant. **Keep the
   token it answered with**: it is what releases the claim, and \`ork_claim_info\`
   reads it back if you lose it. Moving the status is the courtesy half: it
   tells a human reading the map what is happening. Neither substitutes for the
   other.
3. **Check the flag.** \`hitl: "yes"\` means the human resolves it with you. If
   they are not here, release the claim (\`ork_release\` with its token), set the
   status back to \`${open}\`, and say so. Do not answer it for them.
4. **Resolve it.** Zoom as needed: \`ork_resolve\` on any related or resolved
   ticket, \`ork_backlinks\` for what points at it. Follow whatever the map's
   **Notes** section tells you to.
5. **Write the resolution into the ticket body, and only then close it:**
   \`\`\`
   ork_resolve { graphId, ref: <ticket> }    # the question, bodyVersion and versions
   ork_set_body { graphId, expectGeneration, operationId, nodeId, body: <the answer, and what it rules out>, expectBodyVersion }
   ork_body { graphId, nodeId }              # read it back
   ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${resolved}", expectVersion: <versions.statusType> }
   \`\`\`
   **This order is not a style preference.** A \`${t.ticket}\` freezes the instant it
   reaches \`${resolved}\`. Close first and the body is frozen as the question, with no
   way to ever write the answer into it — the resolution is bricked, and the
   only repair is a whole new ticket. Write, read it back, then close.

   \`ORK_BODY_CONFLICT\` means somebody edited the ticket while you were
   composing — it carries their text, and nothing was written; redo your
   answer on top of theirs and save against the version it gave you.
6. **Update the map.** Graduate the fog this answer made specifiable into new
   tickets (create, then wire \`${t.blocks}\` in a second pass) and clear those
   patches from "Not yet specified". If the answer put a ticket past the
   destination, rule it out of scope — \`${ruledOut}\`, then archive — rather than
   resolving it. Do not append anything to a "Decisions so far" list — there is
   none, by design.
7. **Close the session** on the ticket — decisions with their why, what moved
   with pointers, open questions sharp enough to act on cold:
   ${closeoutRecipe('ticket').split('\n').join('\n   ')}
   The record is for the next session, not a recap of this one.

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
    tickets
      ? `
- Once that spec is ACKed, **\`ork-tickets\`** cuts it into the build tickets
  agents actually work from, in their own build group beside this map.`
      : ''
  }

Do not start ${tickets ? 'either one' : 'it'} here. A session that charts, resolves and then keeps
going has stopped reading the map it is acting on.

## The ork facts this workflow assumes

${facts([
  '- Concurrent sessions may be working the same map. The claim is what keeps you\n  off each other\'s tickets, so claim first and release what you do not finish.',
])}
`;
}

// ── ork-interview ─────────────────────────────────────────────────────

export function renderMcpInterviewSkill(config: OrkConfig): string | null {
  const t = interviewTaxonomy(config);
  if (!t) return null;

  const open = statusFor(config, t.ticket, 'todo');
  const working = statusFor(config, t.ticket, 'active');
  const resolved = statusFor(config, t.ticket, 'done');
  const living = livingStatus(config, t.glossary);
  const filed = recordStatus(config, t.glossary);

  const findings = t.research
    ? `A substantial answer gets its own \`${t.research}\` node so the next session can
read it too; a one-line fact just goes in the round.`
    : `A fact worth keeping outlives the round: put it in the ticket body, not only
in the transcript.`;

  const revision = t.supersedes
    ? `A resolved ${t.ticket} is frozen. Reopening it later means a new \`${t.ticket}\`
carrying the new ruling, created with \`edges: [{ type: "${t.supersedes}", to: <old id> }]\`
— the old one stays as the record of what was believed, and when.`
    : `A resolved ${t.ticket} is frozen. Reopening it later means a new \`${t.ticket}\`
that says what it replaces.`;

  return `---
name: ork-interview
description: Interview a human in rounds until you reach shared understanding — grill a plan, decision or idea, sharpen the domain language it is phrased in, and record the resolution on an Ork graph. Use when the human asks to be grilled or to stress-test their thinking, when resolving a HITL decision ticket, or when domain terminology needs pinning down.
---

# ork-interview

Interview the human until you reach a **shared understanding**, then record it
where the next session will find it. Two disciplines run as one loop: **grilling**
— working the design tree in rounds of questions — and **domain modeling** —
sharpening the words the answers are phrased in, as they are spoken.

The point is not to gather requirements and go build. It is to leave nothing
being decided by a guess: yours, silently, later.

${graphFirst()}

The roles this loop needs:

${rolesTable(
  [
    ['a decision ticket', 'ticket', t.ticket],
    ['the map', 'map', t.map],
    ['the glossary, a parked record', 'document', t.glossary],
    ['research findings', 'research', t.research],
  ],
  config.edgeTypes,
)}

${preconditionsAndReceipts()}

${refsAndNames()}

## Two ways in

- **A ticket.** A \`${t.ticket}\` node marked \`hitl: "yes"\` — usually
  \`ticket: "grilling"\` — under a map. The resolution belongs in its body. See
  \`ork-wayfinder\` for how maps and tickets work; this skill is how one of them
  gets resolved.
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
graph, the code you can reach or the docs goes to a sub-agent or a lookup — and
it goes *mid-round*, not as a reason to delay the round.

Do not block on it. A running investigation is an unsettled prerequisite, so
only the questions downstream of it wait; ask the rest of the frontier now and
fold the findings in when they land.

${findings}

The graph is a lookup too: \`ork_search\`, \`ork_resolve\`, \`ork_backlinks\`. A
question a resolved ticket already answers is not a question — it is homework
you skipped.

## When a branch outgrows the session

Some branch will be too big to settle here. Do not force it into this
conversation, and do not let it die in scrollback.

- **Under a map**, graduate it into its own ticket:
  \`\`\`
  ork_create { graphId, expectGeneration, operationId, type: "${t.ticket}", title: <the question, sharply phrased>,
               parent: <map id>, body, meta: { ticket: "grilling", hitl: "yes" } }
  ork_add_edge { graphId, expectGeneration, operationId, nodeId: <new id>, edgeType: "${t.blocks}",
                 to: <whatever it now blocks>, expectVersion: "${ABSENT_OBJECT_VERSION}" }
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

**Take no action on the decision before that ACK.** Not a write, not a status
change. Silence is not agreement, "sounds good" to some other question is not
an ACK of the summary, and anything short of clear agreement is not an ACK
either.

## Recording it — the ticket case

Claim the ticket before the first question, so a concurrent session does not
work it too:

${claimRecipe(working)}

**The claim either wins or it does not.** A ticket somebody already holds
answers \`ORK_CLAIM_CONFLICT\` naming its owner, under your own label as much as
anybody's; the status beside a won claim is how a human reading the map sees
that somebody is on it. Setting the status claims nothing on its own.

**Keep the token the claim answered with** — it is what releases the claim.
\`ork_claim_info\` reads it back if it is lost, which is the whole recovery path:
never claim twice to find out whether you claimed.

\`hitl: "yes"\` means this ticket resolves **only** through live exchange. If the
human is not here — or leaves mid-interview — release it and stop:

\`\`\`
ork_release { graphId, expectGeneration, operationId, nodeId, token }
ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${open}", expectVersion: <versions.statusType> }
\`\`\`

An agent that answers the human's side of a HITL ticket has not resolved it, it
has broken it: the ticket now reads as settled, and the one thing it was for —
the human's actual opinion — never happened. Releasing an unfinished claim
costs nothing. Faking the other half costs the decision.

Once ACKed, write the resolution into the body **before** closing:

\`\`\`
ork_resolve { graphId, ref: <ticket> }    # the question, bodyVersion and versions
ork_set_body { graphId, expectGeneration, operationId, nodeId, expectBodyVersion,
               body: <the question as finally understood, the answer, the alternatives weighed and why they lost> }
ork_body { graphId, nodeId }              # read it back
ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${resolved}", expectVersion: <versions.statusType> }
\`\`\`

**The order is the whole point.** A \`${t.ticket}\` freezes the instant it reaches
\`${resolved}\`. Close first and you have frozen the question with no answer in it, and
no way to add one — the interview is spent and the record is empty. Write,
verify, then close.

The body is the minutes: someone who was not in the room should be able to read
it and know not just what was decided but what was rejected. Write it as a
markdown document — headings, lists, blank lines — it renders in the Ork app's
panel. Then close the session record on the ticket:

${closeoutRecipe('ticket')}

${revision}

## Recording it — no ticket, no map

The ACKed summary is still the artifact; the transcript is not. Offer to park it
as a record — written once, finished when it lands:

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.glossary}", title: <what was decided, in a phrase>,
             status: "${filed}", body }
\`\`\`

with the decisions, the rejected alternatives, and the branches left open. If
the human would rather not, say plainly that this interview now lives only in
this conversation — then let it go. It is their call, not yours.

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
- **Cross-reference what is built.** When stated behavior and the
  implementation might disagree, send an investigator to check while the round
  continues. If they contradict each other, put the contradiction to the human
  — do not quietly pick the one you like.

## The glossary

The ubiquitous language lives in one living \`${t.glossary}\` node. **Find it — never
hardcode an id:**

\`\`\`
ork_search { graphId, query: "domain glossary", types: ["${t.glossary}"] }
ork_list { graphId, types: ["${t.glossary}"], recursive: true }   # if the search comes up empty
\`\`\`

**Update it the moment a term resolves** — same session, same round, before the
next question:

\`\`\`
ork_resolve { graphId, ref: <glossary> }  # read it whole, and its bodyVersion
ork_set_body { graphId, expectGeneration, operationId, nodeId, body: <the whole glossary, with your entry>, expectBodyVersion }
\`\`\`

A body write replaces the whole body, so read before you write — and the write
says which body it replaces. If another session added a term while you were
composing, \`ORK_BODY_CONFLICT\` hands you their glossary instead of overwriting
it: add your entry to theirs and save against the version it gave you. Do not
batch glossary updates to the end: the batch is what gets dropped when the
session runs long, and the term you did not write down is the one the next
session re-litigates.

Keep it a glossary. It says what words **mean** here — not how they are
implemented, not what is planned, not a scratch pad. It stays \`${living}\`: a
document that is current and editable forever, never a finished record.

**No glossary yet?** Do not create one preemptively. At the first term that
actually resolves, propose it:

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.glossary}", title: "domain glossary", status: "${living}", body }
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

${facts()}
`;
}

// ── ork-spec ──────────────────────────────────────────────────────────

export function renderMcpSpecSkill(config: OrkConfig): string | null {
  const t = specTaxonomy(config);
  if (!t) return null;
  const tickets = ticketsTaxonomy(config) !== null;

  const resolved = statusFor(config, t.ticket, 'done');
  const draft = statusFor(config, t.spec, 'active');
  const acked = recordStatus(config, t.spec);

  const revision = t.supersedes
    ? `\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.spec}", title: "<title> (rev 2)", parent: <map id>,
             status: "${draft}", edges: [{ type: "${t.supersedes}", to: <old spec id> }], body }
# review it and get it ACKed exactly like the first one, then:
ork_set_status { graphId, expectGeneration, operationId, nodeId: <new id>, status: "${acked}", expectVersion: <versions.statusType> }
ork_archive { graphId, expectGeneration, operationId, nodeId: <old spec id>, expectVersion: <versions.archived> }
\`\`\``
    : `Create a new \`${t.spec}\` carrying the revision, name in its opening lines which
spec it replaces and why, review and ACK it exactly like the first one, then
archive the old spec with \`ork_archive\`.`;

  return `---
name: ork-spec
description: Synthesize a finished wayfinder map into one build-ready spec document on an Ork graph, put it through a mandatory adversarial review, and freeze it at the owner's ACK. Use when a map's decisions are all resolved and it is time to write the spec, or when a spec needs reviewing or revising.
---

# ork-spec

A map's decisions are resolved and the way to the destination is clear. What is
left is to write it down as **one document somebody can build from**. This skill
synthesizes that map into a **spec** — a \`${t.spec}\` node, child of the map — and
does not let it reach \`${acked}\` until a fresh adversarial reader has attacked it
and the owner has ACKed what survived.

${graphFirst()}

The roles this workflow needs:

${rolesTable(
  [
    ['the map', 'map', t.map],
    ['a decision ticket', 'ticket', t.ticket],
    ['the spec, its review and the glossary', 'document', t.spec],
  ],
  config.edgeTypes,
)}

${preconditionsAndReceipts()}

${refsAndNames()}

## Synthesis, not an interview

Every decision this spec contains was already made, and is already frozen on the
map. Do not re-open them. Do not ask the human to re-confirm them. Do not ask
anything you could answer by reading the graph — the one question this skill
asks the owner is the ACK at the end.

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

**Name each decision in the spec's prose by title and short id — that is how
the spec links its decisions, and the only way it links them.** Do not wire an
edge from the spec to every decision it draws on. Forty edges out of one node is
unreadable on the canvas and tells a reader nothing the sentence next to the id
already told them.

## Read the whole map first

The spec is only as good as what you loaded. Read every resolved ticket body
whole — the frozen body *is* the decision, and its rejected alternatives are
often the thing that stops an implementer relitigating it.

\`\`\`
ork_resolve { graphId, ref: <map> }                                 # Destination, Notes, Out of scope
ork_list { graphId, rootRef: <map>, statuses: ["${resolved}"] }   # the index of decisions
ork_resolve { graphId, ref: <each of them> }                        # every one, whole
ork_list { graphId, rootRef: <map>, archived: "only" }             # what was ruled out of scope, and why
ork_search { graphId, query: "domain glossary", types: ["${t.glossary}"] }
\`\`\`

Then check the map is actually finished:

\`\`\`
ork_frontier { graphId, rootRef: <map> }                     # must be empty
ork_list { graphId, rootRef: <map>, categories: ["todo", "active"] }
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
prior art to follow.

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
the better — one is the ideal.

Do not stop to confirm the seams with the owner. That check belongs to the
reviewer and the ACK, both of which are coming, and a confirmation round here
would turn synthesis back into an interview.

## Draft it

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.spec}", title: "<what it specifies> — spec",
             parent: <map id>, status: "${draft}", body }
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

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.spec}", title: "Adversarial reader review — <spec title>",
             parent: <map id>, status: "${acked}", body${t.relates ? `, edges: [{ type: "${t.relates}", to: <spec id> }]` : ''} }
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

\`\`\`
ork_body { graphId, nodeId: <spec id> }    # read it back whole
ork_set_status { graphId, expectGeneration, operationId, nodeId: <spec id>, status: "${acked}", expectVersion: <versions.statusType> }
\`\`\`

That status is the handoff, not a bookkeeping step.

## Revisions are new documents

Changed your mind after the spec is \`${acked}\`? **Never edit it in place.** A
\`${t.spec}\` is not frozen by the store the way a \`${t.ticket}\` is — \`ork_set_body\`
will happily rewrite an ACKed spec, and nothing will stop you. The rule is
discipline, and it is load-bearing: agents may already be building from that
text, and a silent edit changes the contract under them mid-flight. "What did
the builders read?" must always have an answer.

${revision}

The old spec stays readable — \`ork_resolve\` still answers it, and listings show
it with \`archived: "include"\` — as the record of what was believed, and when.

## When the map has a ticket for this

Often the map's last ticket is "assemble the spec". Claim it before you start,
so a concurrent session does not do it too:

${claimRecipe(statusFor(config, t.ticket, 'active'))}

An already-claimed ticket answers \`ORK_CLAIM_CONFLICT\` naming its owner, so a
concurrent session cannot take it from you and you cannot take it from one.
Release it with \`ork_release\` and its token if you stop short.

Its resolution — written into the body **before** its status reaches
\`${resolved}\`, which freezes it irreversibly — is a short pointer: the spec exists,
here is its title and short id, here is what the review found. Not a second copy
of the spec. Two copies of a document is one copy too many, and the one you
forget to update is the one the next session reads.

${
    tickets
      ? `## Then hand it off

An ACKed spec is the input to \`ork-tickets\`, which breaks it into the build
tickets agents work from. Do not start decomposing here — that skill has its own
approval gate, and it is a different session's job.

`
      : ''
  }## Closing the session

Close out on the spec — what moved with pointers, decisions with their why, open
questions sharp enough to act on cold:

${closeoutRecipe('spec')}

## The ork facts this workflow assumes

${facts([
  '- The record is the product here more than anywhere else: the spec *is* the\n  deliverable.',
])}
`;
}

// ── ork-tickets ───────────────────────────────────────────────────────

/** The bindings patch a build type accepts, as an `ork_set_bindings` call. */
function bindRecipe(bindings: string[]): string {
  const keys = [
    ...(bindings.includes('pr') ? [['pr', '142']] : []),
    ...(bindings.includes('branch') ? [['branch', '"feat/x"']] : []),
  ];
  const patch = keys.map(([key, value]) => `${key}: ${value}`).join(', ');
  const versions = keys.map(([key]) => `${key}: <versions.bindings.${key} or absent>`).join(', ');
  return `ork_set_bindings { graphId, expectGeneration, operationId, nodeId, patch: { ${patch} },
                   expectVersions: { ${versions} } }`;
}

export function renderMcpTicketsSkill(config: OrkConfig): string | null {
  const t = ticketsTaxonomy(config);
  if (!t) return null;

  const todo = statusFor(config, t.build, 'todo');
  const working = statusFor(config, t.build, 'active');
  const built = statusFor(config, t.build, 'done');
  const draft = statusFor(config, t.spec, 'active');
  const acked = recordStatus(config, t.spec);
  const resolved = statusFor(config, t.ticket, 'done');

  const provenance = t.implements
    ? `Every ticket carries an \`${t.implements}\` edge to the spec. That edge is the answer to
"which document was this built from", and \`ork_backlinks\` on the spec is how a
later session finds the whole build from the spec alone.`
    : `This graph has no edge for "realizes that document", so the build group's
title is the only link back to the spec. Name it after the effort the spec
specifies, and name the spec by title and short id in the group's body.`;

  const finish = `\`\`\`
ork_resolve { graphId, ref: <ticket> }    # read it whole: body, bodyVersion and versions
ork_set_body { graphId, expectGeneration, operationId, nodeId, body: <criteria checked off>, expectBodyVersion }
${t.bindings.length ? `${bindRecipe(t.bindings)}\n` : ''}ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${built}", expectVersion: <versions.statusType> }
\`\`\``;

  return `---
name: ork-tickets
description: Break an ACKed spec into tracer-bullet build tickets on an Ork graph — vertical slices in their own build group, sequenced by blocking edges, published only once the owner approves the breakdown. Use when a spec is done and it is time to produce the queue agents build from.
---

# ork-tickets

A spec has been reviewed and ACKed. This skill turns it into the **work queue**:
**build tickets** — \`${t.build}\` nodes, each a tracer bullet through every layer —
in a new **build group**, sequenced by \`${t.blocks}\` edges, and published only after
the owner has approved the breakdown.

${graphFirst()}

The roles this workflow needs:

${rolesTable(
  [
    ['a build ticket', 'build', t.build],
    ['the build group, and the map', 'map', t.map],
    ['a decision ticket', 'ticket', t.ticket],
    ['the spec and the glossary', 'document', t.spec],
  ],
  config.edgeTypes,
)}

${preconditionsAndReceipts()}

${refsAndNames()}

## The spec must be ACKed first

Before anything else, \`ork_resolve\` the spec and read its status:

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
| its flavor | \`ticket: "build"\` meta |
| what it builds from | ${t.implements ? `an \`${t.implements}\` edge to the spec` : 'the build group it lives in'} |
| blocking | a \`${t.blocks}\` edge — \`A ${t.blocks} B\` means A must close before B is takeable |
| ready for an agent | \`ork_frontier { graphId, rootRef: <build group> }\` |
| a claim | \`ork_claim\` and \`ork_release\` — the claim and its token |

A build ticket is a **\`${t.build}\`, not a \`${t.ticket}\`**. The planning tickets under a
map each ask a question and freeze the answer; these do work. Nothing here
freezes, and nothing here gets answered — it gets built, and the acceptance
criteria are what say it is finished.

## Read the spec whole first

\`\`\`
ork_resolve { graphId, ref: <spec> }                                # the whole thing, not the excerpt
ork_list { graphId, rootRef: <map>, statuses: ["${resolved}"] }   # the decisions behind it, for the why
ork_search { graphId, query: "domain glossary", types: ["${t.glossary}"] }
\`\`\`

Then explore the codebase, if you can reach it. Ticket titles and bodies use the
glossary's vocabulary, and respect the decisions the spec names.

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

\`\`\`
ork_resolve { graphId, ref: <map> }       # its fm.parent
ork_create { graphId, expectGeneration, operationId, type: "${t.map}", title: "<effort> — build",
             parent: <the map's parent>${t.relates ? `, edges: [{ type: "${t.relates}", to: <spec id> }]` : ''} }
\`\`\`

If the map is a root, leave \`parent\` out — the build group is a root too.

Then the tickets, **in dependency order, blockers first**, so every ticket
exists before anything needs to reference it:

\`\`\`
ork_create { graphId, expectGeneration, operationId, type: "${t.build}", title, parent: <build group id>,
             meta: { ticket: "build" }${t.implements ? `, edges: [{ type: "${t.implements}", to: <spec id> }]` : ''}, body }
\`\`\`

Set \`ticket: "build"\` on every one. It is what makes a build ticket legible as
one — on the canvas, and in any listing that mixes it with planning work.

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
\`ork_frontier\` with \`blocked: true\` reads them; a second copy in prose is the
one that goes stale. Leave out file paths and code snippets for the same reason
— they go stale faster than the ticket does. The exception is the spec's: a
snippet that encodes a decision more precisely than prose can, trimmed to the
decision-rich part.

## Wire the blocking in a second pass

Nodes need ids before they can reference each other, so blocking is wired after
every ticket exists. A new edge has the absent version:

\`\`\`
ork_add_edge { graphId, expectGeneration, operationId, nodeId: <blocker id>, edgeType: "${t.blocks}",
               to: <blocked id>, expectVersion: "${ABSENT_OBJECT_VERSION}" }
\`\`\`

\`\`\`
ork_frontier { graphId, rootRef: <build group> }                  # takeable now
ork_frontier { graphId, rootRef: <build group>, blocked: true }   # what is waiting, and on what
\`\`\`

## Ready for an agent is the frontier

There is **no \`ready-for-agent\` label** here, and no status convention beyond
the names a \`${t.build}\` declares. A ticket is ready when it is \`${todo}\`, unblocked,
unclaimed and unarchived — which is exactly what \`ork_frontier\` on the build
group computes, every time it is asked. Do not add a meta key that duplicates
it: a stored copy of a derived state is wrong the moment a blocker closes, and
it is wrong silently.

## Working a ticket

A session that arrives holding nothing but a ticket ref works it with the
\`ork-implement\` skill, which spells this section out at length — the takeability
check, the self-brief from the graph, the close-out.

Claim it before any work, so concurrent sessions skip it:

${claimRecipe(working)}

**The claim wins or it conflicts.** A ticket somebody already holds answers
\`ORK_CLAIM_CONFLICT\` naming its owner — a second acquisition is never how you
find out whether the first one landed; \`ork_claim_info\` is. The status beside
the claim is what tells a human reading the listing that somebody is on it.

**One slice per session.** A session that builds three has planned the second
and third against a spec it stopped re-reading after the first, and a tracer
bullet nobody demoed is just a horizontal slice with better paperwork. Release
what you do not finish — \`ork_release\` with its token — and put the status
back to \`${todo}\`.

Finish by checking off every acceptance criterion in the body:

${finish}

Then the close-out, written for the next session, not as a recap of yours:

${closeoutRecipe('ticket')}

## The ork facts this workflow assumes

${facts([
  `- Derived states are never stored: \`blocked\` comes from incoming \`${t.blocks}\`\n  edges and the frontier is computed from status, blockers, claims and the\n  archived flag.`,
])}
`;
}

// ── ork-implement ─────────────────────────────────────────────────────

export function renderMcpImplementSkill(config: OrkConfig): string | null {
  const t = ticketsTaxonomy(config);
  if (!t) return null;

  const todo = statusFor(config, t.build, 'todo');
  const working = statusFor(config, t.build, 'active');
  const built = statusFor(config, t.build, 'done');
  const acked = recordStatus(config, t.spec);

  const specStep = t.implements
    ? `2. **The spec.** The ticket's \`${t.implements}\` edge names it — the entry in
   \`fm.edges\` with \`type: "${t.implements}"\`:
   \`\`\`
   ork_resolve { graphId, ref: <the ${t.implements} target> }   # the whole document, not the excerpt
   \`\`\`
   Read it **whole**. It is the agreed design this ticket cuts one slice
   through, and its Implementation and Testing Decisions are rulings, not
   suggestions. Do not edit it: it is a finished record (\`${acked}\`), and other
   agents are building from that exact text right now.`
    : `2. **The spec.** This graph has no edge for "realizes that document", so
   the build group is the link — the ticket's \`fm.parent\` is the group, and the
   group's body names the spec by title and short id:
   \`\`\`
   ork_resolve { graphId, ref: <build group> }
   ork_resolve { graphId, ref: <spec> }      # the whole document, not the excerpt
   \`\`\`
   Read it **whole**. It is the agreed design this ticket cuts one slice
   through, and its Implementation and Testing Decisions are rulings, not
   suggestions. Do not edit it: it is a finished record (\`${acked}\`), and other
   agents are building from that exact text right now.`;

  const finish = `\`\`\`
${t.bindings.length ? `${bindRecipe(t.bindings)}\n` : ''}ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${built}", expectVersion: <versions.statusType> }
\`\`\``;

  return `---
name: ork-implement
description: Work one Ork build ticket end to end from its ref alone — check it is takeable, claim it, brief yourself from the graph, build the slice, and leave the record behind. Use when a session is handed a build ticket to implement, or told to take the next one off the frontier.
---

# ork-implement

You were handed a **ref**. That ref names one build ticket — a \`${t.build}\` node,
one tracer bullet through every layer — and everything you need to build it is
on the graph behind it.

**Nobody assembled a package for you.** No prompt carries the spec, the
decisions under it, or what the last session learned; those are nodes, and
reading them is the first half of this job. A session that starts work from the
ticket title alone is guessing at a design somebody already settled.

${graphFirst()}

The roles this workflow needs:

${rolesTable(
  [
    ['a build ticket', 'build', t.build],
    ['the build group', 'map', t.map],
    ['the spec and the glossary', 'document', t.spec],
  ],
  config.edgeTypes,
)}

${preconditionsAndReceipts()}

${refsAndNames()}

## The ref is the ticket

\`\`\`
ork_resolve { graphId, ref }              # fm, body, bodyVersion, versions
\`\`\`

One ref, one ticket, one session. Check what you were actually given, by its
\`fm.type\`:

- A **\`${t.build}\`** — a build ticket. This skill.
- A **\`${t.ticket}\`** — a planning question, not work: it settles into a ruling,
  not a diff, and \`ork-interview\` is how. Say so and stop.
- Anything else — a \`${t.map}\` is scope, not a slice. Report what it really is;
  if the intent was "take the next one", \`ork_frontier\` on it names the tickets
  under it and you come back here holding one of those.

## Is it yours to take?

**Before you touch anything.** Four conditions, and all four hold or you do not
start:

- **\`${todo}\`** — the todo-category status. \`${working}\` means a session is on it
  right now; \`${built}\` means it is already built.
- **Unblocked** — no incoming \`${t.blocks}\` edge from a ticket still in play.
- **Unclaimed** — \`ork_claim_info { graphId, nodeId }\` answers \`claim: null\`.
- **Unarchived** — \`fm.archived\` is not set.

These are exactly the four \`ork_frontier\` computes, so a ticket you just took off
\`ork_frontier\` on its build group passes all four — and one handed to you by name
may not. To check one by name, ask the frontier of its parent:

\`\`\`
ork_frontier { graphId, rootRef: <its fm.parent> }                  # is it listed?
ork_frontier { graphId, rootRef: <its fm.parent>, blocked: true }   # what is waiting, and on what — by name
\`\`\`

**If any of them fails, stop and report which, and what it means.** The refusal
is the deliverable in that case; a session that pushed on anyway has produced
work nobody can merge.

- **Claimed** — name who holds it. **Never take a claim that is not yours**, and
  never break one to make room. \`ork_force_release\` exists and is not yours to
  reach for: the claim is the only protection another session has against you,
  and two sessions inside one slice is the exact failure it exists to prevent.
  If you believe a claim is stale, say so and let a human break it.
- **Blocked** — name the blockers by title and short id. The blocker is work
  that has to land first; building past it is building against a design that
  has not happened yet.
- **Already \`${working}\` or \`${built}\`** — say which, and stop.
- **Archived** — somebody put it away on purpose. Restoring it is not your call.

## Claim it first

${claimRecipe(working)}

**Acquisition is one operation with one winner.** Two sessions racing for one
ticket produce one claim and one \`ORK_CLAIM_CONFLICT\` naming the owner — under
your own label too, because a label is reusable and an equal label is not proof
that the claim is yours. Moving the status is the courtesy half: it tells a
human reading the listing that somebody is on it. Neither substitutes for the
other.

**Keep the token** \`ork_claim\` answers with. It is what releases the claim
later.

**If the acquisition's answer never arrives, read the claim — never claim
again:** \`ork_operation_status\` with the claim's \`operationId\`, or
\`ork_claim_info { graphId, nodeId }\`, which answers with the owner and token if
you won and with somebody else's name if you lost. A second acquisition cannot
tell you either thing: it conflicts whoever holds the claim.

Claim **before** the reading, not after. Reading is the expensive part, and a
ticket claimed at the end of it is a ticket two sessions may both have read.

## Brief yourself from the graph

Read these in order — each one is the context the next is read against.

1. **The ticket body, whole.** What to build, and the acceptance criteria that
   define finished. That is the contract; everything below it is the why.
${specStep}
3. **What each blocker learned.** A blocker is a ticket with a \`${t.blocks}\` edge
   *into* this one, so the blockers are the sources of the incoming edges:
   \`\`\`
   ork_backlinks { graphId, nodeId }                              # every node pointing at this one, and how
   ork_list { graphId, rootRef: <blocker>, hiddenTypes: "include" }   # its session records — hidden by default
   ork_resolve { graphId, ref: <session> }                        # what that lane actually learned
   \`\`\`
   A close-out is written for exactly this moment: decisions with their why,
   what moved with pointers, the questions the last session could not close.
   That the blocker finished is why you are takeable; what it *learned* lives
   only here.
4. **The domain glossary**, so your names are the same names:
   \`\`\`
   ork_search { graphId, query: "domain glossary", types: ["${t.glossary}"] }
   \`\`\`

Only then the code. Reading the code before reading the ticket is how a session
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

\`\`\`
ork_release { graphId, expectGeneration, operationId, nodeId, token }
ork_set_status { graphId, expectGeneration, operationId, nodeId, status: "${todo}", expectVersion: <versions.statusType> }
\`\`\`

A release that names the wrong token answers \`ORK_CLAIM_TOKEN_MISMATCH\` and
changes nothing — the claim you meant to give back is still yours. Read the
current one with \`ork_claim_info\` and release again.

Then close out anyway. A released ticket with a close-out behind it is a head
start for the next session; a released ticket with nothing behind it is the same
ticket, minus your budget.

## Finish

Tick every acceptance criterion in the body. **Read it back before you write
it** — \`ork_set_body\` replaces the whole body, so a write composed from memory
silently deletes whatever you did not remember:

\`\`\`
ork_resolve { graphId, ref: <ticket> }    # read it whole — body, bodyVersion and versions
ork_set_body { graphId, expectGeneration, operationId, nodeId, body: <criteria ticked off>, expectBodyVersion }
\`\`\`

If a reviewer edited the ticket while you were building, \`ORK_BODY_CONFLICT\`
hands you their text and writes nothing — tick your boxes on top of theirs and
save against the version it gave you.

A criterion you cannot tick is not finished. Either it is done and the box is
checked, or it is not and this ticket is not \`${built}\` yet — an unticked box
under a closed ticket is a claim the next reader has no way to check.

${finish}

Then the close-out, which is the other half of what you were sent to produce.
The template gives the shape; fill every section as a markdown document — it
renders in the app's panel, and the next session reads it cold:

${closeoutRecipe('ticket')}

\`\`\`markdown
## What changed
- ...
## Decisions made
- ...
## Open questions
- ...
## Links
- Commits: ...
\`\`\`

Write it for the session that comes after you, not as a recap of yours. You read
your blockers' close-outs to start this ticket; yours is what somebody reads to
start the next one.

## The ork facts this workflow assumes

${facts([
  `- Derived states are never stored: \`blocked\` comes from incoming \`${t.blocks}\`\n  edges and the frontier is computed from status, blockers, claims and the\n  archived flag.`,
  '- Session records are hidden from default listings, so `hiddenTypes: "include"`\n  on `ork_list` is how you read what earlier sessions left behind.',
])}
`;
}

/**
 * Every MCP-flavour skill this taxonomy supports, by name. Gated exactly as
 * the CLI flavour is: a workflow the taxonomy cannot express is absent, never
 * half-rendered.
 */
export function renderMcpSkills(config: OrkConfig): Record<string, string> {
  const rendered: Record<(typeof MCP_SKILL_NAMES)[number], string | null> = {
    ork: renderMcpSkill(config),
    'ork-wayfinder': renderMcpWayfinderSkill(config),
    'ork-interview': renderMcpInterviewSkill(config),
    'ork-spec': renderMcpSpecSkill(config),
    'ork-tickets': renderMcpTicketsSkill(config),
    'ork-implement': renderMcpImplementSkill(config),
  };
  return Object.fromEntries(
    Object.entries(rendered).filter((entry): entry is [string, string] => entry[1] !== null),
  );
}
