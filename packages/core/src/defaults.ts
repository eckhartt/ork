/**
 * Seed content written to a fresh orchestrator branch by `init`.
 * After init the branch copy is authoritative; these are templates, not policy.
 */

export const MANIFEST_FORMAT = 1;

export const DEFAULT_CONFIG_YML = `# ork taxonomy v0 — behavioral contracts per node type.
# A type exists only when the app or an agent branches on it.
edgeTypes:
  - relates
  - implements
  - supersedes
  - blocks

types:
  feature:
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

  doc:
    traversal:
      relates: 0.6
      supersedes: 0.4
    contextWeight: 0.6

  research:
    # Read-only envelope, no worktree, bindings.pr invalid.
    # Done means findings written back into the node body.
    worktree: false
    session:
      prompt: research.md
      closeTemplate: close.md
      permissionMode: readOnly
    traversal:
      relates: 0.7
    contextWeight: 0.9

  session:
    # App-generated close-out records; never human-authored.
    humanAuthored: false
    contextWeight: 0.4

  group:
    contextWeight: 0.2

  decision:
    # Body freezes at done; changing your mind is a new decision with a
    # supersedes edge. Accepted decisions in lineage are mandatory context.
    freezeAtDone: true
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
     it is out, and the archived ticket's short id and title if it had one.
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
