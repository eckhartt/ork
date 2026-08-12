import { ROOT } from '../data/graph.js';
import { CONTAINER_PADDING, type XY } from './geometry.js';
import type { GraphTree } from './tree.js';

/**
 * One layout file for the whole graph, positions relative to the parent node —
 * the model decided in "Layout model: relative-to-parent coordinates, one tree".
 * The nested canvas and any focused view read the same numbers, so drill-in is
 * no longer a separate layout namespace that can drift or shadow.
 *
 * Field names still crib JSON Canvas (design doc §Data model), and unknown
 * fields — top-level and per-node — are carried through untouched on write.
 */
export const TREE_CANVAS_ID = 'tree';
export const LAYOUT_VERSION = 2;

export interface StoredNode extends XY {
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface TreeLayout {
  version?: number;
  nodes?: Record<string, StoredNode>;
  [key: string]: unknown;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The file comes off a git branch a human may have hand-edited, so a bad entry
 * is dropped rather than allowed to poison a position with NaN.
 */
export function sanitizeLayout(raw: unknown): TreeLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as TreeLayout;
  const nodes: Record<string, StoredNode> = {};
  const rawNodes = source.nodes;
  if (rawNodes && typeof rawNodes === 'object' && !Array.isArray(rawNodes)) {
    for (const [id, entry] of Object.entries(rawNodes)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const x = finite((entry as StoredNode).x);
      const y = finite((entry as StoredNode).y);
      if (x === null || y === null) continue;
      nodes[id] = { ...(entry as StoredNode), x, y };
    }
  }
  return { ...source, nodes };
}

export function positionsFromLayout(layout: TreeLayout | null): Map<string, XY> {
  const out = new Map<string, XY>();
  for (const [id, entry] of Object.entries(layout?.nodes ?? {})) {
    out.set(id, { x: entry.x, y: entry.y });
  }
  return out;
}

/**
 * What this build should do with a file it just read. A missing or unrecognised
 * version is not guessed at: it means the file predates the single-tree model,
 * so the legacy fold still has to run.
 *
 * A version from a later build is trusted rather than clobbered. x/y is the
 * stable core of the format and writes merge, so whatever that build added
 * survives the round trip untouched.
 */
export function layoutGeneration(layout: TreeLayout | null): 'current' | 'newer' | 'unmigrated' {
  const version = layout?.version;
  if (typeof version !== 'number') return 'unmigrated';
  if (version === LAYOUT_VERSION) return 'current';
  return version > LAYOUT_VERSION ? 'newer' : 'unmigrated';
}

/**
 * Merge, never replace. A wholesale write would delete the position of every
 * node not currently in the flow array — which, once subtrees can be collapsed,
 * is most of the graph — along with hand-authored sizes and unknown fields.
 * Keys are emitted sorted so the committed file does not churn with the order
 * the user happened to drag things in.
 */
export function mergePositions(
  base: TreeLayout | null,
  positions: ReadonlyMap<string, XY>,
): TreeLayout {
  const merged: Record<string, StoredNode> = { ...(base?.nodes ?? {}) };
  for (const [id, p] of positions) {
    merged[id] = { ...(merged[id] ?? {}), x: Math.round(p.x), y: Math.round(p.y) };
  }
  const nodes: Record<string, StoredNode> = {};
  for (const id of Object.keys(merged).sort()) nodes[id] = merged[id]!;
  return { ...(base ?? {}), version: LAYOUT_VERSION, nodes };
}

export function originFor(parentId: string): XY {
  return parentId === ROOT
    ? { x: 0, y: 0 }
    : { x: CONTAINER_PADDING.left, y: CONTAINER_PADDING.top };
}

export interface LegacyLayoutFile {
  /** The old per-focus canvas id: a node id, or ROOT for the top level. */
  canvasId: string;
  layout: TreeLayout | null;
}

/**
 * Fold the old per-focus files into the single tree.
 *
 * Each old file already held its focus node's children in that canvas's own
 * coordinate space, so the numbers are parent-local already: the fold is a
 * rigid translation per subtree onto the container's padding origin, which
 * preserves the arrangement exactly. Entries are kept only where the node is
 * still a child of that canvas, so a node reparented since the file was written
 * cannot arrive twice or land under the wrong container.
 */
export function migrateLegacyLayouts(
  tree: GraphTree,
  files: Iterable<LegacyLayoutFile>,
): TreeLayout {
  const nodes: Record<string, StoredNode> = {};
  const sorted = [...files].sort((a, b) => a.canvasId.localeCompare(b.canvasId));
  for (const { canvasId, layout } of sorted) {
    const children = tree.childrenOf.get(canvasId);
    if (!children || !layout?.nodes) continue;
    const kept: [string, StoredNode][] = [];
    for (const child of children) {
      const entry = layout.nodes[child.fm.id];
      if (entry) kept.push([child.fm.id, entry]);
    }
    if (kept.length === 0) continue;
    const origin = originFor(canvasId);
    const minX = Math.min(...kept.map(([, e]) => e.x));
    const minY = Math.min(...kept.map(([, e]) => e.y));
    for (const [id, entry] of kept) {
      nodes[id] = {
        ...entry,
        x: Math.round(entry.x - minX + origin.x),
        y: Math.round(entry.y - minY + origin.y),
      };
    }
  }
  return mergePositions({ nodes }, new Map());
}

/**
 * Absolute canvas coordinates for every node, walking parents-first. xyflow
 * keeps the nesting internally; this is for the things that reason in screen
 * space — camera fitting and layout bounds.
 */
export function absolutePositions(
  tree: GraphTree,
  positions: ReadonlyMap<string, XY>,
): Map<string, XY> {
  const abs = new Map<string, XY>();
  for (const node of tree.ordered) {
    const id = node.fm.id;
    const relative = positions.get(id) ?? { x: 0, y: 0 };
    const parent = tree.parentOf.get(id)!;
    const base = parent === ROOT ? { x: 0, y: 0 } : (abs.get(parent) ?? { x: 0, y: 0 });
    abs.set(id, { x: base.x + relative.x, y: base.y + relative.y });
  }
  return abs;
}

export function toRelative(absolute: XY, parentAbsolute: XY): XY {
  return { x: absolute.x - parentAbsolute.x, y: absolute.y - parentAbsolute.y };
}
