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

export function renderTree(
  snapshot: GraphSnapshot,
  rootId: string | null,
  depth: number,
  maxDepth = Infinity,
): string[] {
  const byParent = new Map<string | null, NodeSnapshot[]>();
  const ids = new Set(snapshot.nodes.map((n) => n.fm.id));
  for (const node of snapshot.nodes) {
    const parent = node.fm.parent && ids.has(node.fm.parent) ? node.fm.parent : null;
    const list = byParent.get(parent) ?? [];
    list.push(node);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.fm.id.localeCompare(b.fm.id));

  const lines: string[] = [];
  const walk = (parent: string | null, indent: number) => {
    if (indent > maxDepth) return;
    for (const node of byParent.get(parent) ?? []) {
      lines.push(`${'  '.repeat(indent)}${nodeLine(node)}`);
      walk(node.fm.id, indent + 1);
    }
  };
  walk(rootId, depth);
  return lines;
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function fail(message: string, json: boolean, code = 'ORK_ERROR'): never {
  if (json) printJson({ error: { code, message } });
  else process.stderr.write(`ork: ${message}\n`);
  process.exit(1);
}
