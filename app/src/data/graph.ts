import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';

/**
 * The virtual parent of every top-level node. The canvas renders the whole
 * graph, so this is the root of the containment tree rather than a focus
 * target — focus is a camera position over that one tree.
 */
export const ROOT = 'root';

export function nodesById(snapshot: GraphSnapshot): Map<string, NodeSnapshot> {
  return new Map(snapshot.nodes.map((n) => [n.fm.id, n]));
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
