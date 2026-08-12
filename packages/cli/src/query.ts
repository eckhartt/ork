import type { GraphSnapshot, NodeSnapshot, NodeStatus } from '@ork/core';
import { walkTree } from './ui.js';

/**
 * Read-only graph queries the CLI answers client-side from one `snapshot()`.
 * Search, backlinks and the frontier need nothing the snapshot doesn't already
 * carry — bodies for the corpus, `fm.edges` for the inverse index, `derived`
 * for blocking — so none of them is a client op. When the graph outgrows a
 * whole-snapshot scan these promote to indexed core ops without the command
 * surface changing.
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

/**
 * Statuses a ticket counts as open in. This is deliberately the same test core
 * applies when it decides whether a `blocks` edge still blocks (Graph.blockers):
 * a node that can still block others is exactly a node that can still be
 * blocked, so `--blocked` and "blocked by" can never disagree about a node.
 */
const OPEN_STATUSES = new Set<NodeStatus>(['idea', 'active']);

export interface FrontierEntry {
  node: NodeSnapshot;
  /**
   * The node's open blockers, resolved for display. Always empty on the
   * frontier proper — an unblocked node has none by definition.
   */
  blockers: NodeSnapshot[];
}

export interface FrontierOptions {
  /** Widen from the map's direct children to its whole subtree. */
  tree?: boolean;
  /** Return the complement instead: open children that are blocked. */
  blocked?: boolean;
}

/**
 * Who holds a ticket, or null when nobody does. `ork meta <ref> claimed=`
 * deletes the key rather than storing an empty string, so absence is the
 * normal unclaimed shape — but a blank or whitespace value is treated as
 * unclaimed too, because a claim nobody can be named for is not a claim.
 */
export function claimant(node: NodeSnapshot): string | null {
  const value = node.fm.meta?.claimed;
  if (value === undefined || value === null) return null;
  const name = String(value).trim();
  return name === '' ? null : name;
}

/**
 * The frontier of a map: the children that are takeable right now — status
 * `idea`, no open blocker, unclaimed. `--blocked` asks the opposite question
 * ("what is waiting, and on what") and answers it over the same walk, so the
 * two views can never be built from different sets of children.
 *
 * The walk is structural and runs over the unfiltered snapshot: filtering
 * nodes out before walking would re-parent their children onto the root
 * (walkTree adopts orphans), which would quietly widen the answer. Status and
 * claim are judged per node instead.
 */
export function frontierOf(
  snapshot: GraphSnapshot,
  mapId: string,
  opts: FrontierOptions = {},
): FrontierEntry[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.fm.id, node]));
  const entries: FrontierEntry[] = [];
  for (const { node } of walkTree(snapshot, mapId, opts.tree ? Infinity : 0)) {
    const takeable =
      node.fm.status === 'idea' && !node.derived.blocked && claimant(node) === null;
    const waiting = OPEN_STATUSES.has(node.fm.status) && node.derived.blocked;
    if (opts.blocked ? !waiting : !takeable) continue;
    entries.push({
      node,
      blockers: node.derived.blockers
        .map((id) => byId.get(id))
        .filter((blocker): blocker is NodeSnapshot => !!blocker),
    });
  }
  return entries;
}
