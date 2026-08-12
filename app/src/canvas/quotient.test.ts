import type { GraphSnapshot } from '@ork/core/types';
import { describe, expect, it } from 'vitest';
import { composeEdges } from './compose.js';
import { graph, node } from './fixture.js';
import { quotientDependencies } from './quotient.js';
import { buildTree, resolveVisibility } from './tree.js';

function deps(snapshot: GraphSnapshot, collapsed = new Set<string>()): string[] {
  const tree = buildTree(snapshot);
  const { visible, representative } = resolveVisibility(tree, collapsed);
  return quotientDependencies(tree, composeEdges(snapshot, representative), visible).map(
    (d) => `${d.from}>${d.to}`,
  );
}

describe('quotientDependencies', () => {
  it('finds a dependency between areas from a relation buried inside them', () => {
    // The case the whole feature exists for: nothing at the top level relates
    // to anything, and the only relation is two levels down.
    const snapshot = graph(
      node('alpha'),
      node('a1', { parent: 'alpha' }),
      node('a2', { parent: 'a1', edges: [{ to: 'b2', type: 'blocks' }] }),
      node('beta'),
      node('b1', { parent: 'beta' }),
      node('b2', { parent: 'b1' }),
    );
    expect(deps(snapshot)).toEqual(['alpha>beta']);
  });

  it('says nothing about an area that relates to nothing', () => {
    const snapshot = graph(
      node('alpha', { edges: [{ to: 'beta', type: 'blocks' }] }),
      node('beta'),
      node('lonely'),
    );
    // No dependency mentioning `lonely` means no claim about where it goes,
    // which is the honest answer for a node in no order at all.
    expect(deps(snapshot)).toEqual(['alpha>beta']);
  });

  it('collapses many relations between two areas into one dependency', () => {
    const snapshot = graph(
      node('alpha'),
      node('a1', { parent: 'alpha', edges: [{ to: 'b1', type: 'blocks' }] }),
      node('a2', { parent: 'alpha', edges: [{ to: 'b2', type: 'relates' }] }),
      node('beta'),
      node('b1', { parent: 'beta' }),
      node('b2', { parent: 'beta' }),
    );
    expect(deps(snapshot)).toEqual(['alpha>beta']);
  });

  it('keeps a chain as a chain', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: 'b', type: 'blocks' }] }),
      node('b', { edges: [{ to: 'c', type: 'blocks' }] }),
      node('c', { edges: [{ to: 'd', type: 'blocks' }] }),
      node('d'),
    );
    expect(deps(snapshot)).toEqual(['a>b', 'b>c', 'c>d']);
  });

  /**
   * The honesty property, and the reason this is a condensation rather than a
   * cycle-breaking pass. Two areas that block each other are not in an order.
   * A rule that dropped one of the two edges would produce a deterministic
   * answer and a false one, and at realistic density — where nearly every area
   * reaches nearly every other — the entire canvas would be ordered by which
   * edge the rule happened to drop.
   */
  it('refuses to order areas whose relations point both ways', () => {
    const mutual = graph(
      node('alpha', { edges: [{ to: 'beta', type: 'blocks' }] }),
      node('beta', { edges: [{ to: 'alpha', type: 'blocks' }] }),
    );
    expect(deps(mutual)).toEqual([]);
  });

  it('refuses to order a longer cycle either, and keeps what hangs off it', () => {
    const cycle = graph(
      node('a', { edges: [{ to: 'b', type: 'blocks' }] }),
      node('b', { edges: [{ to: 'c', type: 'blocks' }] }),
      node('c', { edges: [{ to: 'a', type: 'blocks' }, { to: 'd', type: 'blocks' }] }),
      node('d'),
    );
    // Nothing orders a, b and c against each other; d genuinely follows all of
    // them, and the one edge that says so survives.
    expect(deps(cycle)).toEqual(['c>d']);
  });

  it('ignores relations that stay inside one area', () => {
    const snapshot = graph(
      node('alpha'),
      node('a1', { parent: 'alpha', edges: [{ to: 'a2', type: 'blocks' }] }),
      node('a2', { parent: 'alpha' }),
      node('beta'),
    );
    expect(deps(snapshot)).toEqual([]);
  });

  it('treats every kind of relation identically', () => {
    // Layout never reads a kind. Same shape, different names, same answer.
    const of = (type: string) =>
      deps(graph(node('alpha', { edges: [{ to: 'beta', type }] }), node('beta')));
    expect(of('relates')).toEqual(of('blocks'));
    expect(of('whatever-someone-configures')).toEqual(of('blocks'));
  });

  it('follows a relation lifted onto a collapsed ancestor', () => {
    const snapshot = graph(
      node('alpha'),
      node('a1', { parent: 'alpha', edges: [{ to: 'b1', type: 'blocks' }] }),
      node('beta'),
      node('b1', { parent: 'beta' }),
    );
    // Collapsed, the relation is drawn between the two areas themselves; it
    // must order them the same way it did when it was visible.
    expect(deps(snapshot, new Set(['alpha', 'beta']))).toEqual(['alpha>beta']);
  });

  it('gives the same answer every time', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: 'c', type: 'blocks' }] }),
      node('b', { edges: [{ to: 'a', type: 'blocks' }] }),
      node('c', { edges: [{ to: 'd', type: 'relates' }] }),
      node('d', { edges: [{ to: 'b', type: 'relates' }] }),
      node('e'),
    );
    const first = deps(snapshot);
    for (let i = 0; i < 5; i += 1) expect(deps(snapshot)).toEqual(first);
    // a, b, c and d reach each other both ways round, so none of them orders
    // any other and `e` is in no order at all.
    expect(first).toEqual([]);
  });
});
