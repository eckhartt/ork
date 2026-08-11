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
