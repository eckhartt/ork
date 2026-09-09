import { EXIT_UNKNOWN, isUnknownOutcome, type GraphSnapshot, type NodeSnapshot } from '@ork/core';

/**
 * Output discipline: --json output and exit codes are a public API.
 *
 * Exit 0 = completed, 1 = every rejected or failed outcome and every usage
 * error, 3 = the two unknown classes — a mutation whose reply was lost, and a
 * navigation whose result never came (specification `01M21RJYQP`, decision 4).
 * The identifier, not the exit status, is the precise signal; the status is
 * what a shell script can branch on without parsing anything.
 *
 * JSON errors go to stdout as { "error": { "code", "message" } } so scripts
 * never parse prose.
 */

/**
 * `status` is the name the node carries, which is per type. `category` is the
 * name's fixed meaning and `archived` the separate visibility axis — both are
 * derived server-side and both are always present, so a consumer asking a
 * cross-type question ("everything unfinished", "what is hidden") never
 * re-implements the mapping or has to tell absent from false.
 */
export function nodeJson(node: NodeSnapshot, withBody = false): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: node.fm.id,
    type: node.fm.type,
    title: node.fm.title,
    status: node.fm.status,
    category: node.derived.category ?? null,
    archived: node.derived.archived,
    parent: node.fm.parent ?? null,
    edges: node.fm.edges ?? [],
    bindings: node.fm.bindings ?? {},
    meta: node.fm.meta ?? {},
    file: node.file,
    blocked: node.derived.blocked,
    superseded: node.derived.superseded,
    // Always present, `null` included: a key that appeared only sometimes
    // would make "never touched" indistinguishable from an older ork.
    lastActivity: node.derived.lastActivity,
  };
  if (node.derived.blocked) out.blockers = node.derived.blockers;
  if (node.derived.superseded) out.supersededBy = node.derived.supersededBy;
  if (withBody) {
    out.body = node.body;
    // Paired with the body it names: a caller that reads a body out of JSON is
    // the caller that will write one back, and it needs the version in the
    // same document rather than from a second read that could straddle
    // somebody else's commit (`01M21W85DD`).
    out.bodyVersion = node.bodyVersion;
  }
  return out;
}

export function shortId(id: string): string {
  return id.slice(0, 10).toLowerCase();
}

/**
 * Facts about a node that its own frontmatter line cannot show. Archived is
 * here rather than in the status column because it is no longer a status: the
 * column says what happened to the node, and this says whether you should be
 * seeing it — which, in a listing that had to be asked for (`--all`,
 * `--archived`), is the thing that distinguishes one row from the next.
 */
export function badge(node: NodeSnapshot): string {
  const parts: string[] = [];
  if (node.derived.archived) parts.push('📦 archived');
  if (node.derived.blocked) parts.push('⛔ blocked');
  if (node.derived.superseded) parts.push('↯ superseded');
  return parts.length ? `  [${parts.join(', ')}]` : '';
}

export function nodeLine(node: NodeSnapshot): string {
  const status = node.fm.status.padEnd(8);
  return `${shortId(node.fm.id)}  ${status} ${node.fm.type.padEnd(9)} ${node.fm.title}${badge(node)}`;
}

export interface TreeEntry {
  node: NodeSnapshot;
  /** Levels below the listing root; 0 for a direct child. */
  depth: number;
}

/**
 * The nodes a listing covers, in the order the tree prints them: direct
 * children first, sorted by id, each followed by its own subtree, cut off at
 * `maxDepth` (0 = direct children only).
 *
 * It is one function rather than one per output mode because the two modes
 * disagreeing about what a flag means is exactly the bug: `--tree --json`
 * returned direct children while `--tree` printed the whole subtree, so a
 * script reading the JSON silently saw nothing below the first level.
 *
 * A node whose parent is missing from the snapshot — filtered out, or never
 * loaded — is adopted as a root, so filters cannot hide a node behind a parent
 * they removed.
 */
export function walkTree(
  snapshot: GraphSnapshot,
  rootId: string | null,
  maxDepth = Infinity,
): TreeEntry[] {
  const byParent = new Map<string | null, NodeSnapshot[]>();
  const ids = new Set(snapshot.nodes.map((n) => n.fm.id));
  for (const node of snapshot.nodes) {
    const parent = node.fm.parent && ids.has(node.fm.parent) ? node.fm.parent : null;
    const list = byParent.get(parent) ?? [];
    list.push(node);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.fm.id.localeCompare(b.fm.id));

  const entries: TreeEntry[] = [];
  const walk = (parent: string | null, depth: number) => {
    if (depth > maxDepth) return;
    for (const node of byParent.get(parent) ?? []) {
      entries.push({ node, depth });
      walk(node.fm.id, depth + 1);
    }
  };
  walk(rootId, 0);
  return entries;
}

export function renderTree(
  snapshot: GraphSnapshot,
  rootId: string | null,
  indent: number,
  maxDepth = Infinity,
): string[] {
  return walkTree(snapshot, rootId, maxDepth).map(
    (entry) => `${'  '.repeat(indent + entry.depth)}${nodeLine(entry.node)}`,
  );
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function fail(message: string, json: boolean, code = 'ORK_ERROR'): never {
  if (json) printJson({ error: { code, message } });
  else process.stderr.write(`ork: ${message}\n`);
  // One rule, in one place: an unknown outcome is not a failure and must not
  // be reported as one. A script that branches on 1 would treat "it may have
  // committed" as "it did not", which is the mistake that produces duplicates.
  process.exit(isUnknownOutcome(code) ? EXIT_UNKNOWN : 1);
}
