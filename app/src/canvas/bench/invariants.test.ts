import { describe, expect, it } from 'vitest';
import { ROOT } from '../../data/graph.js';
import { graph, node } from '../fixture.js';
import { composeEdges } from '../compose.js';
import { quotientDependencies } from '../quotient.js';
import { buildTree, resolveVisibility } from '../tree.js';
import { churn, layoutOnce } from './harness.js';
import { BENCH_SPEC, flipStatus, syntheticGraph } from './synthetic.js';

/**
 * What the benchmark asserts, at a size that can run on every commit. The
 * wall-clock numbers need 1500 nodes to mean anything; the invariants do not —
 * a layout that lets a child escape its parent does it at 300 nodes too.
 */
const SPEC = { ...BENCH_SPEC, nodes: 300 };
const snapshot = syntheticGraph(SPEC);

describe('layout at size', () => {
  it('draws every nested node inside its parent', async () => {
    const run = await layoutOnce(snapshot, { repeats: 1 });
    expect(run.breaks).toEqual([]);
    expect(run.nodeCount).toBe(SPEC.nodes);
    expect(run.depth).toBe(SPEC.maxDepth + 1);
  });

  /**
   * The check containment cannot make. `breaks` compares the drawn boxes
   * against each other, and the drawn box is derived from what it holds, so it
   * grows to fit whatever ELK hands it and is always self-consistent. This
   * compares the drawn box against ELK's own: when those disagree, ELK spaced
   * the siblings to an outline nobody renders, and the containers overlap by
   * exactly the difference. It is how hierarchical layout was caught sizing 194
   * containers wrong while reporting no breaches at all.
   *
   * Run on the configuration we ship, on a graph where the roll-up is doing
   * something — on one where every area cycles it emits nothing, and a green
   * assertion would only be saying the feature was switched off.
   */
  it('sizes every container to the box the canvas draws for it', async () => {
    const flowing = syntheticGraph({ ...SPEC, areaFlow: true });
    const tree = buildTree(flowing);
    const { visible, representative } = resolveVisibility(tree, new Set());
    expect(
      quotientDependencies(tree, composeEdges(flowing, representative), visible).length,
    ).toBeGreaterThan(0);

    const run = await layoutOnce(flowing, { repeats: 1 });
    expect(run.boxMismatch).toEqual({ count: 0, worst: 0 });
    expect(run.breaks).toEqual([]);
  });

  it('gives the same positions twice', async () => {
    const [first, second] = await Promise.all([
      layoutOnce(snapshot, { repeats: 1 }),
      layoutOnce(snapshot, { repeats: 1 }),
    ]);
    expect([...second!.absolute.entries()]).toEqual([...first!.absolute.entries()]);
  });

  it('does not move anything when a node changes status', async () => {
    // Status is drawn, never laid out. If this ever fails, something started
    // feeding presentation into geometry — and every churn number the
    // benchmark reports is measuring that instead of the edit.
    const before = await layoutOnce(snapshot, { repeats: 1 });
    const after = await layoutOnce(flipStatus(snapshot), { repeats: 1 });
    expect(churn(before.absolute, after.absolute).maxRelative).toBe(0);
  });

  it('keeps containment while a subtree is collapsed', async () => {
    const tree = buildTree(snapshot);
    // Eight of the fattest containers folded at once — roughly what a reader
    // does to get an overview. ROOT is a sentinel, not a node, and is the one
    // key in `childrenOf` that nothing can collapse.
    const collapsed = new Set(
      [...tree.childrenOf.keys()]
        .filter((id) => id !== ROOT && (tree.childrenOf.get(id)?.length ?? 0) > 2)
        .sort()
        .slice(0, 8),
    );
    const run = await layoutOnce(snapshot, { collapsed, repeats: 1 });
    expect(run.breaks).toEqual([]);
    expect(run.nodeCount).toBeLessThan(SPEC.nodes);
  });

  /**
   * The shape the generator deliberately leaves out, because it is its own
   * hazard rather than the case being measured: a relation between a node and
   * one of its own ancestors. ELK has to place an edge whose two ends are at
   * different levels of the same branch, and the drawing must still nest.
   */
  it('survives a relation between a node and its own ancestor', async () => {
    const nested = graph(
      node('outer'),
      node('mid', { parent: 'outer' }),
      node('leaf', { parent: 'mid', edges: [{ to: 'outer', type: 'blocks' }] }),
      node('sibling', { parent: 'mid', edges: [{ to: 'mid', type: 'relates' }] }),
      node('elsewhere'),
    );
    const run = await layoutOnce(nested, { repeats: 1 });
    expect(run.breaks).toEqual([]);
    expect(run.nodeCount).toBe(5);
  });
});
