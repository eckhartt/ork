import { describe, expect, it } from 'vitest';
import { graph, node } from '../canvas/fixture.js';
import { directionLabel, relationships } from './relationships.js';

/**
 * The panel's relation derivation.
 *
 * What is being defended here is a surface that used to answer half the
 * question: outgoing edges only, printed as bare ULIDs under the raw edge type.
 * So the tests come in three groups — that both directions are present, that
 * every row is named rather than identified, and that no shape of data makes a
 * group vanish or a row become a dead link.
 */

const headings = (groups: ReturnType<typeof relationships>) =>
  groups.map((g) => `${g.heading} ${g.count}`);

const titles = (groups: ReturnType<typeof relationships>, heading: string) =>
  groups.find((g) => g.heading === heading)?.entries.map((e) => e.title) ?? [];

describe('containment leads', () => {
  it('names the parent, then the children in tree order', () => {
    const snapshot = graph(
      node('p1', { title: 'The parent' }),
      node('c2', { parent: 'p1', title: 'Second born' }),
      node('c1', { parent: 'p1', title: 'First born' }),
      node('c3', { parent: 'p1', title: 'Third born' }),
    );
    const groups = relationships('p1', snapshot);
    expect(headings(groups)).toEqual(['children 3']);
    // Tree order is the canvas's order — id order, which for ULIDs is birth
    // order — not the order the snapshot happens to list them in.
    expect(titles(groups, 'children')).toEqual(['First born', 'Second born', 'Third born']);

    const child = relationships('c2', snapshot);
    expect(headings(child)).toEqual(['parent 1']);
    expect(titles(child, 'parent')).toEqual(['The parent']);
  });

  it('gives a top-level node no parent group at all', () => {
    const groups = relationships('a', graph(node('a'), node('b', { parent: 'a' })));
    expect(headings(groups)).toEqual(['children 1']);
  });

  it('shows a parent the graph does not know, inert', () => {
    const groups = relationships('a', graph(node('a', { parent: 'ghost' })));
    expect(headings(groups)).toEqual(['parent 1']);
    expect(groups[0]!.entries[0]).toEqual({
      id: 'ghost',
      title: 'ghost',
      type: null,
      archived: false,
      known: false,
    });
  });

  it('agrees with the canvas when a parent cycle is re-rooted', () => {
    // buildTree breaks the cycle at the lowest id and re-roots it. The panel
    // reads the same tree, so it reports the same containment — never a parent
    // link the canvas would draw the other way round.
    const snapshot = graph(node('a', { parent: 'b' }), node('b', { parent: 'a' }));
    expect(headings(relationships('a', snapshot))).toEqual(['children 1']);
    expect(headings(relationships('b', snapshot))).toEqual(['parent 1']);
  });
});

describe('both directions of every kind', () => {
  const snapshot = graph(
    node('a', {
      title: 'Subject',
      edges: [
        { to: 'b', type: 'blocks' },
        { to: 'c', type: 'supersedes' },
        { to: 'd', type: 'implements' },
      ],
    }),
    node('b', { title: 'Blocked one' }),
    node('c', { title: 'Old one' }),
    node('d', { title: 'The spec' }),
    node('e', { title: 'Blocker', edges: [{ to: 'a', type: 'blocks' }] }),
    node('f', { title: 'Successor', edges: [{ to: 'a', type: 'supersedes' }] }),
    node('g', { title: 'Implementor', edges: [{ to: 'a', type: 'implements' }] }),
  );

  it('reads each kind in the direction it is written', () => {
    expect(headings(relationships('a', snapshot))).toEqual([
      'blocks 1',
      'blocked by 1',
      'supersedes 1',
      'superseded by 1',
      'implements 1',
      'implemented by 1',
    ]);
  });

  it('names the far end by title in both directions', () => {
    const groups = relationships('a', snapshot);
    expect(titles(groups, 'blocks')).toEqual(['Blocked one']);
    expect(titles(groups, 'blocked by')).toEqual(['Blocker']);
    expect(titles(groups, 'supersedes')).toEqual(['Old one']);
    expect(titles(groups, 'superseded by')).toEqual(['Successor']);
    expect(titles(groups, 'implements')).toEqual(['The spec']);
    expect(titles(groups, 'implemented by')).toEqual(['Implementor']);
  });

  it('reads the same edge from the other end', () => {
    expect(headings(relationships('b', snapshot))).toEqual(['blocked by 1']);
    expect(titles(relationships('b', snapshot), 'blocked by')).toEqual(['Subject']);
  });
});

describe('symmetric kinds', () => {
  it('folds relates into one list, however the edges were written', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: 'b', type: 'relates' }] }),
      node('b', { title: 'Written from here' }),
      node('c', { title: 'Written from there', edges: [{ to: 'a', type: 'relates' }] }),
    );
    const groups = relationships('a', snapshot);
    expect(headings(groups)).toEqual(['relates 2']);
    // Outgoing first in declared order, then the backlinks by title.
    expect(titles(groups, 'relates')).toEqual(['Written from here', 'Written from there']);
  });

  it('lists a node once when both ends declare the relation', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: 'b', type: 'relates' }] }),
      node('b', { title: 'Mutual', edges: [{ to: 'a', type: 'relates' }] }),
    );
    const groups = relationships('a', snapshot);
    expect(headings(groups)).toEqual(['relates 1']);
    expect(titles(groups, 'relates')).toEqual(['Mutual']);
  });
});

describe('a kind this file has never heard of', () => {
  it('gets a group in each direction rather than vanishing', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: 'b', type: 'mentions' }] }),
      node('b', { title: 'Mentioned' }),
      node('c', { title: 'Mentioner', edges: [{ to: 'a', type: 'mentions' }] }),
    );
    const groups = relationships('a', snapshot);
    expect(headings(groups)).toEqual(['mentions 1', 'mentions (incoming) 1']);
    expect(titles(groups, 'mentions')).toEqual(['Mentioned']);
    expect(titles(groups, 'mentions (incoming)')).toEqual(['Mentioner']);
  });

  it('labels any word config can hold, without inventing a passive', () => {
    expect(directionLabel('duplicate-of', 'out')).toBe('duplicate-of');
    expect(directionLabel('duplicate-of', 'in')).toBe('duplicate-of (incoming)');
    expect(directionLabel('', 'out')).toBe('');
  });

  it('keeps the labelled kinds in their taught order and sorts the rest after', () => {
    const snapshot = graph(
      node('a', {
        edges: [
          { to: 'z', type: 'zeta' },
          { to: 'm', type: 'alpha' },
          { to: 'b', type: 'relates' },
          { to: 'c', type: 'blocks' },
        ],
      }),
      node('b'),
      node('c'),
      node('m'),
      node('z'),
    );
    expect(headings(relationships('a', snapshot))).toEqual([
      'blocks 1',
      'relates 1',
      'alpha 1',
      'zeta 1',
    ]);
  });

  it('names the kinds it does label', () => {
    expect(directionLabel('blocks', 'in')).toBe('blocked by');
    expect(directionLabel('supersedes', 'in')).toBe('superseded by');
    expect(directionLabel('implements', 'in')).toBe('implemented by');
    expect(directionLabel('relates', 'out')).toBe(directionLabel('relates', 'in'));
  });
});

describe('what each row carries', () => {
  it('carries the target archived, and the type for its colour', () => {
    const snapshot = graph(
      node('a', {
        edges: [
          { to: 'b', type: 'blocks' },
          { to: 'c', type: 'blocks' },
        ],
      }),
      node('b', { title: 'Put away', type: 'bug', archived: true }),
      node('c', { title: 'Still here', type: 'spike' }),
    );
    expect(relationships('a', snapshot)[0]!.entries).toEqual([
      { id: 'b', title: 'Put away', type: 'bug', archived: true, known: true },
      { id: 'c', title: 'Still here', type: 'spike', archived: false, known: true },
    ]);
  });

  it('renders an id the graph does not know inert, under its short id', () => {
    const snapshot = graph(
      node('a', { edges: [{ to: '01KZZH05M92DGYQDKQT0M7S26H', type: 'blocks' }] }),
    );
    const entry = relationships('a', snapshot)[0]!.entries[0]!;
    expect(entry.known).toBe(false);
    // Never a bare ULID where a title belongs — the short id, the same eight
    // characters every other surface shows.
    expect(entry.title).toBe('01kzzh05');
    expect(entry.id).toBe('01KZZH05M92DGYQDKQT0M7S26H');
    expect(entry.type).toBeNull();
  });
});

describe('ordering and shape', () => {
  it('keeps outgoing edges in the order the frontmatter declares them', () => {
    const snapshot = graph(
      node('a', {
        edges: [
          { to: 'c', type: 'blocks' },
          { to: 'b', type: 'blocks' },
        ],
      }),
      node('b', { title: 'Aaa' }),
      node('c', { title: 'Zzz' }),
    );
    expect(titles(relationships('a', snapshot), 'blocks')).toEqual(['Zzz', 'Aaa']);
  });

  it('sorts backlinks by title, whatever order the snapshot lists nodes in', () => {
    const back = (order: string[]) => {
      const nodes = {
        z: node('z', { title: 'Aaa', edges: [{ to: 'a', type: 'blocks' }] }),
        y: node('y', { title: 'Mmm', edges: [{ to: 'a', type: 'blocks' }] }),
        x: node('x', { title: 'Zzz', edges: [{ to: 'a', type: 'blocks' }] }),
      };
      const snapshot = graph(node('a'), ...order.map((id) => nodes[id as 'x' | 'y' | 'z']));
      return titles(relationships('a', snapshot), 'blocked by');
    };
    expect(back(['x', 'y', 'z'])).toEqual(['Aaa', 'Mmm', 'Zzz']);
    expect(back(['z', 'y', 'x'])).toEqual(['Aaa', 'Mmm', 'Zzz']);
  });

  it('omits every empty group', () => {
    const groups = relationships('a', graph(node('a'), node('b')));
    expect(groups).toEqual([]);
  });

  it('collapses a duplicated edge into one row', () => {
    const snapshot = graph(
      node('a', {
        edges: [
          { to: 'b', type: 'blocks' },
          { to: 'b', type: 'blocks' },
        ],
      }),
      node('b', { title: 'Once' }),
    );
    const groups = relationships('a', snapshot);
    expect(groups[0]!.count).toBe(1);
    expect(titles(groups, 'blocks')).toEqual(['Once']);
  });

  it('lists a self-edge once, outgoing', () => {
    const groups = relationships('a', graph(node('a', { edges: [{ to: 'a', type: 'blocks' }] })));
    expect(headings(groups)).toEqual(['blocks 1']);
  });

  it('reports nothing for an id the snapshot does not hold', () => {
    expect(relationships('nobody', graph(node('a')))).toEqual([]);
  });

  it('gives every group a distinct key and a count that matches its rows', () => {
    const snapshot = graph(
      node('a', {
        parent: 'p',
        edges: [
          { to: 'b', type: 'blocks' },
          { to: 'c', type: 'relates' },
        ],
      }),
      node('p'),
      node('b'),
      node('c'),
      node('k', { parent: 'a' }),
      node('m', { title: 'Backlink', edges: [{ to: 'a', type: 'blocks' }] }),
    );
    const groups = relationships('a', snapshot);
    expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length);
    for (const group of groups) expect(group.count).toBe(group.entries.length);
    expect(headings(groups)).toEqual([
      'parent 1',
      'children 1',
      'blocks 1',
      'blocked by 1',
      'relates 1',
    ]);
  });
});
