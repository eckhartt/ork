/**
 * Seed content written to a fresh orchestrator branch by `init`.
 * After init the branch copy is authoritative; these are templates, not policy.
 */

/**
 * The data format this build writes, and the newest it can read.
 *
 * Format 2 was the taxonomy rework: per-type status vocabularies, and
 * `archived` as its own frontmatter key rather than a status.
 *
 * Format 3 is the shared-daemon cutover (`01M21RJYQP`, decision 9). It reserves
 * `claimToken` in node metadata, carries no legacy `claimed` label, and holds
 * no migrated presentation keys in `layout/` — the window's arrangement is
 * machine-local state now, not graph data. The bump exists for one direction,
 * as every bump before it did: a format-2 binary opening format-3 data would
 * read `claimToken` as an ordinary metadata key and hand a generic `ork meta`
 * the power to clear somebody's claim.
 */
export const MANIFEST_FORMAT = 3;

/**
 * The oldest format this build can still open.
 *
 * Equal to `MANIFEST_FORMAT`, and that equality is the cutover: a repository
 * below the floor is not refused outright any more, it opens
 * **migrate-required** and is told the command that converts it (specification
 * decision 2's repository-state table). A format above the ceiling is refused
 * with `ORK_GRAPH_FORMAT_UNSUPPORTED`, which has no remedy but a newer build.
 *
 * The stamp is never rewritten by an ordinary write — only a conversion
 * restamps it — so a branch stays where it is until somebody migrates it.
 */
export const MIN_MANIFEST_FORMAT = 3;

/**
 * The server-required graph format: the next unused manifest format at the
 * reviewed format-3 baseline (specification `01M44SZ5ZZ` §9, "Use the next
 * graph manifest format, format 4 at the reviewed format-3 baseline, with a
 * server-required authority capability, stable graph/service identity and no
 * secrets").
 *
 * Deliberately *not* `MANIFEST_FORMAT`: this build's local entrypoints still
 * write and read format 3, and a local store refuses a format-4 branch
 * (`ORK_SERVER_AUTHORITY_REQUIRED`) unless it was opened as that graph's
 * server authority. A build from before this constant classifies 4 as above
 * its ceiling and refuses it as unsupported, which is the other half of the
 * same fence.
 *
 * The stamp alone fences nothing that is already running: it neither stops an
 * open writer nor proves filesystem identity. Stopping, draining, routing and
 * retiring an old writer are separate, mandatory fences.
 */
export const SERVER_MANIFEST_FORMAT = 4;

/** The capability a format-4 manifest requires of whoever opens it. */
export const SERVER_AUTHORITY_CAPABILITY = 'server-authority';

/**
 * The taxonomy conversion's target, pinned forever at 2.
 *
 * "The existing format-1 to format-2 conversion remains an ordered earlier
 * conversion, never a reinterpretation of format 1 as 3" (decision 9). `ork
 * migrate` is that conversion and it stamps *this*, not `MANIFEST_FORMAT`: a
 * format-1 branch goes 1 → 2 → 3 through two tools, in that order, and a
 * constant that tracked the current format would silently make the first tool
 * claim to have done the second one's work.
 */
export const TAXONOMY_FORMAT = 2;

export const DEFAULT_CONFIG_YML = `# ork taxonomy v0 — behavioral contracts per node type.
#
# A type earns its place when something branches on it. Usually that is
# behavior — which bindings it may carry, whether a session gets a worktree,
# whether it freezes — but purpose alone is enough: 'bug' and 'feature' run
# identical machinery and exist apart so that "does this change the product, or
# restore it?" stays a question the graph can answer.
#
# Statuses have two layers. Each type declares its own status NAMES, in order,
# and every name maps to one of four fixed CATEGORIES:
#
#   todo | active | done | dropped
#
# Code branches on the category; people read the name. So a decision is
# 'proposed' where a feature is 'todo', a doc that is current is 'living'
# rather than 'done', and "everything unfinished" is still one question across
# all of them. The first name listed is where a new node of that type is born.
#
#   actionable: true        its todo-category nodes are takeable work — the
#                           frontier is exactly the unblocked, unclaimed,
#                           unarchived todo nodes of actionable types
#   freezeAtTerminal: true  edits are refused once the status reaches done or
#                           dropped; changing your mind is a new node plus a
#                           supersedes edge
edgeTypes:
  - relates
  - implements
  - supersedes
  - blocks

types:
  feature:
    statuses:
      - { name: todo,    category: todo }
      - { name: active,  category: active }
      - { name: done,    category: done }
      - { name: dropped, category: dropped }
    actionable: true
    bindings: [pr, branch]
    worktree: true
    session:
      prompt: feature.md
      closeTemplate: close.md
      permissionMode: acceptEdits
    traversal:
      implements: 0.8
      relates: 0.5
      blocks: 0.9
    contextWeight: 0.7
    chips: [claimed, ticket]

  bug:
    # Feature's machinery exactly. The distinction is the filing predicate —
    # does this change the product, or restore behavior it was meant to have?
    # Kept apart so the bug-to-feature ratio is a query rather than archaeology.
    statuses:
      - { name: todo,    category: todo }
      - { name: active,  category: active }
      - { name: done,    category: done }
      - { name: dropped, category: dropped }
    actionable: true
    bindings: [pr, branch]
    worktree: true
    session:
      prompt: feature.md
      closeTemplate: close.md
      permissionMode: acceptEdits
    traversal:
      implements: 0.8
      relates: 0.5
      blocks: 0.9
    contextWeight: 0.7
    chips: [claimed, ticket]

  spike:
    # Throwaway investigation code: a branch and a worktree, deliberately no PR
    # binding. The output is knowledge written back into the node; the code is
    # expected to be discarded.
    statuses:
      - { name: todo,    category: todo }
      - { name: active,  category: active }
      - { name: done,    category: done }
      - { name: dropped, category: dropped }
    actionable: true
    bindings: [branch]
    worktree: true
    session:
      prompt: spike.md
      closeTemplate: close.md
      permissionMode: acceptEdits
    traversal:
      relates: 0.7
      implements: 0.5
    contextWeight: 0.6
    chips: [claimed, ticket]

  doc:
    # Document words, not work words. 'living' is a document that is current and
    # stays editable — it ends by being superseded, never by being finished.
    # 'filed' is a finished record. Both are done-category, so "everything
    # unfinished" reads them correctly without knowing either name.
    statuses:
      - { name: planned, category: todo }
      - { name: draft,   category: active }
      - { name: living,  category: done }
      - { name: filed,   category: done }
      - { name: retired, category: dropped }
    traversal:
      relates: 0.6
      supersedes: 0.4
    contextWeight: 0.6

  research:
    # Read-only envelope, no worktree, bindings.pr invalid.
    # Done means findings written back into the node body.
    # Not actionable: findings are not a ticket somebody takes.
    statuses:
      - { name: todo,    category: todo }
      - { name: active,  category: active }
      - { name: done,    category: done }
      - { name: dropped, category: dropped }
    worktree: false
    session:
      prompt: research.md
      closeTemplate: close.md
      permissionMode: readOnly
    traversal:
      relates: 0.7
    contextWeight: 0.9

  session:
    # App-generated close-out records; never human-authored. Born terminal: a
    # record of something that already happened has no earlier state to be in,
    # so 'closed' is the only status it can hold. Hidden from default listings
    # everywhere — the canvas starts with the session filter engaged, ork ls
    # leaves them out until asked — because a record accumulates one per
    # session and drowns the plan it annotates. One click or one flag reveals.
    statuses:
      - { name: closed, category: done }
    humanAuthored: false
    hiddenByDefault: true
    contextWeight: 0.4

  diagram:
    # A self-contained HTML+SVG document, not markdown. The app renders the
    # body visually in a sandboxed iframe (scripts inert) instead of parsing
    # it. Document words like doc, minus the planning tail: a diagram is born
    # being drawn, stays current, and ends retired.
    statuses:
      - { name: draft,   category: active }
      - { name: current, category: done }
      - { name: retired, category: dropped }
    traversal:
      relates: 0.6
    contextWeight: 0.5

  group:
    # Scope, not work. Not actionable: you take a group's children, never the
    # group.
    statuses:
      - { name: todo,    category: todo }
      - { name: active,  category: active }
      - { name: done,    category: done }
      - { name: dropped, category: dropped }
    contextWeight: 0.2

  decision:
    # Ruling words. Freezes at both terminal categories — a ruled decision and a
    # moot one are equally settled — so changing your mind is a new decision
    # with a supersedes edge. Accepted decisions in lineage are mandatory
    # context.
    statuses:
      - { name: proposed, category: todo }
      - { name: deciding, category: active }
      - { name: ruled,    category: done }
      - { name: moot,     category: dropped }
    actionable: true
    freezeAtTerminal: true
    mandatoryContext: true
    contextWeight: 1.0
    chips: [ticket, claimed, hitl]
    traversal:
      supersedes: 1.0
`;

export const DEFAULT_PROMPTS: Record<string, string> = {
  'feature.md': `You are a worker session for the feature below. You are working in a
dedicated git worktree on branch {{branch}}.

# Feature

{{title}}

{{body}}

# Context

{{context}}

# Rules

- Stay inside this worktree; commit your work with clear messages.
- When done, run \`ork session close\` and fill in the summary template.
- If blocked, say exactly what is missing and stop.
`,
  'spike.md': `You are a spike session. You are working in a dedicated git
worktree on branch {{branch}}, and the code you write there is expected to be
thrown away.

# Spike

{{title}}

{{body}}

# Context

{{context}}

# Rules

- Answer the question by building the smallest thing that answers it. Cut every
  corner that does not change the answer.
- The deliverable is knowledge, not code: write what you learned back into the
  node with \`ork node body {{id}} --stdin\` — the numbers you measured, the
  approach that worked, the ones that did not and why.
- Name what would have to be built properly if this is taken forward. There is
  no PR binding on a spike; nothing here ships as it stands.
- If the answer arrives early, stop early and say so.
- Close with \`ork session close\`.
`,
  'research.md': `You are a read-only research session. You may read anything, execute
nothing destructive, and write only your findings.

# Question

{{title}}

{{body}}

# Context

{{context}}

# Rules

- Done means findings written back into the node body via
  \`ork node body {{id}} --stdin\`.
- Cite files and sources precisely.
- Close with \`ork session close\`.
`,
  'wayfinder-map.md': `## Destination

<!-- What reaching the end of this map looks like: the spec, the decision, or
     the change this effort is finding its way to. One or two lines. Named
     first, because it fixes the scope every later ticket is judged against. -->

## Notes

<!-- Domain, standing preferences, skills every session on this map should
     consult — what a session needs before it can judge a ticket. -->

## Not yet specified

<!-- The fog: in-scope questions you can see coming but cannot phrase sharply
     yet. If you can state the question now it is a ticket instead, even if it
     is blocked. Clear each patch from here as it graduates into tickets. -->

## Out of scope

<!-- Work consciously ruled past the destination. One line each: the gist, why
     it is out, and the ticket's short id and title if it had one. Ruling one
     out is both acts — the dropped-category status says what was decided, then
     archiving puts it away — so the verdict survives being hidden.
     Never graduates — redrawing the destination starts a fresh map. -->

<!-- There is deliberately no "Decisions so far" section. The listing of this
     map's done children is the index and each resolved ticket's frozen body is
     the detail, so a list here would be a second copy of both, free to drift
     the moment someone updates one and not the other. -->
`,
  'close.md': `# Session close-out

## What changed

-

## Decisions made

-

## Open questions

-

## Links

- Commits:
- PR:
`,
};
