import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * `ork write-skill` installs the tool's skill file into per-agent skill
 * directories (gh-issue-sync convention). CLI-first is the worker-facing
 * contract: a skill costs nothing until invoked, unlike MCP schemas.
 */

export const SKILL_MD = `---
name: ork
description: Read and update the ork context graph — the plan/spec/feature nodes for this repository — via the ork CLI. Use when you need task context, want to record findings or decisions, create or link nodes, or close out a work session.
---

# ork — context graph CLI

The repository's plan lives as markdown nodes on the \`orchestrator\` git
branch. The \`ork\` CLI is how sessions read context and record results.
Every command accepts \`--json\` for machine-readable output; errors exit 1
(JSON errors print \`{"error":{"code","message"}}\`).

Node refs: full ULID, unique ULID prefix, or a filename slug fragment.

## Reading context

\`\`\`sh
ork ls                     # roots of the graph
ork ls <ref> --tree        # subtree under a node
ork show <ref> --body      # one node with its markdown body
ork log <ref>              # git history of a node
\`\`\`

## Recording work

\`\`\`sh
ork create <type> "Title" --parent <ref> --body-stdin   # types: feature|doc|research|session|group|decision
ork body <ref> --stdin      # replace a node body (research findings go here)
ork status <ref> done       # idea | active | done | archived
ork edge add <ref> <type> <target>   # relates|implements|supersedes|blocks
ork bind <ref> --pr 142 --branch feat/x
\`\`\`

Notes:
- \`blocked\` is derived from incoming \`blocks\` edges — never set it.
- Done decisions are frozen; record a change of mind as a new decision
  with a \`supersedes\` edge to the old one.
- There is no delete. \`ork archive <ref>\` is the only removal.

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

export interface WriteSkillResult {
  written: string[];
}

export async function writeSkill(dirs: string[]): Promise<WriteSkillResult> {
  const written: string[] = [];
  for (const dir of dirs) {
    const target = join(dir, 'ork');
    await mkdir(target, { recursive: true });
    const file = join(target, 'SKILL.md');
    await writeFile(file, SKILL_MD);
    written.push(file);
  }
  return { written };
}

export function defaultSkillDirs(repoRoot: string): string[] {
  return [join(homedir(), '.claude', 'skills'), join(repoRoot, '.claude', 'skills')];
}
