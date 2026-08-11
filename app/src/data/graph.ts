import type { GraphSnapshot, NodeSnapshot } from '@ork/core';

/** The canvas is a lens: it renders the children of the focused node. */
export const ROOT = 'root';

export function nodesById(snapshot: GraphSnapshot): Map<string, NodeSnapshot> {
  return new Map(snapshot.nodes.map((n) => [n.fm.id, n]));
}

export function childrenOf(snapshot: GraphSnapshot, focusId: string): NodeSnapshot[] {
  const ids = new Set(snapshot.nodes.map((n) => n.fm.id));
  const list = snapshot.nodes.filter((n) =>
    focusId === ROOT
      ? !n.fm.parent || !ids.has(n.fm.parent)
      : n.fm.parent === focusId,
  );
  return list.sort((a, b) => a.fm.id.localeCompare(b.fm.id));
}

export function childCounts(snapshot: GraphSnapshot): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of snapshot.nodes) {
    if (!node.fm.parent) continue;
    counts.set(node.fm.parent, (counts.get(node.fm.parent) ?? 0) + 1);
  }
  return counts;
}

/** Breadcrumb path root→focus. Empty for the virtual root. */
export function lineage(snapshot: GraphSnapshot, focusId: string): NodeSnapshot[] {
  if (focusId === ROOT) return [];
  const byId = nodesById(snapshot);
  const path: NodeSnapshot[] = [];
  const seen = new Set<string>();
  let current = byId.get(focusId);
  while (current && !seen.has(current.fm.id)) {
    path.unshift(current);
    seen.add(current.fm.id);
    current = current.fm.parent ? byId.get(current.fm.parent) : undefined;
  }
  return path;
}
