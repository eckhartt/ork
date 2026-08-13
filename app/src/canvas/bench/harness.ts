import type { GraphSnapshot } from '@ork/core/types';
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { buildElkGraph, collectPositions, type LayoutTuning } from '../autoLayout.js';
import { absolutePositionsOf, composeEdges, composeNodes, sizesOf } from '../compose.js';
import { containmentBreaks } from '../fixture.js';
import { boundsOf, type Size, type XY } from '../geometry.js';
import { ROOT } from '../../data/graph.js';
import { buildTree, descendantStatusCounts, resolveVisibility } from '../tree.js';
import { buildTreeElkGraph, type TreeTuning } from '../treeLayout.js';
import type { TreeDirection } from '../viewMode.js';

/**
 * The measurement side of the gate. Everything here runs the same builder the
 * app runs, through `elk.bundled.js` under node rather than ELK's web worker —
 * the worker entry claims `self.onmessage` at load and cannot be driven from
 * node without wrapping it, which is the one thing we have promised never to
 * do. Same engine, same options, same graph; what the worker adds is a fixed
 * postMessage cost on a graph whose size barely differs between the arms being
 * compared, so it cancels out of every number below.
 */

export interface LayoutRun {
  /** Median wall-clock of the ELK call itself, across repeats. */
  layoutMs: number;
  /** Median wall-clock of building the ELK input — pure, main-thread work. */
  buildMs: number;
  /** Absolute canvas coordinates, which is what a reader actually sees move. */
  absolute: Map<string, XY>;
  /** Empty means every nested node is drawn inside the box of its parent. */
  breaks: string[];
  nodeCount: number;
  /** Relation edges that reached ELK — the ones with a say in the layout. */
  elkEdgeCount: number;
  /** Deepest nesting ELK was handed. */
  depth: number;
  /**
   * The whole drawing's bounding box. Packing options trade churn against this:
   * a layout that never repacks can also be one nobody can navigate because it
   * is a mile wide.
   */
  extent: Size;
  /**
   * Containers whose ELK box and drawn box disagree, and by how much. The
   * canvas derives container sizes from what they hold rather than reading
   * ELK's; the two agree today, and a mode where they stop agreeing is one
   * where ELK spaces siblings to an outline nobody draws and the containers
   * overlap by exactly the difference. `breaks` cannot see this — the derived
   * box grows to fit whatever it was given, so it is always self-consistent.
   */
  boxMismatch: { count: number; worst: number };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

export function countElkEdges(graph: ElkNode): number {
  let total = graph.edges?.length ?? 0;
  for (const child of graph.children ?? []) total += countElkEdges(child);
  return total;
}

/** Every box ELK sized, by id — the other half of the size agreement. */
export function collectBoxes(laid: ElkNode): Map<string, Size> {
  const out = new Map<string, Size>();
  const walk = (node: ElkNode) => {
    for (const child of node.children ?? []) {
      if (typeof child.width === 'number' && typeof child.height === 'number') {
        out.set(child.id, { width: child.width, height: child.height });
      }
      walk(child);
    }
  };
  walk(laid);
  return out;
}

export function elkDepth(graph: ElkNode): number {
  let deepest = 0;
  for (const child of graph.children ?? []) deepest = Math.max(deepest, elkDepth(child) + 1);
  return deepest;
}

export interface RunOptions {
  tuning?: Partial<LayoutTuning>;
  collapsed?: ReadonlySet<string>;
  /** Timing is the noisy part; the median of a few runs is the honest number. */
  repeats?: number;
}

export async function layoutOnce(
  snapshot: GraphSnapshot,
  options: RunOptions = {},
): Promise<LayoutRun> {
  const { tuning, collapsed = new Set<string>(), repeats = 3 } = options;
  const tree = buildTree(snapshot);
  const { visible, representative } = resolveVisibility(tree, collapsed);
  const edges = composeEdges(snapshot, representative);

  const buildTimes: number[] = [];
  const layoutTimes: number[] = [];
  let laid: ElkNode | null = null;
  let input: ElkNode | null = null;
  for (let i = 0; i < repeats; i += 1) {
    const t0 = performance.now();
    input = buildElkGraph({ tree, visible, collapsed, edges, tuning });
    const t1 = performance.now();
    // ELK writes coordinates onto the graph it is given, so each repeat gets
    // its own copy — a second run over an already-laid-out graph is a
    // different problem and would time as one.
    laid = (await new ELK().layout(structuredClone(input))) as ElkNode;
    layoutTimes.push(performance.now() - t1);
    buildTimes.push(t1 - t0);
  }

  const positions = new Map(Object.entries(collectPositions(laid!)));
  const nodes = composeNodes({
    tree,
    visible,
    collapsed,
    counts: descendantStatusCounts(tree),
    positions,
    selectedId: null,
  });

  const absolute = absolutePositionsOf(nodes);
  const sizes = sizesOf(nodes);
  const bounds = boundsOf(nodes.map((n) => ({ ...absolute.get(n.id)!, ...sizes.get(n.id)! })));

  const boxes = collectBoxes(laid!);
  let mismatched = 0;
  let worst = 0;
  for (const node of nodes) {
    if (node.type !== 'orkGroup') continue;
    const elkBox = boxes.get(node.id);
    const drawn = sizes.get(node.id)!;
    if (!elkBox) continue;
    const delta = Math.max(
      Math.abs(elkBox.width - drawn.width),
      Math.abs(elkBox.height - drawn.height),
    );
    if (delta > 0.5) {
      mismatched += 1;
      worst = Math.max(worst, delta);
    }
  }

  return {
    layoutMs: median(layoutTimes),
    buildMs: median(buildTimes),
    absolute,
    breaks: containmentBreaks(nodes),
    nodeCount: nodes.length,
    elkEdgeCount: countElkEdges(input!),
    depth: elkDepth(input!),
    extent: bounds ? { width: bounds.width, height: bounds.height } : { width: 0, height: 0 },
    boxMismatch: { count: mismatched, worst },
  };
}

export interface TreeRunOptions {
  direction?: TreeDirection;
  collapsed?: ReadonlySet<string>;
  tuning?: Partial<TreeTuning>;
  repeats?: number;
}

/** Every edge id ELK was handed, at any depth. */
export function elkEdgeIds(graph: ElkNode): string[] {
  const out = (graph.edges ?? []).map((edge) => edge.id!);
  for (const child of graph.children ?? []) out.push(...elkEdgeIds(child));
  return out;
}

/**
 * The same measurement, on the flat drawing.
 *
 * Reported in the same shape as the nested run so the two sit in one table,
 * and two of the columns mean something slightly different here, both because
 * flat mode has no containers: `depth` is 1 rather than the nesting, and
 * `elkEdges` counts the parent/child edges that *are* the structure rather
 * than the relations that got a say in the placement — there are none of
 * those, by construction, and the benchmark asserts it.
 *
 * `breaks` and `boxMismatch` are empty for a reason rather than by luck.
 * Nothing carries a `parentId` and nothing is a group, so there is no
 * containment to break and no container box to disagree about — which is
 * exactly the claim the mode makes about its own cost.
 */
export async function layoutTreeOnce(
  snapshot: GraphSnapshot,
  options: TreeRunOptions = {},
): Promise<LayoutRun> {
  const { direction = 'RIGHT', collapsed = new Set<string>(), tuning, repeats = 3 } = options;
  const tree = buildTree(snapshot);
  const { visible } = resolveVisibility(tree, collapsed);

  const buildTimes: number[] = [];
  const layoutTimes: number[] = [];
  let laid: ElkNode | null = null;
  let input: ElkNode | null = null;
  for (let i = 0; i < repeats; i += 1) {
    const t0 = performance.now();
    input = buildTreeElkGraph({ tree, visible, direction, tuning });
    const t1 = performance.now();
    laid = (await new ELK().layout(structuredClone(input))) as ElkNode;
    layoutTimes.push(performance.now() - t1);
    buildTimes.push(t1 - t0);
  }

  const nodes = composeNodes({
    tree,
    visible,
    collapsed,
    counts: descendantStatusCounts(tree),
    positions: new Map(Object.entries(collectPositions(laid!))),
    selectedId: null,
    flat: true,
  });

  const absolute = absolutePositionsOf(nodes);
  const sizes = sizesOf(nodes);
  const bounds = boundsOf(nodes.map((n) => ({ ...absolute.get(n.id)!, ...sizes.get(n.id)! })));

  return {
    layoutMs: median(layoutTimes),
    buildMs: median(buildTimes),
    absolute,
    breaks: containmentBreaks(nodes),
    nodeCount: nodes.length,
    elkEdgeCount: countElkEdges(input!),
    depth: elkDepth(input!),
    extent: bounds ? { width: bounds.width, height: bounds.height } : { width: 0, height: 0 },
    boxMismatch: { count: 0, worst: 0 },
  };
}

export interface Churn {
  /** Nodes present in both layouts — the ones an edit did not touch. */
  compared: number;
  /** Share of those that moved at all. */
  movedFraction: number;
  /** Mean pixels moved, exactly as drawn. */
  meanRaw: number;
  /**
   * Mean pixels moved once the whole-canvas shift is taken out. A layout that
   * slid sideways by 40px moved every node by 40px and rearranged nothing;
   * this separates "the picture shifted" from "the picture changed".
   */
  meanRelative: number;
  p95Relative: number;
  maxRelative: number;
}

function medianOf(values: number[]): number {
  return values.length === 0 ? 0 : median(values);
}

/**
 * How much of the canvas an edit disturbed. Only nodes in both layouts count:
 * a node that was added has nothing to be compared against, and one that was
 * removed is not churn, it is the edit.
 */
export function churn(before: Map<string, XY>, after: Map<string, XY>): Churn {
  const dx: number[] = [];
  const dy: number[] = [];
  for (const [id, from] of before) {
    const to = after.get(id);
    if (!to) continue;
    dx.push(to.x - from.x);
    dy.push(to.y - from.y);
  }
  const shiftX = medianOf(dx);
  const shiftY = medianOf(dy);
  const raw: number[] = [];
  const relative: number[] = [];
  for (let i = 0; i < dx.length; i += 1) {
    raw.push(Math.hypot(dx[i]!, dy[i]!));
    relative.push(Math.hypot(dx[i]! - shiftX, dy[i]! - shiftY));
  }
  const sortedRelative = [...relative].sort((a, b) => a - b);
  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
  return {
    compared: raw.length,
    movedFraction: raw.length === 0 ? 0 : raw.filter((d) => d > 0.5).length / raw.length,
    meanRaw: mean(raw),
    meanRelative: mean(relative),
    p95Relative: sortedRelative[Math.floor(sortedRelative.length * 0.95)] ?? 0,
    maxRelative: sortedRelative[sortedRelative.length - 1] ?? 0,
  };
}

/**
 * Whether the drawing actually says what the relations say. For every pair of
 * top-level areas joined by a relation somewhere inside them, the upstream area
 * should sit above the downstream one — `elk.direction` is DOWN, so that is
 * what "ordered by dependency" means on screen.
 *
 * This is the only number here that measures the feature rather than its cost.
 * Around half is what an unordered layout scores by chance.
 */
export function areaOrderAgreement(
  snapshot: GraphSnapshot,
  absolute: ReadonlyMap<string, XY>,
): { pairs: number; agreed: number } {
  const tree = buildTree(snapshot);
  const areaOf = (id: string): string | null => {
    let current = id;
    let parent = tree.parentOf.get(current);
    if (!parent) return null;
    while (parent !== ROOT) {
      current = parent;
      parent = tree.parentOf.get(current);
      if (!parent) return null;
    }
    return current;
  };
  const pairs = new Set<string>();
  for (const node of snapshot.nodes) {
    for (const edge of node.fm.edges ?? []) {
      const from = areaOf(node.fm.id);
      const to = areaOf(edge.to);
      if (from && to && from !== to) pairs.add(`${from} ${to}`);
    }
  }
  let agreed = 0;
  let counted = 0;
  for (const pair of pairs) {
    const [from, to] = pair.split(' ') as [string, string];
    const a = absolute.get(from);
    const b = absolute.get(to);
    if (!a || !b) continue;
    counted += 1;
    if (a.y < b.y) agreed += 1;
  }
  return { pairs: counted, agreed };
}

/** One line per measurement, so a benchmark run reads as a table in the log. */
export function formatChurn(label: string, result: Churn): string {
  return [
    label.padEnd(28),
    `n=${String(result.compared).padStart(5)}`,
    `moved=${(result.movedFraction * 100).toFixed(1).padStart(5)}%`,
    `mean=${result.meanRelative.toFixed(1).padStart(7)}px`,
    `p95=${result.p95Relative.toFixed(1).padStart(7)}px`,
    `max=${result.maxRelative.toFixed(1).padStart(8)}px`,
    `raw=${result.meanRaw.toFixed(1).padStart(7)}px`,
  ].join('  ');
}

export function formatRun(label: string, run: LayoutRun): string {
  return [
    label.padEnd(28),
    `nodes=${String(run.nodeCount).padStart(5)}`,
    `elkEdges=${String(run.elkEdgeCount).padStart(5)}`,
    `depth=${run.depth}`,
    `build=${run.buildMs.toFixed(1).padStart(7)}ms`,
    `layout=${run.layoutMs.toFixed(1).padStart(8)}ms`,
    `extent=${Math.round(run.extent.width)}x${Math.round(run.extent.height)}`,
    `breaks=${run.breaks.length}`,
    `boxes off by=${run.boxMismatch.count}/${run.boxMismatch.worst.toFixed(0)}px`,
  ].join('  ');
}
