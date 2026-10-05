/**
 * The query results as they go on the wire — and as the CLI prints them with
 * `--json` (specification `01M44SZ5ZZ`, Implementation Decisions §4).
 *
 * One projection per query read, built from the shared adapter's output
 * (`query.ts`), so the service answering `search` from its immutable committed
 * snapshot and `ork search --json` answering from the snapshot it fetched print
 * the same document, key for key and in the same key order. The CLI's local
 * commands call these; the service calls them; neither restates them.
 *
 * Imports only browser-safe siblings; it sits in the `@ork/core/remote` closure.
 */

import type { OrkConfig } from '../config.js';
import type { GraphSnapshot, NodeSnapshot } from '../snapshot.js';
import type { ParseProblem } from '../types.js';
import { nodeJson, type Backlink, type FrontierEntry, type SearchHit } from './query.js';
import { nodeVersions, type NodeVersions } from './versions.js';

/** `ork search --json`: the query as given, the count, and each hit with what it matched. */
export function searchResult(
  query: string,
  hits: readonly SearchHit[],
): { query: string; count: number; results: Record<string, unknown>[] } {
  return {
    query,
    count: hits.length,
    results: hits.map((hit) => ({ ...nodeJson(hit.node), matched: hit.matched, excerpt: hit.excerpt })),
  };
}

/** `ork backlinks --json`: one entry per incoming edge, its type first. */
export function backlinksResult(
  id: string,
  links: readonly Backlink[],
): { id: string; count: number; backlinks: Record<string, unknown>[] } {
  return {
    id,
    count: links.length,
    backlinks: links.map((link) => ({ edgeType: link.edgeType, ...nodeJson(link.node) })),
  };
}

/**
 * `ork frontier --json`: the map the walk ran under (null for the roots, which
 * only a remote query can ask for — the CLI always names a map), the mode, and
 * the nodes in walk order.
 */
export function frontierResult(
  map: string | null,
  mode: 'frontier' | 'blocked',
  entries: readonly FrontierEntry[],
): { map: string | null; mode: 'frontier' | 'blocked'; count: number; nodes: Record<string, unknown>[] } {
  return { map, mode, count: entries.length, nodes: entries.map((entry) => nodeJson(entry.node)) };
}

/** The `ork export` document format number. */
export const EXPORT_FORMAT = 1;

/**
 * The remote `export`: the whole graph as one document — configuration, every
 * node with its body and every loader problem — complete and unfiltered.
 *
 * The CLI's local `ork export` carries the same `format`, `config`, `nodes`
 * and `problems` beside `branch`, `repoRoot` and `dataDir`; those three name a
 * checkout on the machine that ran it, and a service never answers with a
 * server path, so the remote document has no counterpart for them.
 */
export function exportResult(
  config: OrkConfig,
  snapshot: GraphSnapshot,
): { format: number; config: OrkConfig; nodes: Record<string, unknown>[]; problems: ParseProblem[] } {
  return {
    format: EXPORT_FORMAT,
    config,
    nodes: snapshot.nodes.map((node) => nodeJson(node, true)),
    problems: snapshot.problems,
  };
}

/** One node of a remote `snapshot`: the snapshot node exactly, plus every structural version token it carries. */
export type VersionedNodeSnapshot = NodeSnapshot & { versions: NodeVersions };

/**
 * The remote `snapshot`: every node and every loader problem, complete and
 * unfiltered. Each node is the `GraphSnapshot` node a local client holds —
 * so the shared adapter answers list/search/backlinks/frontier from it
 * unchanged — with its version tokens beside it.
 */
export function snapshotResult(snapshot: GraphSnapshot): { nodes: VersionedNodeSnapshot[]; problems: ParseProblem[] } {
  return {
    nodes: snapshot.nodes.map((node) => ({ ...node, versions: nodeVersions(node.fm) })),
    problems: snapshot.problems,
  };
}
