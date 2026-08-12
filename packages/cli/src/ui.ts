import type { GraphSnapshot, NodeSnapshot } from '@ork/core';

/**
 * Output discipline: --json output and exit codes are a public API.
 * Exit 0 = success, 1 = any failure. JSON errors go to stdout as
 * { "error": { "code", "message" } } so scripts never parse prose.
 */

export function nodeJson(node: NodeSnapshot, withBody = false): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: node.fm.id,
    type: node.fm.type,
    title: node.fm.title,
    status: node.fm.status,
    parent: node.fm.parent ?? null,
    edges: node.fm.edges ?? [],
    bindings: node.fm.bindings ?? {},
    meta: node.fm.meta ?? {},
    file: node.file,
    blocked: node.derived.blocked,
    superseded: node.derived.superseded,
  };
  if (node.derived.blocked) out.blockers = node.derived.blockers;
  if (node.derived.superseded) out.supersededBy = node.derived.supersededBy;
  if (withBody) out.body = node.body;
  return out;
}

export function shortId(id: string): string {
  return id.slice(0, 10).toLowerCase();
}

export function badge(node: NodeSnapshot): string {
  const parts: string[] = [];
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
  process.exit(1);
}
