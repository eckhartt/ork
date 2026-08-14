import { describe, expect, it } from 'vitest';
import type { NodeSnapshot } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { TEST_CONFIG, graph, node } from './fixture.js';
import {
  NO_FILTER,
  facetSummary,
  hasPredicates,
  hiddenDescendantCounts,
  hiddenRelationCounts,
  isNarrowed,
  matchNodes,
  projectTree,
  toggleFacet,
  type FilterState,
} from './filter.js';
import { buildTree, descendantStatusCounts } from './tree.js';
import { NO_FACETS, facetsBySnapshot } from './wayfinder.js';

/** The fixture builds bodies empty; text search reads them. */
const bodied = (snap: NodeSnapshot, body: string): NodeSnapshot => ({ ...snap, body });

const filter = (over: Partial<FilterState> = {}): FilterState => ({ ...NO_FILTER, ...over });
const statuses = (...list: string[]) => new Set(list);
const ids = (set: ReadonlySet<string>) => [...set].sort();

describe('matchNodes', () => {
  const tree = buildTree(
    graph(
      node('a', { status: 'active', type: 'feature', title: 'Canvas filtering' }),
      node('b', { status: 'planned', type: 'doc', title: 'Layout notes' }),
      node('c', { status: 'done', type: 'feature', title: 'Worktrees' }),
    ),
  );

  it('matches everything when nothing is asked for', () => {
    expect(ids(matchNodes(tree, NO_FILTER))).toEqual(['a', 'b', 'c']);
  });

  it('keeps any of the wanted statuses', () => {
    expect(ids(matchNodes(tree, filter({ statuses: statuses('active', 'done') })))).toEqual([
      'a',
      'c',
    ]);
  });

  it('keeps any of the wanted types', () => {
    expect(ids(matchNodes(tree, filter({ types: new Set(['doc']) })))).toEqual(['b']);
  });

  it('searches titles case-insensitively', () => {
    expect(ids(matchNodes(tree, filter({ text: 'CANVAS' })))).toEqual(['a']);
  });

  it('ignores surrounding whitespace in the search', () => {
    expect(ids(matchNodes(tree, filter({ text: '  worktrees  ' })))).toEqual(['c']);
  });

  it('searches bodies too', () => {
    const withBodies = buildTree(
      graph(bodied(node('a', { title: 'nothing' }), 'mentions elkjs in passing'), node('b')),
    );
    expect(ids(matchNodes(withBodies, filter({ text: 'elkjs' })))).toEqual(['a']);
  });

  it('intersects the facets rather than uniting them', () => {
    const state = filter({ statuses: statuses('active'), types: new Set(['doc']) });
    expect(ids(matchNodes(tree, state))).toEqual([]);
  });

  describe('needs me', () => {
    /**
     * Five flagged nodes and a decoy: startable, blocked, already claimed,
     * archived, unflagged, and a flagged node of a type with no frontier at
     * all. The one that passes is the one a person could actually pick up.
     */
    const waitingGraph = graph(
      node('ready', {
        type: 'decision',
        status: 'proposed',
        meta: { hitl: 'yes' },
        title: 'pick a palette',
      }),
      node('stuck', { type: 'decision', status: 'proposed', meta: { hitl: 'yes' }, blocked: true }),
      node('claimed', {
        type: 'decision',
        status: 'proposed',
        meta: { hitl: 'yes', claimed: 'opus-3' },
      }),
      node('shelved', {
        type: 'decision',
        status: 'proposed',
        archived: true,
        meta: { hitl: 'yes' },
      }),
      node('quiet', { type: 'decision', status: 'proposed' }),
      node('doc', { type: 'doc', status: 'planned', meta: { hitl: 'yes' } }),
    );
    const waiting = buildTree(waitingGraph);
    /** The facets the cards are drawn from, handed in rather than re-derived —
     *  which is the whole reason they are computed once per broadcast. */
    const facets = facetsBySnapshot(waitingGraph, TEST_CONFIG);

    it('keeps only what is flagged and startable', () => {
      expect(ids(matchNodes(waiting, filter({ needsMe: true }), facets))).toEqual(['ready']);
    });

    it('keeps everything when it is off, which is the resting state', () => {
      expect(NO_FILTER.needsMe).toBe(false);
      expect(ids(matchNodes(waiting, NO_FILTER, facets))).toEqual([
        'claimed',
        'doc',
        'quiet',
        'ready',
        'shelved',
        'stuck',
      ]);
    });

    it('keeps a flagged feature, now that a feature can be taken', () => {
      // The widening, seen through the filter: needs-you is hitl ∧ takeable,
      // and takeable stopped meaning "is a decision".
      const withFeature = graph(
        node('feat', { type: 'feature', status: 'todo', meta: { hitl: 'yes' } }),
      );
      expect(
        ids(
          matchNodes(
            buildTree(withFeature),
            filter({ needsMe: true }),
            facetsBySnapshot(withFeature, TEST_CONFIG),
          ),
        ),
      ).toEqual(['feat']);
    });

    it('keeps nothing before the daemon has said hello', () => {
      // No config, no takeability, no needs-you — rather than everything.
      expect(ids(matchNodes(waiting, filter({ needsMe: true })))).toEqual([]);
    });

    it('intersects with the other facets rather than widening them', () => {
      // Composed, not special-cased: with a status facet that excludes the one
      // needs-you ticket the answer is nothing, not "and the needs-you ones".
      expect(
        ids(matchNodes(waiting, filter({ needsMe: true, statuses: statuses('deciding') }), facets)),
      ).toEqual([]);
      expect(
        ids(matchNodes(waiting, filter({ needsMe: true, types: new Set(['doc']) }), facets)),
      ).toEqual([]);
      expect(ids(matchNodes(waiting, filter({ needsMe: true, text: 'palette' }), facets))).toEqual([
        'ready',
      ]);
      expect(
        ids(matchNodes(waiting, filter({ needsMe: true, text: 'nothing here' }), facets)),
      ).toEqual([]);
    });
  });

  it('never looks outside the scope it was given', () => {
    expect(
      ids(matchNodes(tree, filter({ types: new Set(['feature']) }), NO_FACETS, new Set(['c']))),
    ).toEqual(['c']);
  });
});

describe('the facet dropdowns', () => {
  /** A type's declared names, in its own declaration order. */
  const STATUSES = ['todo', 'active', 'done', 'dropped'];

  describe('toggleFacet', () => {
    it('puts a value in and takes it out again', () => {
      const once = toggleFacet(new Set<string>(), 'active');
      expect([...once]).toEqual(['active']);
      expect([...toggleFacet(once, 'active')]).toEqual([]);
    });

    it('holds several at once — a facet is a union', () => {
      const both = toggleFacet(toggleFacet(new Set<string>(), 'active'), 'done');
      expect(ids(both)).toEqual(['active', 'done']);
    });

    it('never mutates the set it was given', () => {
      const before = new Set(['active']);
      toggleFacet(before, 'done');
      expect(ids(before)).toEqual(['active']);
    });
  });

  describe('facetSummary', () => {
    it('says “any” for an empty facet, because empty narrows nothing', () => {
      // "none" would say the opposite of what the filter does.
      expect(facetSummary(STATUSES, new Set())).toBe('any');
    });

    it('names the selection while it fits', () => {
      expect(facetSummary(STATUSES, new Set(['active']))).toBe('active');
      expect(facetSummary(STATUSES, new Set(['todo', 'done']))).toBe('todo, done');
    });

    it('counts the rest once the names stop fitting', () => {
      expect(facetSummary(STATUSES, new Set(['todo', 'active', 'done', 'dropped']))).toBe(
        'todo +3',
      );
    });

    it('reads the same however the selection was clicked', () => {
      // Taxonomy order, not click order: the same filter always looks the same.
      const forwards = facetSummary(STATUSES, new Set(['todo', 'done']));
      const backwards = facetSummary(STATUSES, new Set(['done', 'todo']));
      expect(forwards).toBe(backwards);
    });

    it('ignores a selection the taxonomy no longer offers', () => {
      // Config can drop a type while a filter still names it.
      expect(facetSummary(['feature', 'doc'], new Set(['gone']))).toBe('any');
    });

    it('takes the budget as an argument so the caller can be narrower', () => {
      expect(facetSummary(STATUSES, new Set(['todo', 'done']), 4)).toBe('todo +1');
    });
  });
});

describe('hasPredicates and isNarrowed', () => {
  it('treats the resting state as narrowing nothing', () => {
    expect(hasPredicates(NO_FILTER)).toBe(false);
    expect(isNarrowed(NO_FILTER)).toBe(false);
  });

  it('does not count whitespace as a search', () => {
    expect(hasPredicates(filter({ text: '   ' }))).toBe(false);
  });

  it('counts the needs-you facet, which drops nodes like any other predicate', () => {
    // It has to be here or the projection would keep every node and only the
    // count in the corner would change.
    expect(hasPredicates(filter({ needsMe: true }))).toBe(true);
    expect(isNarrowed(filter({ needsMe: true }))).toBe(true);
  });

  it('counts a focus root as narrowed, but not as a predicate', () => {
    const focused = filter({ root: 'a' });
    expect(hasPredicates(focused)).toBe(false);
    expect(isNarrowed(focused)).toBe(true);
  });
});

/**
 * A match can sit below a non-match, and a focus root has both ancestors and
 * siblings to leave behind.
 *
 *   a ── a1 ── a1x
 *     └─ a2
 *   b ── b1
 */
const shaped = buildTree(
  graph(
    node('a', { status: 'todo', type: 'group', title: 'alpha' }),
    node('a1', { parent: 'a', status: 'todo', type: 'group', title: 'alpha one' }),
    node('a1x', { parent: 'a1', status: 'active', type: 'feature', title: 'deep match' }),
    node('a2', { parent: 'a', status: 'done', type: 'feature', title: 'alpha two' }),
    node('b', { status: 'todo', type: 'group', title: 'beta' }),
    node('b1', { parent: 'b', status: 'active', type: 'feature', title: 'beta one' }),
  ),
);

describe('projectTree', () => {
  it('is the whole graph, unchanged, when nothing is narrowed', () => {
    const projected = projectTree(shaped, NO_FILTER);
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(
      shaped.ordered.map((n) => n.fm.id),
    );
    expect(projected.tree.parentOf.get('a1x')).toBe('a1');
    expect(projected.narrowed).toBe(false);
    expect(ids(projected.contextOnly)).toEqual([]);
  });

  describe('focus re-roots the graph', () => {
    const projected = projectTree(shaped, filter({ root: 'a1' }));

    it('renders the focused node as a root, with no parent', () => {
      expect(projected.tree.parentOf.get('a1')).toBe(ROOT);
      expect(projected.tree.childrenOf.get(ROOT)?.map((n) => n.fm.id)).toEqual(['a1']);
    });

    it('keeps the focused node and its descendants, and nothing else', () => {
      expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a1', 'a1x']);
    });

    it('leaves ancestors and siblings absent rather than present', () => {
      // The ruling is absence, not dimming: there is no entry to dim.
      expect(projected.tree.byId.has('a')).toBe(false);
      expect(projected.tree.byId.has('a2')).toBe(false);
      expect(projected.tree.byId.has('b')).toBe(false);
    });

    it('keeps the descendants nested as they were', () => {
      expect(projected.tree.parentOf.get('a1x')).toBe('a1');
      expect(projected.tree.childrenOf.get('a1')?.map((n) => n.fm.id)).toEqual(['a1x']);
    });

    it('marks nothing as context: focus selects no results to hold up', () => {
      expect(ids(projected.contextOnly)).toEqual([]);
      expect(projected.narrowed).toBe(true);
    });
  });

  it('falls back to the whole graph when the focused node is gone', () => {
    // The id outlives the node — it is in the URL — and an empty canvas would
    // read as a broken app rather than a stale link.
    const projected = projectTree(shaped, filter({ root: 'deleted' }));
    expect(projected.root).toBe(ROOT);
    expect(projected.tree.ordered).toHaveLength(6);
  });

  it('focuses a leaf as a canvas of one', () => {
    const projected = projectTree(shaped, filter({ root: 'b1' }));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['b1']);
    expect(projected.tree.parentOf.get('b1')).toBe(ROOT);
  });

  describe('a match drags its ancestors on screen', () => {
    const projected = projectTree(shaped, filter({ text: 'deep match' }));

    it('renders the chain xyflow needs to place the match', () => {
      expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a', 'a1', 'a1x']);
    });

    it('marks the chain as context rather than as results', () => {
      expect(ids(projected.matched)).toEqual(['a1x']);
      expect(ids(projected.contextOnly)).toEqual(['a', 'a1']);
    });

    it('drops the branches with nothing matching under them', () => {
      expect(projected.tree.byId.has('a2')).toBe(false);
      expect(projected.tree.byId.has('b')).toBe(false);
    });
  });

  it('keeps one chain once when two matches share it', () => {
    const projected = projectTree(shaped, filter({ statuses: statuses('active') }));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a', 'a1', 'a1x', 'b', 'b1']);
    expect(ids(projected.contextOnly)).toEqual(['a', 'a1', 'b']);
  });

  it('drops a matching node’s own children when they do not match', () => {
    // Matching is not "and everything under it" — that is what focus is for.
    const projected = projectTree(shaped, filter({ statuses: statuses('todo') }));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a', 'a1', 'b']);
    expect(projected.tree.byId.has('a1x')).toBe(false);
  });

  it('intersects predicates with the focused subtree', () => {
    const projected = projectTree(shaped, filter({ root: 'a', statuses: statuses('active') }));
    // b1 is active too, and outside the focus: the two narrowings compose.
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a', 'a1', 'a1x']);
    expect(projected.tree.parentOf.get('a')).toBe(ROOT);
  });

  it('never walks above the focus root to find an ancestor', () => {
    const projected = projectTree(shaped, filter({ root: 'a1', text: 'deep match' }));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['a1', 'a1x']);
    expect(projected.tree.parentOf.get('a1')).toBe(ROOT);
  });

  it('answers an unmatchable filter with an empty canvas', () => {
    const projected = projectTree(shaped, filter({ text: 'nothing here says this' }));
    expect(projected.tree.ordered).toEqual([]);
    expect(projected.tree.childrenOf.size).toBe(0);
  });

  it('holds the containment invariant: every kept parent is itself kept', () => {
    const cases: FilterState[] = [
      filter({ text: 'one' }),
      filter({ statuses: statuses('active') }),
      filter({ root: 'a', types: new Set(['feature']) }),
      filter({ root: 'a1' }),
      filter({ types: new Set(['group']) }),
    ];
    for (const state of cases) {
      const { tree } = projectTree(shaped, state);
      for (const snap of tree.ordered) {
        const parent = tree.parentOf.get(snap.fm.id);
        expect(parent).toBeDefined();
        if (parent !== ROOT) expect(tree.byId.has(parent!)).toBe(true);
      }
    }
  });

  it('keeps parents ahead of their children, which the whole pipeline assumes', () => {
    const { tree } = projectTree(shaped, filter({ statuses: statuses('active') }));
    const seen = new Set<string>();
    for (const snap of tree.ordered) {
      const parent = tree.parentOf.get(snap.fm.id)!;
      if (parent !== ROOT) expect(seen.has(parent)).toBe(true);
      seen.add(snap.fm.id);
    }
  });

  it('is stable: the same graph and filter project to the same tree', () => {
    const state = filter({ statuses: statuses('active') });
    const once = projectTree(shaped, state).tree.ordered.map((n) => n.fm.id);
    const twice = projectTree(shaped, state).tree.ordered.map((n) => n.fm.id);
    expect(once).toEqual(twice);
  });
});

describe('hiddenDescendantCounts', () => {
  const full = descendantStatusCounts(shaped);

  it('reports what the filter took from under each surviving node', () => {
    const projected = projectTree(shaped, filter({ statuses: statuses('active') }));
    const hidden = hiddenDescendantCounts(full, descendantStatusCounts(projected.tree));
    // `a` really holds a1, a1x and a2; the filtered view of it holds a1 and a1x.
    expect(hidden.get('a')).toBe(1);
    expect(hidden.get('a1')).toBe(0);
    expect(hidden.get('a1x')).toBe(0);
  });

  it('says nothing is hidden under a focus, which hides nothing below itself', () => {
    const projected = projectTree(shaped, filter({ root: 'a' }));
    const hidden = hiddenDescendantCounts(full, descendantStatusCounts(projected.tree));
    expect(hidden.get('a')).toBe(0);
    expect(hidden.get('a1')).toBe(0);
  });

  it('counts a container the filter emptied, which would otherwise look like a leaf', () => {
    const projected = projectTree(shaped, filter({ types: new Set(['group']) }));
    const hidden = hiddenDescendantCounts(full, descendantStatusCounts(projected.tree));
    expect(hidden.get('a1')).toBe(1);
    expect(hidden.get('b')).toBe(1);
  });

  it('reports only on nodes that are still on screen', () => {
    const projected = projectTree(shaped, filter({ root: 'b' }));
    const hidden = hiddenDescendantCounts(full, descendantStatusCounts(projected.tree));
    expect(hidden.has('a')).toBe(false);
  });
});

describe('hiddenRelationCounts', () => {
  const related = graph(
    node('a', { status: 'active', edges: [{ to: 'b', type: 'blocks' }] }),
    node('b', { status: 'todo' }),
    node('c', { status: 'active', edges: [{ to: 'd', type: 'relates' }] }),
    node('d', { status: 'active' }),
    node('e', { status: 'todo', edges: [{ to: 'nowhere', type: 'relates' }] }),
  );
  const tree = buildTree(related);

  it('counts on the source when the far end was filtered out', () => {
    const counts = hiddenRelationCounts(related, tree, new Set(['a', 'c', 'd']));
    expect(counts.get('a')).toBe(1);
  });

  it('counts on the target when the near end was filtered out', () => {
    // "Blocked by something outside this view" is the one that must not vanish.
    const counts = hiddenRelationCounts(related, tree, new Set(['b']));
    expect(counts.get('b')).toBe(1);
  });

  it('counts nothing when both ends survive', () => {
    const counts = hiddenRelationCounts(related, tree, new Set(['c', 'd']));
    expect(counts.get('c')).toBeUndefined();
    expect(counts.get('d')).toBeUndefined();
  });

  it('counts nothing when both ends are gone', () => {
    const counts = hiddenRelationCounts(related, tree, new Set(['e']));
    expect(counts.get('a')).toBeUndefined();
    expect(counts.get('b')).toBeUndefined();
  });

  it('does not count an edge that points at nothing', () => {
    // A broken edge is not a hidden one, and it is already undrawn — counting
    // it would put "1 outside this view" on a card with no filter running.
    const counts = hiddenRelationCounts(related, tree, new Set(tree.byId.keys()));
    expect(counts.size).toBe(0);
  });

  it('adds up several relations leaving the view from one node', () => {
    const many = graph(
      node('a', {
        edges: [
          { to: 'b', type: 'blocks' },
          { to: 'c', type: 'relates' },
        ],
      }),
      node('b'),
      node('c'),
    );
    const counts = hiddenRelationCounts(many, buildTree(many), new Set(['a']));
    expect(counts.get('a')).toBe(2);
  });
});
