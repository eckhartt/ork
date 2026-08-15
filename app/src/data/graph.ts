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

/**
 * The short id — the first eight characters of the ULID, lowercased.
 *
 * The form every surface in this project already shows: the CLI's listings,
 * the activity feed's trailing column, and the prose people paste into commit
 * messages and tickets. One definition, because a second one that disagreed by
 * a character would produce refs nothing could look up.
 */
export function shortId(id: string): string {
  return id.slice(0, 8).toLowerCase();
}

/**
 * A node named the way a human names one: `title (shortid)`.
 *
 * This is the ref the project's own writing convention asks for — enough title
 * to know what is meant, enough id to find it — and it is what `copy ref` puts
 * on the clipboard. A bare id would be the other half of the same thing and
 * was ruled out: an id with no title is illegible in the place it gets pasted.
 */
export function nodeRef(node: { fm: { id: string; title: string } }): string {
  return `${node.fm.title} (${shortId(node.fm.id)})`;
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
