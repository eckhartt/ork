import { ROOT } from '../data/graph.js';
import type { ComposedEdge } from './compose.js';
import type { GraphTree } from './tree.js';

/**
 * Relation-aware layout for the half of it that can actually be had.
 *
 * ELK lays out each container as its own problem, so a relation between two
 * nodes in different containers is invisible to every one of those problems.
 * Handing them all to one problem instead is the complete fix and it is not
 * available — see `bench/hierarchy.test.ts`. What is available is the roll-up
 * the whole industry already uses: aggregate those relations onto the
 * containers they connect, and let the containers be ordered by them. Jira
 * draws a dotted line between two parents when their children depend on each
 * other, and readers follow it without being taught.
 *
 * So: one node per top-level area, every buried relation collapsed onto the
 * pair of areas it joins, and each surviving pair handed to ELK as an edge
 * between those two areas at the root — where the layout run that places them
 * can finally act on it. Interiors are untouched: still one bounded problem per
 * container, still small, fast and locally stable.
 *
 * Kinds never enter into it. Every relation aggregates identically, and the
 * quotient graph has no idea what any of its edges were called.
 */

/** The top-level ancestor of every node — itself, if it is top level. */
function areaOf(tree: GraphTree, id: string): string | null {
  let current = id;
  let parent = tree.parentOf.get(current);
  // A missing parent means the node is not in the tree at all.
  if (!parent) return null;
  while (parent !== ROOT) {
    current = parent;
    parent = tree.parentOf.get(current);
    if (!parent) return null;
  }
  return current;
}

/**
 * Areas that can reach each other, grouped. Tarjan's, with every iteration
 * order sorted so the same graph always yields the same groups in the same
 * sequence.
 *
 * This grouping is the entire honesty mechanism. Areas whose relations point
 * both ways are not in an order — "A before B" and "B before A" are both
 * supported by the graph — and the layout must not pick one and draw it as
 * fact. Breaking those cycles by some rule would produce a deterministic
 * answer and a false one: at realistic relation density nearly every area
 * reaches nearly every other, and the "dependency order" that falls out is an
 * artefact of which edge the rule happened to drop. Grouped instead, mutual
 * entanglement stays visible as what it is — one group, laid out together, no
 * claim made.
 */
function stronglyConnected(nodes: readonly string[], out: ReadonlyMap<string, Set<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const groups: string[][] = [];
  let next = 0;

  const connect = (start: string) => {
    // Explicit stack: a deep chain of areas would otherwise be a deep
    // recursion, and this runs on every layout.
    const work: { id: string; neighbours: string[]; at: number }[] = [];
    const push = (id: string) => {
      index.set(id, next);
      low.set(id, next);
      next += 1;
      stack.push(id);
      onStack.add(id);
      work.push({ id, neighbours: [...(out.get(id) ?? [])].sort(), at: 0 });
    };
    push(start);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      if (frame.at < frame.neighbours.length) {
        const neighbour = frame.neighbours[frame.at]!;
        frame.at += 1;
        if (!index.has(neighbour)) push(neighbour);
        else if (onStack.has(neighbour)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(neighbour)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      if (low.get(frame.id) === index.get(frame.id)) {
        const group: string[] = [];
        for (;;) {
          const id = stack.pop()!;
          onStack.delete(id);
          group.push(id);
          if (id === frame.id) break;
        }
        groups.push(group.sort());
      }
    }
  };

  for (const id of nodes) if (!index.has(id)) connect(id);
  return groups;
}

export interface AreaDependency {
  from: string;
  to: string;
}

/**
 * The aggregated dependencies between top-level areas: one per ordered pair of
 * areas that a relation somewhere inside them connects, minus every pair whose
 * relations point both ways.
 *
 * These are handed to ELK as edges at the root, which is what makes them count.
 * Partitions were the obvious alternative and they do not work: partitions
 * order nodes within one layout run, and at the root the areas are mostly
 * disconnected from each other — their relations are buried inside them — so
 * ELK lays each out alone and the component packer then places them wherever
 * it likes, discarding the order. Measured: partitions on a graph with a real
 * flow through it left 34.8% of dependencies pointing the right way, barely
 * above the 31.8% they scored without. As edges, the same graph scores 100%.
 *
 * They are fed to the layout, never drawn. The canvas draws the relations that
 * exist; this only tells ELK which way round to put the boxes, which is exactly
 * the roll-up every planning tool already does.
 */
export function quotientDependencies(
  tree: GraphTree,
  edges: readonly ComposedEdge[],
  visible: ReadonlySet<string>,
): AreaDependency[] {
  const areas = (tree.childrenOf.get(ROOT) ?? [])
    .filter((c) => visible.has(c.fm.id))
    .map((c) => c.fm.id)
    .sort();
  const known = new Set(areas);

  // Aggregate. Several relations between the same two areas are one dependency
  // between those areas; a relation inside an area says nothing about where the
  // area goes.
  const out = new Map<string, Set<string>>(areas.map((id) => [id, new Set<string>()]));
  for (const edge of edges) {
    const from = areaOf(tree, edge.source);
    const to = areaOf(tree, edge.target);
    if (!from || !to || from === to || !known.has(from) || !known.has(to)) continue;
    out.get(from)!.add(to);
  }

  // Condense, so what survives is acyclic by construction.
  const groups = stronglyConnected(areas, out);
  const groupOf = new Map<string, number>();
  groups.forEach((group, i) => {
    for (const id of group) groupOf.set(id, i);
  });

  // Keep only what crosses between groups. An edge inside a group is one half
  // of a cycle, and drawing half a cycle as an order is the lie this exists to
  // avoid.
  const kept: AreaDependency[] = [];
  for (const from of areas) {
    for (const to of [...out.get(from)!].sort()) {
      if (groupOf.get(from) !== groupOf.get(to)) kept.push({ from, to });
    }
  }
  return kept.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}
