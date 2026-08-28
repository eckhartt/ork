import { describe, expect, it } from 'vitest';
import type { NodeSnapshot } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { TEST_CONFIG, graph, node } from './fixture.js';
import {
  DEFAULT_HOPS,
  NEIGHBOURHOOD_HOPS,
  NO_FILTER,
  facetSummary,
  hasPredicates,
  hiddenDescendantCounts,
  hiddenRelationCounts,
  isNarrowed,
  matchNodes,
  projectTree,
  sameFilter,
  sameNeighbourhood,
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

  it('searches ids too, whole and by prefix', () => {
    const withIds = buildTree(
      graph(
        bodied(node('01M0TYTT5249DH0X9KB11KK4P2', { title: 'nothing' }), 'nor in here'),
        node('b'),
      ),
    );
    // A lowercased paste of the whole id, and of a prefix of it — neither is
    // anywhere in the title or the body.
    expect(ids(matchNodes(withIds, filter({ text: '01m0tytt5249dh0x9kb11kk4p2' })))).toEqual([
      '01M0TYTT5249DH0X9KB11KK4P2',
    ]);
    expect(ids(matchNodes(withIds, filter({ text: '01m0tytt' })))).toEqual([
      '01M0TYTT5249DH0X9KB11KK4P2',
    ]);
  });

  /**
   * Substring, not resolution: `ork show` refuses an ambiguous prefix, and a
   * filter box showing both nodes that share one is doing its job.
   */
  it('keeps every node sharing an id prefix', () => {
    const twins = buildTree(
      graph(
        node('01M0TYTTAAAAAAAAAAAAAAAAAA'),
        node('01M0TYTTBBBBBBBBBBBBBBBBBB'),
        node('other'),
      ),
    );
    expect(ids(matchNodes(twins, filter({ text: '01m0tytt' })))).toEqual([
      '01M0TYTTAAAAAAAAAAAAAAAAAA',
      '01M0TYTTBBBBBBBBBBBBBBBBBB',
    ]);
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

  describe('frontier', () => {
    /**
     * Two takeable nodes and every way to stop being takeable: blocked,
     * claimed, archived, past the todo category, and a type with no frontier
     * at all. The pairs that pass are what `ork frontier` would hand over.
     */
    const fieldGraph = graph(
      node('open', { type: 'feature', status: 'todo', title: 'takeable feature' }),
      node('ruled', {
        type: 'decision',
        status: 'proposed',
        meta: { hitl: 'yes' },
        title: 'takeable decision',
      }),
      node('stuck', { type: 'feature', status: 'todo', blocked: true }),
      node('claimed', { type: 'feature', status: 'todo', meta: { claimed: 'opus-3' } }),
      node('shelved', { type: 'feature', status: 'todo', archived: true }),
      node('busy', { type: 'feature', status: 'active' }),
      node('doc', { type: 'doc', status: 'planned' }),
    );
    const field = buildTree(fieldGraph);
    /** The facets the accent is painted from, handed in rather than re-derived. */
    const facets = facetsBySnapshot(fieldGraph, TEST_CONFIG);

    it('keeps only what an agent could actually take', () => {
      expect(ids(matchNodes(field, filter({ frontier: true }), facets))).toEqual([
        'open',
        'ruled',
      ]);
    });

    it('selects exactly the accented set — the facet, not a re-derivation', () => {
      // The one sentence the ticket exists for: the filter and the glow read
      // the same answer, so they cannot come to disagree.
      const accented = [...facets.entries()].filter(([, f]) => f.frontier).map(([id]) => id);
      expect(ids(matchNodes(field, filter({ frontier: true }), facets))).toEqual(
        accented.sort(),
      );
    });

    it('keeps everything when it is off, which is the resting state', () => {
      expect(NO_FILTER.frontier).toBe(false);
      expect(ids(matchNodes(field, NO_FILTER, facets))).toEqual([
        'busy',
        'claimed',
        'doc',
        'open',
        'ruled',
        'shelved',
        'stuck',
      ]);
    });

    it('keeps nothing before the daemon has said hello', () => {
      // No config, no takeability — the same emptiness the accent shows.
      expect(ids(matchNodes(field, filter({ frontier: true })))).toEqual([]);
    });

    it('intersects with the other facets rather than widening them', () => {
      expect(
        ids(matchNodes(field, filter({ frontier: true, types: new Set(['feature']) }), facets)),
      ).toEqual(['open']);
      expect(
        ids(matchNodes(field, filter({ frontier: true, statuses: statuses('proposed') }), facets)),
      ).toEqual(['ruled']);
      expect(
        ids(matchNodes(field, filter({ frontier: true, statuses: statuses('active') }), facets)),
      ).toEqual([]);
      expect(ids(matchNodes(field, filter({ frontier: true, text: 'decision' }), facets))).toEqual([
        'ruled',
      ]);
      // With needs-you: the narrower facet wins, because needs-you is
      // frontier ∧ flagged — an intersection, not a second pathway.
      expect(
        ids(matchNodes(field, filter({ frontier: true, needsMe: true }), facets)),
      ).toEqual(['ruled']);
    });

    it('changes nothing when hide-archived joins it: the frontier is never archived', () => {
      expect(
        ids(matchNodes(field, filter({ frontier: true, hideArchived: true }), facets)),
      ).toEqual(['open', 'ruled']);
    });
  });

  describe('hidden types', () => {
    /** A session record beside the plan it annotates, so the axis has an edge. */
    const recordsGraph = graph(
      node('plan', { type: 'feature', status: 'active', title: 'the plan' }),
      node('rec', { type: 'session', title: 'close-out record' }),
      node('note', { type: 'doc', status: 'planned', title: 'a note' }),
    );
    const records = buildTree(recordsGraph);

    it('drops the hidden types and nothing else', () => {
      expect(ids(matchNodes(records, filter({ hiddenTypes: new Set(['session']) })))).toEqual([
        'note',
        'plan',
      ]);
    });

    it('drops nothing when empty, which is what a config that hides nothing engages', () => {
      expect(NO_FILTER.hiddenTypes.size).toBe(0);
      expect(ids(matchNodes(records, NO_FILTER))).toEqual(['note', 'plan', 'rec']);
    });

    it('excludes even a type the include facet asks for — an intersection, honestly', () => {
      // Contradictory asks select nothing rather than either answer; the
      // reveal toggle, not the facet, is the way to see a hidden type.
      const state = filter({ hiddenTypes: new Set(['session']), types: new Set(['session']) });
      expect(ids(matchNodes(records, state))).toEqual([]);
    });

    it('intersects with the other facets rather than widening them', () => {
      expect(
        ids(matchNodes(records, filter({ hiddenTypes: new Set(['session']), text: 'record' }))),
      ).toEqual([]);
      expect(
        ids(
          matchNodes(
            records,
            filter({ hiddenTypes: new Set(['session']), statuses: statuses('active') }),
          ),
        ),
      ).toEqual(['plan']);
    });

    it('hides several types at once', () => {
      expect(
        ids(matchNodes(records, filter({ hiddenTypes: new Set(['session', 'doc']) }))),
      ).toEqual(['plan']);
    });
  });

  describe('hide archived', () => {
    /** Archived beside its unarchived twin, so the toggle's edge is visible. */
    const shelfGraph = graph(
      node('live', { status: 'active', title: 'still going' }),
      node('boxed', { status: 'done', archived: true, title: 'put away' }),
      node('kept', { status: 'done', title: 'done but not boxed' }),
    );
    const shelf = buildTree(shelfGraph);

    it('drops archived nodes and nothing else', () => {
      expect(ids(matchNodes(shelf, filter({ hideArchived: true })))).toEqual(['kept', 'live']);
    });

    it('keeps them when it is off, which is the resting state and the default look', () => {
      // Off means dimmed-on-screen, exactly as before this toggle existed —
      // the default is an open decision this filter deliberately leaves alone.
      expect(NO_FILTER.hideArchived).toBe(false);
      expect(ids(matchNodes(shelf, NO_FILTER))).toEqual(['boxed', 'kept', 'live']);
    });

    it('needs no facet map: the flag is the snapshot’s own answer', () => {
      // The daemon derives `archived`, the card dims on it, and this reads the
      // same field — so it works before the config arrives, unlike the facets.
      expect(ids(matchNodes(shelf, filter({ hideArchived: true }), NO_FACETS))).toEqual([
        'kept',
        'live',
      ]);
    });

    it('intersects with the other facets rather than widening them', () => {
      expect(
        ids(matchNodes(shelf, filter({ hideArchived: true, statuses: statuses('done') }))),
      ).toEqual(['kept']);
      expect(ids(matchNodes(shelf, filter({ hideArchived: true, text: 'put away' })))).toEqual(
        [],
      );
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

  it('counts the frontier and hide-archived toggles, for the same reason', () => {
    expect(hasPredicates(filter({ frontier: true }))).toBe(true);
    expect(isNarrowed(filter({ frontier: true }))).toBe(true);
    expect(hasPredicates(filter({ hideArchived: true }))).toBe(true);
    expect(isNarrowed(filter({ hideArchived: true }))).toBe(true);
  });

  it('counts an engaged hidden type, which is how the honest counts survive the default', () => {
    // The pre-engaged state IS narrowed: sessions off screen must show in the
    // "N of M" line even though nobody clicked anything.
    expect(hasPredicates(filter({ hiddenTypes: new Set(['session']) }))).toBe(true);
    expect(isNarrowed(filter({ hiddenTypes: new Set(['session']) }))).toBe(true);
  });

  it('counts a focus root as narrowed, but not as a predicate', () => {
    const focused = filter({ root: 'a' });
    expect(hasPredicates(focused)).toBe(false);
    expect(isNarrowed(focused)).toBe(true);
  });
});

describe('sameFilter', () => {
  // What the clear button decides on, now that the resting state is not
  // NO_FILTER: pre-engaged toggles are the default look, so "did you narrow
  // this yourself?" is a comparison against the resting state.
  it('compares by value, sets included', () => {
    const resting = filter({ hiddenTypes: new Set(['session']), hideArchived: true });
    expect(sameFilter(resting, filter({ hiddenTypes: new Set(['session']), hideArchived: true }))).toBe(
      true,
    );
    expect(sameFilter(resting, filter({ hideArchived: true }))).toBe(false);
    expect(sameFilter(resting, filter({ hiddenTypes: new Set(['session']) }))).toBe(false);
    expect(sameFilter(resting, { ...resting, text: 'x' })).toBe(false);
    expect(sameFilter(resting, { ...resting, root: 'a' })).toBe(false);
  });

  it('ignores whitespace-only search text, which narrows nothing', () => {
    expect(sameFilter(NO_FILTER, filter({ text: '   ' }))).toBe(true);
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

  describe('the frontier rides the same projection', () => {
    /** A takeable leaf under a group that is not itself takeable. */
    const campGraph = graph(
      node('camp', { type: 'group', status: 'todo', title: 'the camp' }),
      node('take', { parent: 'camp', type: 'feature', status: 'todo', title: 'ready' }),
      node('busy', { parent: 'camp', type: 'feature', status: 'active', title: 'not yet' }),
    );
    const camp = buildTree(campGraph);
    const facets = facetsBySnapshot(campGraph, TEST_CONFIG);

    it('drags a takeable node’s ancestors on screen as context, not results', () => {
      const projected = projectTree(camp, filter({ frontier: true }), facets);
      expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['camp', 'take']);
      expect(ids(projected.matched)).toEqual(['take']);
      expect(ids(projected.contextOnly)).toEqual(['camp']);
    });

    it('projects an empty frontier as an empty tree, not an error', () => {
      // No facets — the state before the daemon's hello, and the shape of a
      // graph with nothing takeable. Narrowed stays true so the bar still says
      // "nothing matches" over its honest counts.
      const projected = projectTree(camp, filter({ frontier: true }));
      expect(projected.tree.ordered).toEqual([]);
      expect(projected.tree.childrenOf.size).toBe(0);
      expect(projected.narrowed).toBe(true);
    });
  });

  it('projects hide-archived like any other predicate: ancestors stay, the box goes', () => {
    const shelfGraph = graph(
      node('shelf', { type: 'group', status: 'todo', title: 'the shelf' }),
      node('boxed', { parent: 'shelf', status: 'done', archived: true }),
      node('live', { parent: 'shelf', status: 'active' }),
    );
    const projected = projectTree(buildTree(shelfGraph), filter({ hideArchived: true }));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['shelf', 'live']);
    expect(projected.tree.byId.has('boxed')).toBe(false);
    // The group matched on its own account — context is only for non-matches.
    expect(ids(projected.contextOnly)).toEqual([]);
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

// ── the neighbourhood axis ───────────────────────────────────────────────

/**
 * A slice of a real build group, laid out so every rule the ruling states has
 * something to bite on:
 *
 *   map ─┬─ spec  ←(implements)─ n1 ─(blocks)→ n2
 *        ├─ n1 ─ log            n1 ─(relates)→ ruling
 *        ├─ n2
 *        └─ ruling
 *   away ── unrelated
 *
 * `log` is a session under `n1`, so the hidden-by-default axis has a node to
 * drop. `away` and `unrelated` are a whole component the walk must never
 * reach — and `away` is top-level like `map`, so anything that found it went
 * through ROOT.
 */
const neighbourhood = buildTree(
  graph(
    node('map', { type: 'group', status: 'active', title: 'the map' }),
    node('spec', { parent: 'map', type: 'doc', status: 'filed', title: 'the spec' }),
    node('n1', {
      parent: 'map',
      type: 'feature',
      status: 'active',
      title: 'the axis',
      edges: [
        { to: 'spec', type: 'implements' },
        { to: 'n2', type: 'blocks' },
        { to: 'ruling', type: 'relates' },
      ],
    }),
    node('n2', { parent: 'map', type: 'feature', status: 'todo', title: 'the rail chip' }),
    node('ruling', { parent: 'map', type: 'decision', status: 'ruled', title: 'the ruling' }),
    node('log', { parent: 'n1', type: 'session', status: 'closed', title: 'a session' }),
    node('away', { type: 'group', status: 'todo', title: 'somewhere else' }),
    node('unrelated', { parent: 'away', type: 'feature', status: 'todo', title: 'not here' }),
  ),
);

const anchored = (anchor: string, hops: 1 | 2 | 3 = DEFAULT_HOPS, over: Partial<FilterState> = {}) =>
  filter({ neighbourhood: { anchor, hops }, ...over });

describe('the neighbourhood axis', () => {
  it('is off by default and narrows nothing', () => {
    expect(NO_FILTER.neighbourhood).toBeNull();
    expect(hasPredicates(NO_FILTER)).toBe(false);
    expect(ids(matchNodes(neighbourhood, NO_FILTER))).toHaveLength(8);
  });

  it('counts as a predicate, so the clear button has something to clear', () => {
    expect(hasPredicates(anchored('n1'))).toBe(true);
    expect(isNarrowed(anchored('n1'))).toBe(true);
  });

  it('compares by anchor and by depth', () => {
    expect(sameNeighbourhood(null, null)).toBe(true);
    expect(sameNeighbourhood({ anchor: 'n1', hops: 2 }, { anchor: 'n1', hops: 2 })).toBe(true);
    expect(sameNeighbourhood({ anchor: 'n1', hops: 2 }, { anchor: 'n1', hops: 3 })).toBe(false);
    expect(sameNeighbourhood({ anchor: 'n1', hops: 2 }, { anchor: 'n2', hops: 2 })).toBe(false);
    expect(sameNeighbourhood({ anchor: 'n1', hops: 2 }, null)).toBe(false);
    expect(sameFilter(anchored('n1'), anchored('n1'))).toBe(true);
    expect(sameFilter(anchored('n1'), anchored('n1', 3))).toBe(false);
    expect(sameFilter(anchored('n1'), NO_FILTER)).toBe(false);
  });

  it('offers exactly the depths the ruling gave the stepper', () => {
    expect(NEIGHBOURHOOD_HOPS).toEqual([1, 2, 3]);
    expect(NEIGHBOURHOOD_HOPS).toContain(DEFAULT_HOPS);
    expect(DEFAULT_HOPS).toBe(2);
  });

  it('keeps the anchor, its parent and everything it points at, at one hop', () => {
    // `spec`, `n2` and `ruling` by the three edge types; `map` by containment
    // upward; `log` by containment downward.
    expect(ids(matchNodes(neighbourhood, anchored('n1', 1)))).toEqual([
      'log',
      'map',
      'n1',
      'n2',
      'ruling',
      'spec',
    ]);
  });

  it('ignores which way an edge points', () => {
    // `n2` declares nothing. `n1 blocks n2` is the only thing joining them,
    // and from this end it reads the same.
    expect(ids(matchNodes(neighbourhood, anchored('n2', 1)))).toEqual(['map', 'n1', 'n2']);
  });

  it('reaches one ring further per hop, and stops', () => {
    expect(ids(matchNodes(neighbourhood, anchored('spec', 1)))).toEqual(['map', 'n1', 'spec']);
    expect(ids(matchNodes(neighbourhood, anchored('spec', 2)))).toEqual([
      'log',
      'map',
      'n1',
      'n2',
      'ruling',
      'spec',
    ]);
    // Depth three exhausts this component and still never crosses to `away`:
    // nothing joins the two, and the root is not a bridge.
    expect(ids(matchNodes(neighbourhood, anchored('spec', 3)))).toEqual([
      'log',
      'map',
      'n1',
      'n2',
      'ruling',
      'spec',
    ]);
  });

  it('intersects with the status facet rather than overriding it', () => {
    // The whole point of the axis is that status is ignored by IT — not that
    // it wins over a status the reader also asked for.
    expect(
      ids(matchNodes(neighbourhood, anchored('n1', 1, { statuses: new Set(['todo']) }))),
    ).toEqual(['n2']);
  });

  it('intersects with the type facet', () => {
    expect(
      ids(matchNodes(neighbourhood, anchored('n1', 1, { types: new Set(['doc', 'decision']) }))),
    ).toEqual(['ruling', 'spec']);
  });

  it('intersects with the search box', () => {
    expect(ids(matchNodes(neighbourhood, anchored('n1', 1, { text: 'the ' })))).toEqual([
      'map',
      'n1',
      'n2',
      'ruling',
      'spec',
    ]);
  });

  it('leaves hidden-by-default types hidden, with no special case of its own', () => {
    // `log` is a session one hop from the anchor. The config's own axis drops
    // it, exactly as the ruling says it should — nothing in the neighbourhood
    // knows what a session is.
    expect(
      ids(matchNodes(neighbourhood, anchored('n1', 1, { hiddenTypes: new Set(['session']) }))),
    ).toEqual(['map', 'n1', 'n2', 'ruling', 'spec']);
  });

  it('intersects with a focus rather than fighting it, and measures across it', () => {
    // Focused on `n1`'s subtree, anchored at `ruling` — which is OUTSIDE it.
    // Distance is a fact about the graph rather than about the view, so the
    // walk crosses the focus boundary and the SCOPE is what trims the answer:
    // `n1` is one hop from the anchor and is in scope, `log` is two.
    const one = projectTree(neighbourhood, anchored('ruling', 1, { root: 'n1' }));
    expect(one.root).toBe('n1');
    expect(one.tree.ordered.map((n) => n.fm.id)).toEqual(['n1']);
    expect(ids(one.contextOnly)).toEqual([]);

    const two = projectTree(neighbourhood, anchored('ruling', 2, { root: 'n1' }));
    expect(two.tree.ordered.map((n) => n.fm.id)).toEqual(['n1', 'log']);

    // An anchor whose whole neighbourhood is outside the focus is an empty
    // canvas, not the unfocused graph.
    const none = projectTree(neighbourhood, anchored('unrelated', 3, { root: 'n1' }));
    expect(none.tree.ordered).toEqual([]);
  });

  it('answers an anchor the graph does not have with an empty canvas', () => {
    // Deliberately unlike a stale FOCUS, which falls back to the whole graph:
    // a focus id comes out of the URL, and an anchor comes from a gesture on a
    // node that was on screen. It does not throw, and it does not silently
    // widen.
    const projected = projectTree(neighbourhood, anchored('gone'));
    expect(projected.tree.ordered).toEqual([]);
    expect(ids(projected.matched)).toEqual([]);
    expect(ids(projected.contextOnly)).toEqual([]);
    expect(projected.narrowed).toBe(true);
    expect(projected.root).toBe(ROOT);
  });
});

describe('the neighbourhood’s ancestors', () => {
  /**
   *   top ── mid ─┬─ leaf ──(relates)── other
   *               └─ cousin
   *
   * Anchored at `other`, `leaf` is one hop, `mid` two, `cousin` and `top`
   * three.
   */
  const deep = buildTree(
    graph(
      node('top', { type: 'group' }),
      node('mid', { parent: 'top', type: 'group' }),
      node('leaf', { parent: 'mid' }),
      node('cousin', { parent: 'mid' }),
      node('other', { edges: [{ to: 'leaf', type: 'relates' }] }),
    ),
  );

  it('drags the chain above a match on screen as context, not as a result', () => {
    const projected = projectTree(deep, filter({ neighbourhood: { anchor: 'other', hops: 1 } }));
    expect(ids(projected.matched)).toEqual(['leaf', 'other']);
    expect(ids(projected.contextOnly)).toEqual(['mid', 'top']);
    // Present, nested as they were, and drawn dimmed by the same flag the text
    // filter's containers are drawn by.
    expect(projected.tree.parentOf.get('leaf')).toBe('mid');
    expect(projected.tree.parentOf.get('mid')).toBe('top');
  });

  it('does not expand from a container it only dragged in', () => {
    // `cousin` is `mid`'s other child. `mid` is on screen — but as a
    // container, so it costs no hops and it hands out none: at one hop
    // `cousin` is absent, and it is absent because the ancestor rule is not a
    // free extra step.
    const projected = projectTree(deep, filter({ neighbourhood: { anchor: 'other', hops: 1 } }));
    expect(projected.tree.byId.has('cousin')).toBe(false);
  });

  it('promotes an ancestor to a result once a hop actually reaches it', () => {
    const projected = projectTree(deep, filter({ neighbourhood: { anchor: 'other', hops: 2 } }));
    expect(ids(projected.matched)).toEqual(['leaf', 'mid', 'other']);
    expect(ids(projected.contextOnly)).toEqual(['top']);
    expect(projected.tree.byId.has('cousin')).toBe(false);
  });

  it('holds the containment invariant every projection rests on', () => {
    for (const hops of NEIGHBOURHOOD_HOPS) {
      const projected = projectTree(deep, filter({ neighbourhood: { anchor: 'other', hops } }));
      for (const snap of projected.tree.ordered) {
        const parent = projected.tree.parentOf.get(snap.fm.id)!;
        expect(parent === ROOT || projected.tree.byId.has(parent)).toBe(true);
      }
    }
  });

  it('never walks above a focus root to find one', () => {
    // The scope boundary wins over the ancestor rule, as it does for every
    // other predicate: focused on `mid`, `top` is not available to hold
    // anything up.
    const projected = projectTree(
      deep,
      filter({ neighbourhood: { anchor: 'other', hops: 2 }, root: 'mid' }),
    );
    expect(projected.tree.byId.has('top')).toBe(false);
    expect(projected.tree.parentOf.get('mid')).toBe(ROOT);
  });
});

// ── the recency axis ─────────────────────────────────────────────────────

describe('touchedWithin', () => {
  const NOW = Date.parse('2026-08-28T12:00:00Z');
  const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

  const tree = buildTree(
    graph(
      node('group', { type: 'group', status: 'active', lastActivity: daysAgo(200) }),
      node('fresh', { parent: 'group', lastActivity: daysAgo(2) }),
      node('month', { parent: 'group', lastActivity: daysAgo(20) }),
      node('quarter', { parent: 'group', lastActivity: daysAgo(60) }),
      node('ancient', { parent: 'group', lastActivity: daysAgo(200) }),
      node('never', { parent: 'group' }),
    ),
  );

  const kept = (days: 7 | 30 | 90 | null) =>
    ids(matchNodes(tree, filter({ touchedWithin: days }), NO_FACETS, undefined, NOW));

  it('keeps everything at any, which is where it rests', () => {
    expect(NO_FILTER.touchedWithin).toBeNull();
    expect(kept(null)).toEqual(['ancient', 'fresh', 'group', 'month', 'never', 'quarter']);
  });

  it('keeps only what each window covers', () => {
    expect(kept(7)).toEqual(['fresh']);
    expect(kept(30)).toEqual(['fresh', 'month']);
    expect(kept(90)).toEqual(['fresh', 'month', 'quarter']);
  });

  it('drops a node nothing has ever touched, at every window', () => {
    for (const days of [7, 30, 90] as const) expect(kept(days)).not.toContain('never');
  });

  it('measures the window from the `now` it is given, not from the clock', () => {
    const later = NOW + 100 * 86_400_000;
    expect(
      ids(matchNodes(tree, filter({ touchedWithin: 7 }), NO_FACETS, undefined, later)),
    ).toEqual([]);
  });

  it('compares instants, not text, across offsets', () => {
    // Same moment, written two ways: both are inside a one-day window.
    const utc = buildTree(graph(node('u', { lastActivity: '2026-08-28T02:00:00+00:00' })));
    const offset = buildTree(graph(node('u', { lastActivity: '2026-08-28T12:00:00+10:00' })));
    const at = Date.parse('2026-08-28T03:00:00Z');
    for (const t of [utc, offset]) {
      expect(ids(matchNodes(t, filter({ touchedWithin: 7 }), NO_FACETS, undefined, at))).toEqual([
        'u',
      ]);
    }
  });

  it('is a conjunct: it narrows what the other axes left', () => {
    expect(
      ids(
        matchNodes(
          tree,
          filter({ touchedWithin: 90, types: new Set(['group']) }),
          NO_FACETS,
          undefined,
          NOW,
        ),
      ),
    ).toEqual([]);
    expect(
      ids(
        matchNodes(
          tree,
          filter({ touchedWithin: 90, types: new Set(['feature']) }),
          NO_FACETS,
          undefined,
          NOW,
        ),
      ),
    ).toEqual(['fresh', 'month', 'quarter']);
  });

  it('keeps a quiet ancestor as a dimmed container, not as a result', () => {
    const projection = projectTree(tree, filter({ touchedWithin: 7 }), NO_FACETS, NOW);
    // The group has been quiet for 200 days and is on screen anyway, because
    // xyflow cannot draw a child without its parent.
    expect(ids(projection.matched)).toEqual(['fresh']);
    expect(ids(projection.contextOnly)).toEqual(['group']);
    expect(projection.tree.ordered.map((n) => n.fm.id).sort()).toEqual(['fresh', 'group']);
  });

  it('counts as a predicate, so clear-all and the count anchor see it', () => {
    expect(hasPredicates(filter({ touchedWithin: 30 }))).toBe(true);
    expect(hasPredicates(NO_FILTER)).toBe(false);
    expect(isNarrowed(filter({ touchedWithin: 30 }))).toBe(true);
  });

  it('is part of what makes two filters the same filter', () => {
    expect(sameFilter(filter({ touchedWithin: 30 }), filter({ touchedWithin: 30 }))).toBe(true);
    expect(sameFilter(filter({ touchedWithin: 30 }), filter({ touchedWithin: 7 }))).toBe(false);
    expect(sameFilter(filter({ touchedWithin: 30 }), NO_FILTER)).toBe(false);
  });
});

// ── the two new axes, composed ───────────────────────────────────────────

/**
 * Neighbourhood ∩ recency — "what is live around this spec" — is what the pair
 * was designed for (`01m12sqsep`, notes), and neither axis knows the other
 * exists. Both were built on separate branches against the same `matches`
 * conjunction, so this is the test that says the intersection is real rather
 * than two features that happen to sit in one file.
 */
describe('touchedWithin ∩ neighbourhood', () => {
  const NOW = Date.parse('2026-08-28T12:00:00Z');
  const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

  // A quiet group holding the anchor, one fresh neighbour and one stale one,
  // plus a fresh node that is nowhere near the anchor.
  const tree = buildTree(
    graph(
      node('quiet-group', { type: 'group', status: 'active', lastActivity: daysAgo(300) }),
      node('anchor', {
        parent: 'quiet-group',
        lastActivity: daysAgo(1),
        edges: [
          { to: 'fresh-neighbour', type: 'relates' },
          { to: 'stale-neighbour', type: 'relates' },
        ],
      }),
      node('fresh-neighbour', { parent: 'quiet-group', lastActivity: daysAgo(2) }),
      node('stale-neighbour', { parent: 'quiet-group', lastActivity: daysAgo(300) }),
      node('far-and-fresh', { lastActivity: daysAgo(1) }),
    ),
  );

  const kept = (over: Partial<FilterState>) =>
    ids(matchNodes(tree, filter({ ...over }), NO_FACETS, undefined, NOW));

  it('each axis alone keeps what it should', () => {
    // One hop of the anchor: itself, both its `relates` targets, and its
    // parent — direction-agnostic and status-blind, as the ruling says.
    expect(kept({ neighbourhood: { anchor: 'anchor', hops: 1 } })).toEqual([
      'anchor',
      'fresh-neighbour',
      'quiet-group',
      'stale-neighbour',
    ]);
    expect(kept({ touchedWithin: 7 })).toEqual(['anchor', 'far-and-fresh', 'fresh-neighbour']);
  });

  it('composed, keeps only the fresh nodes near the anchor', () => {
    // The intersection drops both halves' leftovers: the stale neighbour goes
    // because it is quiet, the fresh distant node because it is far.
    expect(
      kept({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 7 }),
    ).toEqual(['anchor', 'fresh-neighbour']);
  });

  it('keeps the quiet ancestor as a dimmed container, not as a result', () => {
    // The group is 300 days quiet AND only on screen because it holds matches
    // up — so it fails both axes and is still drawn, dimmed. That is the same
    // rule both axes inherited from `keepSet`, holding under the intersection.
    const projection = projectTree(
      tree,
      filter({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 7 }),
      NO_FACETS,
      NOW,
    );
    expect(ids(projection.matched)).toEqual(['anchor', 'fresh-neighbour']);
    expect(ids(projection.contextOnly)).toEqual(['quiet-group']);
    expect(projection.tree.ordered.map((n) => n.fm.id).sort()).toEqual([
      'anchor',
      'fresh-neighbour',
      'quiet-group',
    ]);
  });

  it('is symmetric: neither axis can widen what the other narrowed', () => {
    const both = filter({ neighbourhood: { anchor: 'anchor', hops: 3 }, touchedWithin: 90 });
    const near = kept({ neighbourhood: both.neighbourhood });
    const recent = kept({ touchedWithin: 90 });
    const composed = kept(both);
    for (const id of composed) {
      expect(near, `${id} came from the neighbourhood`).toContain(id);
      expect(recent, `${id} came from the window`).toContain(id);
    }
  });

  it('are both part of what makes two filters the same filter', () => {
    expect(
      sameFilter(
        filter({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 30 }),
        filter({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 30 }),
      ),
    ).toBe(true);
    expect(
      sameFilter(
        filter({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 30 }),
        filter({ neighbourhood: { anchor: 'anchor', hops: 1 }, touchedWithin: 7 }),
      ),
    ).toBe(false);
  });
});
