import {
  isClaimed,
  isInPlay,
  isTakeable,
  type GraphSnapshot,
  type NodeSnapshot,
  type NodeStatusFacts,
  type OrkConfig,
} from '@ork/core';
import { walkTree } from './ui.js';

/**
 * Read-only graph queries the CLI answers client-side from one `snapshot()`.
 * Search, backlinks and the frontier need nothing the snapshot doesn't already
 * carry — bodies for the corpus, `fm.edges` for the inverse index, `derived`
 * for blocking, plus the config the shared status predicates read against — so
 * none of them is a client op. When the graph outgrows a whole-snapshot scan
 * these promote to indexed core ops without the command surface changing.
 */

export type MatchField = 'title' | 'body' | 'id';

export interface SearchHit {
  node: NodeSnapshot;
  matched: MatchField[];
  /** Text around the first body match; null when the body did not match. */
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

/**
 * Case-insensitive substring match over title, body and id, in snapshot order.
 *
 * The id is a match field because it is the handle people already have: a ULID
 * pasted out of a log, a session close-out or another ticket is the one string
 * a reader is certain of, and a search that could not find it sent them back to
 * guessing the title. A substring rather than the resolution `ork show <ref>`
 * does — two nodes sharing a prefix both match, which is the question search
 * asks — so a lowercased prefix hits the same way `ork show` accepts one.
 */
export function searchNodes(snapshot: GraphSnapshot, query: string): SearchHit[] {
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (const node of snapshot.nodes) {
    const matched: MatchField[] = [];
    if (node.fm.title.toLowerCase().includes(needle)) matched.push('title');
    const at = node.body.toLowerCase().indexOf(needle);
    if (at !== -1) matched.push('body');
    // Ids are Crockford base32 and stored upper-case, so this is where a
    // lowercased paste is folded to meet the needle.
    if (node.fm.id.toLowerCase().includes(needle)) matched.push('id');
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

/** The status facts the shared predicates take, read off one snapshot node. */
function factsOf(node: NodeSnapshot): NodeStatusFacts {
  // `derived.archived` is the snapshot's own answer on either data format —
  // the flag on migrated nodes, the legacy status on nodes that predate it —
  // so the CLI never re-derives the axis it is filtering on.
  return { type: node.fm.type, status: node.fm.status, archived: node.derived.archived };
}

/**
 * The frontier of a map: the children core's `isTakeable` accepts — an
 * actionable type at a `todo` status, unblocked, unclaimed and unarchived —
 * scoped to the map. This composes that predicate rather than restating its
 * conditions: the CLI and the canvas disagreeing about the frontier was the
 * fault the shared function exists to close, and a local copy here would
 * reopen it on the first vocabulary change.
 *
 * `--blocked` asks the opposite question ("what is waiting, and on what") and
 * answers it over the same walk from core's `isInPlay` — the same test core
 * applies when deciding whether a `blocks` edge still blocks, so "blocked by"
 * and `--blocked` can never disagree about a node.
 *
 * The walk is structural and runs over the unfiltered snapshot: filtering
 * nodes out before walking would re-parent their children onto the root
 * (walkTree adopts orphans), which would quietly widen the answer. Takeability
 * is judged per node instead.
 */
export function frontierOf(
  snapshot: GraphSnapshot,
  mapId: string,
  config: OrkConfig,
  opts: FrontierOptions = {},
): FrontierEntry[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.fm.id, node]));
  const entries: FrontierEntry[] = [];
  for (const { node } of walkTree(snapshot, mapId, opts.tree ? Infinity : 0)) {
    const facts = factsOf(node);
    const takeable = isTakeable(
      { ...facts, blocked: node.derived.blocked, claimed: isClaimed(node.fm.meta) },
      config,
    );
    const waiting = isInPlay(facts, config) && node.derived.blocked;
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
