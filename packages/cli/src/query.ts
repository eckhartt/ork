import type { GraphSnapshot, NodeSnapshot } from '@ork/core';

/**
 * Read-only graph queries the CLI answers client-side from one `snapshot()`.
 * Search and backlinks need nothing the snapshot doesn't already carry —
 * bodies for the corpus, `fm.edges` for the inverse index — so neither is a
 * client op. When the graph outgrows a whole-snapshot scan these promote to
 * indexed core ops without the command surface changing.
 */

export type MatchField = 'title' | 'body';

export interface SearchHit {
  node: NodeSnapshot;
  matched: MatchField[];
  /** Text around the first body match; null when only the title matched. */
  excerpt: string | null;
}

export interface Backlink {
  node: NodeSnapshot;
  edgeType: string;
}

const EXCERPT_PAD = 48;

function excerptAround(body: string, at: number, length: number): string {
  const start = Math.max(0, at - EXCERPT_PAD);
  const end = Math.min(body.length, at + length + EXCERPT_PAD);
  const slice = body.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${slice}${end < body.length ? '…' : ''}`;
}

/** Case-insensitive substring match over title and body, in snapshot order. */
export function searchNodes(snapshot: GraphSnapshot, query: string): SearchHit[] {
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (const node of snapshot.nodes) {
    const matched: MatchField[] = [];
    if (node.fm.title.toLowerCase().includes(needle)) matched.push('title');
    const at = node.body.toLowerCase().indexOf(needle);
    if (at !== -1) matched.push('body');
    if (matched.length === 0) continue;
    hits.push({
      node,
      matched,
      excerpt: at === -1 ? null : excerptAround(node.body, at, needle.length),
    });
  }
  return hits;
}

/**
 * Every edge pointing AT `id`, one entry per edge — a node linking twice with
 * two types appears twice. Status is reported, never filtered: an archived
 * node that supersedes this one is exactly what the caller asked for.
 */
export function backlinksOf(snapshot: GraphSnapshot, id: string): Backlink[] {
  const links: Backlink[] = [];
  for (const node of snapshot.nodes) {
    for (const edge of node.fm.edges ?? []) {
      if (edge.to === id) links.push({ node, edgeType: edge.type });
    }
  }
  return links;
}
