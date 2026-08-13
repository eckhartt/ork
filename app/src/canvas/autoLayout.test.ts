import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { describe, expect, it } from 'vitest';
import { buildElkGraph } from './autoLayout.js';
import { composeEdges } from './compose.js';
import { graph, node } from './fixture.js';
import { CONTAINER_PADDING, cardSize, containerPaddingFor } from './geometry.js';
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

  it('leaves room for the meta chips the repo configured', () => {
    // The engine spaces siblings by these numbers, so a card sized without its
    // chips is a card the row beneath it is drawn on top of. Which keys get a
    // chip is a fact about the config rather than about the node, which is the
    // whole reason it has to be handed in here.
    const { visible, representative } = resolveVisibility(tree, new Set());
    const root = buildElkGraph({
      tree,
      visible,
      collapsed: new Set(),
      edges: composeEdges(snapshot, representative),
      chips: new Map([['a1', [{ key: 'ticket', value: 'research' }]]]),
    });
    const chipped = child(child(root, 'a')!, 'a1')!;
    const plain = child(child(elkGraph(), 'a')!, 'a1')!;
    expect(chipped.height).toBe(Number(plain.height) + 24);
  });

  it('puts an edge in the container both its ends live in', () => {
    const root = elkGraph();
    expect(child(root, 'a')?.edges?.map((e) => e.sources)).toEqual([['a1']]);
  });

  it('hands over an edge that crosses levels as a dependency between areas', () => {
    // b → a1 spans the top level and a's interior, so it is not an edge any one
    // container's layout could hold. Rolled up onto the areas its ends live in,
    // it becomes one that the root's layout can act on — which is the whole of
    // relation-aware layout. It is fed to the engine, not drawn.
    expect(elkGraph().edges).toEqual([{ id: 'area:b>a', sources: ['b'], targets: ['a'] }]);
  });

  it('leaves the same edge out when the roll-up is off', () => {
    const off = buildElkGraph({
      tree,
      visible: resolveVisibility(tree, new Set()).visible,
      collapsed: new Set(),
      edges: composeEdges(snapshot, resolveVisibility(tree, new Set()).representative),
      tuning: { rollUp: false },
    });
    expect(off.edges).toEqual([]);
  });

  it('does not roll up a relation ELK can already see', () => {
    // Two top-level nodes that relate directly are already an edge at the root.
    // The roll-up would aggregate the same relation onto the same pair, and a
    // duplicate would pull twice as hard for no reason.
    const direct = graph(
      node('x', { edges: [{ to: 'y', type: 'blocks' }] }),
      node('y'),
      node('x1', { parent: 'x', edges: [{ to: 'y', type: 'relates' }] }),
    );
    const directTree = buildTree(direct);
    const { visible, representative } = resolveVisibility(directTree, new Set());
    const root = buildElkGraph({
      tree: directTree,
      visible,
      collapsed: new Set(),
      edges: composeEdges(direct, representative),
    });
    expect(root.edges?.map((e) => e.id)).toEqual(['x|blocks|y']);
  });

  it('treats a collapsed node as a sized leaf', () => {
    const root = elkGraph(new Set(['a']));
    expect(child(root, 'a')?.children).toBeUndefined();
    expect(child(root, 'a')?.width).toBe(cardSize(snapshot.nodes[0]!).width);
  });

  it('is the same graph for the same input', () => {
    expect(JSON.stringify(elkGraph())).toEqual(JSON.stringify(elkGraph()));
  });

  describe('the padding a container is told to keep clear', () => {
    /** The same graph, with whatever title the case is about on the container. */
    const titled = (title: string): ElkNode => {
      const snap = graph(node('a', { title }), node('a1', { parent: 'a' }));
      const tree = buildTree(snap);
      const { visible, representative } = resolveVisibility(tree, new Set());
      return buildElkGraph({
        tree,
        visible,
        collapsed: new Set(),
        edges: composeEdges(snap, representative),
      });
    };
    const paddingOf = (n: ElkNode) => n.layoutOptions?.['elk.padding'];

    it('matches the header that container actually draws', () => {
      // Box agreement, at the seam where it has gone wrong before: the header
      // is drawn inside the box, so a container told to keep less clear than
      // its header covers is a container whose first row of children is laid
      // out underneath the title. Told per container, because how tall the
      // header is depends on the title it has to hold.
      const long = 'Who calls gs-router, and how does its own auth work end to end?';
      expect(paddingOf(child(titled(long), 'a')!)).toContain(
        `top=${containerPaddingFor(long).top}`,
      );
    });

    it('is deeper for a container whose title takes two lines', () => {
      const short = paddingOf(child(titled('short'), 'a')!);
      const long = paddingOf(child(titled('x'.repeat(63)), 'a')!);
      expect(short).toContain(`top=${CONTAINER_PADDING.top}`);
      expect(long).not.toEqual(short);
    });

    it('deepens for the chips the container header wraps', () => {
      // The header carries a wrapping strip now, and a strip that took a second
      // row without ELK hearing about it is a row of children drawn underneath
      // it. Chips are config-driven, so this is the one input that reaches the
      // padding from outside the snapshot.
      const snap = graph(node('a', { title: 'short' }), node('a1', { parent: 'a' }));
      const tree = buildTree(snap);
      const { visible, representative } = resolveVisibility(tree, new Set());
      const withChips = (metaChips: number): ElkNode =>
        buildElkGraph({
          tree,
          visible,
          collapsed: new Set(),
          edges: composeEdges(snap, representative),
          chips: new Map([
            ['a', Array.from({ length: metaChips }, (_, i) => ({ key: `k${i}`, value: 'v' }))],
          ]),
        });

      expect(paddingOf(child(withChips(0), 'a')!)).toContain(`top=${CONTAINER_PADDING.top}`);
      expect(paddingOf(child(withChips(1), 'a')!)).toContain(
        `top=${containerPaddingFor('short', 1).top}`,
      );
      expect(paddingOf(child(withChips(3), 'a')!)).toContain(
        `top=${containerPaddingFor('short', 3).top}`,
      );
      // Over budget the strip stops growing, so the padding stops with it.
      expect(paddingOf(child(withChips(9), 'a')!)).toEqual(paddingOf(child(withChips(4), 'a')!));
    });

    it('leaves a leaf on the shared padding', () => {
      // A leaf draws no header, and it is sized rather than padded — the point
      // is that the per-container override reaches containers only.
      expect(paddingOf(child(titled('short'), 'a')!.children![0]!)).toContain(
        `top=${CONTAINER_PADDING.top}`,
      );
    });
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

  it('gives ELK no edge naming a node it was never given', () => {
    // A dangling endpoint is not a bad layout, it is an exception out of the
    // worker, and the canvas answers that by logging once and never updating a
    // position again. Collapse is the way to reach it, so collapse everything.
    for (const collapsed of [new Set(['a']), new Set(['a', 'b']), new Set(['b'])]) {
      const root = elkGraph(collapsed);
      const present = new Set<string>();
      const walk = (n: ElkNode) => {
        for (const c of n.children ?? []) {
          present.add(c.id);
          walk(c);
        }
      };
      walk(root);
      const check = (n: ElkNode) => {
        for (const edge of n.edges ?? []) {
          for (const end of [...(edge.sources ?? []), ...(edge.targets ?? [])]) {
            expect(present.has(end), `${end} via ${edge.id} with ${[...collapsed]} collapsed`).toBe(
              true,
            );
          }
        }
        for (const c of n.children ?? []) check(c);
      };
      check(root);
    }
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

/**
 * Promotion to the lowest common ancestor. Not switched on — the gate it was
 * built for failed, and `bench/hierarchy.test.ts` records why — but the
 * placement rule is the part worth keeping correct, because it is what any
 * future attempt rests on and it is testable without the engine.
 */
describe('hierarchical edge promotion', () => {
  const deep = graph(
    node('a'),
    node('a1', { parent: 'a' }),
    node('a2', { parent: 'a1', edges: [{ to: 'b2', type: 'blocks' }] }),
    node('a3', { parent: 'a1', edges: [{ to: 'a1', type: 'relates' }] }),
    node('b'),
    node('b1', { parent: 'b' }),
    node('b2', { parent: 'b1', edges: [{ to: 'a3', type: 'relates' }] }),
  );
  const deepTree = buildTree(deep);

  function promoted(): ElkNode {
    const { visible, representative } = resolveVisibility(deepTree, new Set());
    return buildElkGraph({
      tree: deepTree,
      visible,
      collapsed: new Set(),
      edges: composeEdges(deep, representative),
      tuning: { hierarchical: true, rollUp: false },
    });
  }

  const edgeIds = (n: ElkNode | undefined) => (n?.edges ?? []).map((e) => e.id).sort();

  it('lifts a relation between containers to the root, which is their ancestor', () => {
    expect(edgeIds(promoted())).toEqual(['a2|blocks|b2', 'b2|relates|a3']);
  });

  it('leaves a relation between siblings where it already was', () => {
    const local = graph(
      node('c'),
      node('c1', { parent: 'c', edges: [{ to: 'c2', type: 'relates' }] }),
      node('c2', { parent: 'c' }),
    );
    const localTree = buildTree(local);
    const { visible, representative } = resolveVisibility(localTree, new Set());
    const root = buildElkGraph({
      tree: localTree,
      visible,
      collapsed: new Set(),
      edges: composeEdges(local, representative),
      tuning: { hierarchical: true, rollUp: false },
    });
    expect(edgeIds(root)).toEqual([]);
    expect(edgeIds(child(root, 'c'))).toEqual(['c1|relates|c2']);
  });

  it('puts a relation to an ancestor in that ancestor', () => {
    // a3 → a1, and a1 is a3's own parent: the ancestor is the meeting point.
    expect(edgeIds(child(child(promoted(), 'a')!, 'a1'))).toEqual(['a3|relates|a1']);
  });

  it('tells the root, and only the root, to include children', () => {
    const root = promoted();
    expect(root.layoutOptions?.['elk.hierarchyHandling']).toBe('INCLUDE_CHILDREN');
    expect(child(root, 'a')?.layoutOptions?.['elk.hierarchyHandling']).toBeUndefined();
  });

  it('hands ELK every relation instead of the few that stayed home', () => {
    const { visible, representative } = resolveVisibility(deepTree, new Set());
    const siblingOnly = buildElkGraph({
      tree: deepTree,
      visible,
      collapsed: new Set(),
      edges: composeEdges(deep, representative),
      tuning: { rollUp: false },
    });
    const total = (n: ElkNode): number =>
      (n.edges?.length ?? 0) + (n.children ?? []).reduce((sum, c) => sum + total(c), 0);
    expect(total(siblingOnly)).toBe(0);
    expect(total(promoted())).toBe(3);
  });
});
