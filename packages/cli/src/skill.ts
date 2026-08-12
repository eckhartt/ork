import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NODE_STATUSES, type OrkConfig, type TypeRule } from '@ork/core';

/**
 * `ork write-skill` installs the tool's skill file into per-agent skill
 * directories (gh-issue-sync convention). CLI-first is the worker-facing
 * contract: a skill costs nothing until invoked, unlike MCP schemas.
 *
 * The taxonomy is rendered from the live config rather than spelled out
 * here: a second copy of the type and edge lists drifts the moment
 * config.yml changes, and the skill is what agent sessions believe.
 * Everything is composed by interpolation — no placeholder substitution,
 * so config values can never be read as replacement patterns.
 */

/** Only the rules that change what an agent should do with a type. */
function typeNotes(rule: TypeRule): string {
  const notes: string[] = [];
  if (rule.humanAuthored === false) notes.push('app-generated; never create by hand');
  if (rule.freezeAtDone) notes.push('frozen once done');
  if (rule.bindings?.length) notes.push(`bindings: ${rule.bindings.join(', ')}`);
  if (rule.worktree) notes.push('gets a git worktree');
  if (rule.session?.permissionMode === 'readOnly') notes.push('read-only sessions');
  return notes.length ? ` — ${notes.join('; ')}` : '';
}

export function renderSkill(config: OrkConfig): string {
  const types = Object.entries(config.types);
  const authorable = types.filter(([, rule]) => rule.humanAuthored !== false).map(([name]) => name);
  const frozen = types.filter(([, rule]) => rule.freezeAtDone).map(([name]) => name);
  const list = (names: string[]): string => names.map((name) => `\`${name}\``).join(' | ');

  const rules = [
    ...(config.edgeTypes.includes('blocks')
      ? ['- `blocked` is derived from incoming `blocks` edges — never set it.']
      : []),
    ...(frozen.length && config.edgeTypes.includes('supersedes')
      ? [
          `- Done ${list(frozen)} nodes are frozen. Record a change of mind as a new\n  node with a \`supersedes\` edge to the old one.`,
        ]
      : []),
    '- There is no delete. `ork archive <ref>` is the only removal.',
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

${types.map(([name, rule]) => `- \`${name}\`${typeNotes(rule)}`).join('\n')}

Edge types: ${list(config.edgeTypes)}
Statuses: ${list([...NODE_STATUSES])}

## Reading context

\`\`\`sh
ork ls                     # roots of the graph
ork ls <ref> --tree        # subtree under a node
ork show <ref> --body      # one node with its markdown body
ork search <query>         # substring match over titles and bodies
ork backlinks <ref>        # every node whose edges point AT this one
ork export                 # the whole graph as one JSON document
ork log <ref>              # git history of a node
\`\`\`

## Recording work

\`\`\`sh
ork create <type> "Title" --parent <ref> --body-stdin   # types: ${authorable.join('|')}
ork body <ref> --stdin      # replace a node body (research findings go here)
ork status <ref> done       # ${NODE_STATUSES.join(' | ')}
ork edge add <ref> <type> <target>   # ${config.edgeTypes.join('|')}
ork bind <ref> --pr 142 --branch feat/x
\`\`\`

Notes:
${rules.join('\n')}

## Closing a session (required)

Before you finish, write a close-out summary. Blank summaries are refused:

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

export interface WriteSkillResult {
  written: string[];
}

export async function writeSkill(dirs: string[], skill: string): Promise<WriteSkillResult> {
  const written: string[] = [];
  for (const dir of dirs) {
    const target = join(dir, 'ork');
    await mkdir(target, { recursive: true });
    const file = join(target, 'SKILL.md');
    await writeFile(file, skill);
    written.push(file);
  }
  return { written };
}

export function defaultSkillDirs(repoRoot: string): string[] {
  return [join(homedir(), '.claude', 'skills'), join(repoRoot, '.claude', 'skills')];
}
