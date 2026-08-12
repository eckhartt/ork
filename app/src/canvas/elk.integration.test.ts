import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { describe, expect, it } from 'vitest';
import { buildElkGraph, collectPositions } from './autoLayout.js';
import { composeEdges, composeNodes, sizesOf } from './compose.js';
import { containmentBreaks, graph, node } from './fixture.js';
import { buildTree, descendantStatusCounts, resolveVisibility } from './tree.js';

/**
 * The one test that runs the real engine. Everything else about auto-layout is
 * pure and tested as such; this exists to catch the two failures unit tests
 * cannot see — ELK rejecting the graph we build, and a layout that differs
 * between runs, which would turn every canvas load into a commit.
 *
 * The bundled entry is used because it is the one that runs under node: the app
 * drives the same engine through `elk-api` and ELK's own web worker, which has
 * no node equivalent. Same algorithm, same options, same graph.
 */
const snapshot = graph(
  node('a'),
  node('a1', { parent: 'a', edges: [{ to: 'a2', type: 'relates' }] }),
  node('a2', { parent: 'a' }),
  node('a3', { parent: 'a2' }),
  node('b', { edges: [{ to: 'a1', type: 'blocks' }] }),
);
const tree = buildTree(snapshot);
const { visible, representative } = resolveVisibility(tree, new Set());
const input = buildElkGraph({
  tree,
  visible,
  collapsed: new Set(),
  edges: composeEdges(snapshot, representative),
});

async function layout() {
  return new ELK().layout(structuredClone(input));
}

function findNode(root: { children?: unknown[] }, id: string): ElkNode | null {
  for (const child of (root.children ?? []) as ElkNode[]) {
    if (child.id === id) return child;
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

describe('elk', () => {
  it('lays out the graph we hand it, nesting and all', async () => {
    const result = await layout();
    const a = result.children?.find((c) => c.id === 'a');
    expect(a?.children?.map((c) => c.id).sort()).toEqual(['a1', 'a2']);
    // A container ELK sized is a container that held something.
    expect(a?.width).toBeGreaterThan(0);
    expect(a?.height).toBeGreaterThan(0);
  });

  it('positions every node, children relative to their own parent', async () => {
    const result = await layout();
    const a = result.children?.find((c) => c.id === 'a')!;
    for (const child of a.children ?? []) {
      expect(Number.isFinite(child.x)).toBe(true);
      expect(Number.isFinite(child.y)).toBe(true);
      // Relative, not absolute: inside the parent box, not offset by it.
      expect(child.x!).toBeLessThan(a.width!);
    }
  });

  it('gives the same positions twice, so re-running does not churn the file', async () => {
    // Compared through `collectPositions` because that is exactly what gets
    // persisted. ELK also stamps its own object ids on the graph it returns,
    // and those do differ per run — they just never leave the worker.
    const [first, second] = await Promise.all([layout(), layout()]);
    expect(collectPositions(first)).toEqual(collectPositions(second));
  });

  it('places every node in the tree', async () => {
    const positions = collectPositions(await layout());
    expect(Object.keys(positions).sort()).toEqual(['a', 'a1', 'a2', 'a3', 'b']);
  });

  it('sizes a container to the same box the canvas draws for it', async () => {
    // If ELK works to a smaller box than we render, it spaces siblings to the
    // wrong outline and an auto-arrange leaves containers overlapping.
    const result = await layout();
    const positions = collectPositions(result);
    const nodes = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: new Map(Object.entries(positions)),
      selectedId: null,
      dimmed: new Set(),
    });
    const drawn = sizesOf(nodes);
    for (const id of ['a', 'a2']) {
      const elkBox = findNode(result, id)!;
      expect(drawn.get(id), `container ${id}`).toEqual({
        width: elkBox.width,
        height: elkBox.height,
      });
    }
  });

  it('separates siblings rather than stacking them', async () => {
    const result = await layout();
    const a = result.children?.find((c) => c.id === 'a')!;
    const [a1, a2] = ['a1', 'a2'].map((id) => a.children?.find((c) => c.id === id)!);
    const apart =
      a1!.x! + a1!.width! <= a2!.x! ||
      a2!.x! + a2!.width! <= a1!.x! ||
      a1!.y! + a1!.height! <= a2!.y! ||
      a2!.y! + a2!.height! <= a1!.y!;
    expect(apart).toBe(true);
  });

  /**
   * The shape that was reported as "a node rendered outside every container":
   * a group whose siblings form an edge-linked chain, plus one sibling with no
   * sibling edges at all. Nothing pulls that one into the chain, so ELK is free
   * to start a second column with it, far from the rest — which reads as
   * detached but must still be inside the box its parent draws.
   */
  it('keeps an edgeless sibling inside its parent, chain or no chain', async () => {
    const chained = graph(
      node('root-group'),
      node('chain'),
      node('c1', { parent: 'chain', edges: [{ to: 'c2', type: 'relates' }] }),
      node('c2', { parent: 'chain', edges: [{ to: 'c3', type: 'relates' }] }),
      node('c3', { parent: 'chain', edges: [{ to: 'c4', type: 'relates' }] }),
      node('c4', { parent: 'chain' }),
      // No edges in either direction, exactly like the reported node.
      node('loner', { parent: 'chain', title: 'the one nothing points at' }),
    );
    // `chain` sits inside `root-group`, so a breach shows up as a node escaping
    // two boxes, which is what was described.
    chained.nodes[1]!.fm.parent = 'root-group';
    const chainedTree = buildTree(chained);
    const { visible: chainedVisible, representative: chainedRep } = resolveVisibility(
      chainedTree,
      new Set(),
    );
    const laid = await new ELK().layout(
      buildElkGraph({
        tree: chainedTree,
        visible: chainedVisible,
        collapsed: new Set(),
        edges: composeEdges(chained, chainedRep),
      }),
    );
    const nodes = composeNodes({
      tree: chainedTree,
      visible: chainedVisible,
      collapsed: new Set(),
      counts: descendantStatusCounts(chainedTree),
      positions: new Map(Object.entries(collectPositions(laid))),
      selectedId: null,
      dimmed: new Set(),
    });
    expect(nodes.map((n) => n.id)).toContain('loner');
    expect(containmentBreaks(nodes)).toEqual([]);
  });
});
