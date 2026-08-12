import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { describe, expect, it } from 'vitest';
import { buildElkGraph } from './autoLayout.js';
import { composeEdges } from './compose.js';
import { graph, node } from './fixture.js';
import { cardSize } from './geometry.js';
import { buildTree, resolveVisibility } from './tree.js';

const snapshot = graph(
  node('a'),
  node('a1', { parent: 'a', edges: [{ to: 'a2', type: 'relates' }] }),
  node('a2', { parent: 'a' }),
  node('b', { edges: [{ to: 'a1', type: 'blocks' }] }),
);
const tree = buildTree(snapshot);

function elkGraph(collapsed = new Set<string>()): ElkNode {
  const { visible, representative } = resolveVisibility(tree, collapsed);
  return buildElkGraph({
    tree,
    visible,
    collapsed,
    edges: composeEdges(snapshot, representative),
  });
}

const child = (parent: ElkNode, id: string) => parent.children?.find((c) => c.id === id);

describe('buildElkGraph', () => {
  it('mirrors the containment tree', () => {
    const root = elkGraph();
    expect(root.children?.map((c) => c.id)).toEqual(['a', 'b']);
    expect(child(root, 'a')?.children?.map((c) => c.id)).toEqual(['a1', 'a2']);
  });

  it('gives leaves a size and lets ELK size the containers', () => {
    const root = elkGraph();
    const leaf = child(child(root, 'a')!, 'a1')!;
    expect(leaf).toMatchObject(cardSize(snapshot.nodes[1]!));
    expect(child(root, 'a')?.width).toBeUndefined();
  });

  it('puts an edge in the container both its ends live in', () => {
    const root = elkGraph();
    expect(child(root, 'a')?.edges?.map((e) => e.sources)).toEqual([['a1']]);
  });

  it('leaves out an edge that crosses levels, which is a separate concern', () => {
    // b → a1 spans the top level and a's interior. Relation-aware layout is
    // its own node; here such an edge simply does not pull on the result.
    expect(elkGraph().edges).toEqual([]);
  });

  it('treats a collapsed node as a sized leaf', () => {
    const root = elkGraph(new Set(['a']));
    expect(child(root, 'a')?.children).toBeUndefined();
    expect(child(root, 'a')?.width).toBe(cardSize(snapshot.nodes[0]!).width);
  });

  it('is the same graph for the same input', () => {
    expect(JSON.stringify(elkGraph())).toEqual(JSON.stringify(elkGraph()));
  });
});

/**
 * Model order is what keeps a graph that gained a node from reshuffling the
 * nodes it already had, and it only works if the order we emit means something.
 * Ids are creation-ordered, so emitting in id order is emitting oldest-first
 * and a new node sorts last. The two callers upstream both sort today; these
 * pin the property here, where the layout actually depends on it.
 */
describe('stable emission order', () => {
  const unsorted = graph(
    node('m'),
    node('m3', { parent: 'm', edges: [{ to: 'm1', type: 'relates' }] }),
    node('m1', { parent: 'm', edges: [{ to: 'm2', type: 'blocks' }] }),
    node('m2', { parent: 'm' }),
  );

  function shuffled(): ElkNode {
    const shuffledTree = buildTree(unsorted);
    const { visible, representative } = resolveVisibility(shuffledTree, new Set());
    // Hand the builder its input backwards, which is what a change to
    // `buildTree` or `composeEdges` would amount to.
    for (const [parent, children] of shuffledTree.childrenOf) {
      shuffledTree.childrenOf.set(parent, [...children].reverse());
    }
    return buildElkGraph({
      tree: shuffledTree,
      visible,
      collapsed: new Set(),
      edges: [...composeEdges(unsorted, representative)].reverse(),
    });
  }

  it('sorts children by id however they arrive', () => {
    expect(child(shuffled(), 'm')?.children?.map((c) => c.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('sorts edges by id however they arrive', () => {
    expect(child(shuffled(), 'm')?.edges?.map((e) => e.id)).toEqual([
      'm1|blocks|m2',
      'm3|relates|m1',
    ]);
  });

  it('tells ELK to honour that order', () => {
    const options = elkGraph().layoutOptions!;
    expect(options['elk.layered.considerModelOrder.strategy']).toBe('NODES_AND_EDGES');
    // Set on every container, not just the root: each one is its own layout run.
    expect(child(elkGraph(), 'a')?.layoutOptions).toEqual(options);
  });

  it('separates connected components, and can be asked not to', () => {
    // Measured, not assumed — see the benchmark. Packing costs churn and buys a
    // canvas a fifth as wide.
    expect(elkGraph().layoutOptions?.['elk.separateConnectedComponents']).toBe('true');
    const loose = buildElkGraph({
      tree,
      visible: resolveVisibility(tree, new Set()).visible,
      collapsed: new Set(),
      edges: [],
      tuning: { separateComponents: false },
    });
    expect(loose.layoutOptions?.['elk.separateConnectedComponents']).toBe('false');
  });
});
