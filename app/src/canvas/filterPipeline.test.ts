import ELK from 'elkjs/lib/elk.bundled.js';
import { describe, expect, it } from 'vitest';
import type { GraphSnapshot } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { buildElkGraph, collectPositions } from './autoLayout.js';
import { composeEdges, composeNodes } from './compose.js';
import {
  NO_FILTER,
  hiddenDescendantCounts,
  hiddenRelationCounts,
  projectTree,
  type FilterState,
} from './filter.js';
import { TEST_CONFIG, containmentBreaks, graph, node } from './fixture.js';
import { CONTAINER_PADDING } from './geometry.js';
import { buildTree, descendantStatusCounts, resolveVisibility } from './tree.js';
import { facetsBySnapshot } from './wayfinder.js';

/**
 * The filter through the whole pipeline, engine included.
 *
 * `filter.test.ts` pins the projection as a value; this pins what the canvas
 * does with it. The two failures worth the cost of a real layout are the ones
 * no unit test can see: ELK refusing a graph that has been re-rooted under it,
 * and a composition that emits a card whose parent is not in the array — which
 * xyflow answers by reading a parent-relative position as an absolute one and
 * dropping the card somewhere off in the void.
 */

/**
 *   a ─ a1 ─ a1x            a1x blocks c1
 *     └ a2                  a2 relates to b1
 *   b ─ b1
 *   c ─ c1
 */
const snapshot: GraphSnapshot = graph(
  node('a', { type: 'group', status: 'todo', title: 'alpha' }),
  node('a1', { parent: 'a', type: 'group', status: 'todo', title: 'alpha one' }),
  node('a1x', {
    parent: 'a1',
    type: 'feature',
    status: 'active',
    title: 'the deep one',
    edges: [{ to: 'c1', type: 'blocks' }],
  }),
  node('a2', {
    parent: 'a',
    type: 'doc',
    status: 'done',
    title: 'alpha two',
    edges: [{ to: 'b1', type: 'relates' }],
  }),
  node('b', { type: 'group', status: 'todo', title: 'beta' }),
  node('b1', { parent: 'b', type: 'feature', status: 'active', title: 'beta one' }),
  node('c', { type: 'group', status: 'todo', title: 'gamma' }),
  node('c1', { parent: 'c', type: 'feature', status: 'todo', title: 'gamma one' }),
);

const tree = buildTree(snapshot);
const fullCounts = descendantStatusCounts(tree);

const filter = (over: Partial<FilterState> = {}): FilterState => ({ ...NO_FILTER, ...over });

/**
 * Everything the canvas does between a snapshot and a rendered array.
 *
 * The graph is a parameter so a test about one predicate can bring the nodes
 * that predicate is about, without adding them to the fixture above and
 * renumbering every count in the file.
 */
async function render(
  state: FilterState,
  collapsed: ReadonlySet<string> = new Set(),
  source: GraphSnapshot = snapshot,
) {
  const world = source === snapshot ? tree : buildTree(source);
  const worldCounts = source === snapshot ? fullCounts : descendantStatusCounts(world);
  // Resolved once and handed to the filter, the engine and the composition —
  // the canvas's own arrangement, so this pins that too.
  const facets = facetsBySnapshot(source, TEST_CONFIG);
  const projection = projectTree(world, state, facets);
  const viewTree = projection.tree;
  const { visible, representative } = resolveVisibility(viewTree, collapsed);
  const edges = composeEdges(source, representative);
  const counts = descendantStatusCounts(viewTree);
  const laid = await new ELK().layout(
    structuredClone(buildElkGraph({ tree: viewTree, visible, collapsed, edges, facets })),
  );
  const nodes = composeNodes({
    tree: viewTree,
    visible,
    collapsed,
    counts,
    positions: new Map(Object.entries(collectPositions(laid))),
    selectedId: null,
    contextOnly: projection.contextOnly,
    hiddenDescendants: hiddenDescendantCounts(worldCounts, counts),
    hiddenRelations: hiddenRelationCounts(source, world, new Set(viewTree.byId.keys())),
    facets,
  });
  return { nodes, edges, projection };
}

const idsOf = (nodes: readonly { id: string }[]) => nodes.map((n) => n.id).sort();
const find = (nodes: Awaited<ReturnType<typeof render>>['nodes'], id: string) =>
  nodes.find((n) => n.id === id);

describe('focus re-roots the rendered canvas', () => {
  it('renders the focused node as an xyflow root and its subtree below it', async () => {
    const { nodes } = await render(filter({ root: 'a1' }));
    expect(idsOf(nodes)).toEqual(['a1', 'a1x']);
    expect(find(nodes, 'a1')?.parentId).toBeUndefined();
    expect(find(nodes, 'a1x')?.parentId).toBe('a1');
  });

  it('leaves ancestors and siblings out of the array entirely', async () => {
    const { nodes } = await render(filter({ root: 'a1' }));
    // Absence, not dimming: there is nothing here to have faded.
    for (const gone of ['a', 'a2', 'b', 'b1', 'c', 'c1']) {
      expect(find(nodes, gone)).toBeUndefined();
    }
  });

  it('holds the containment invariant after re-rooting', async () => {
    const { nodes } = await render(filter({ root: 'a' }));
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('lays the subtree out as its own graph rather than where it used to sit', async () => {
    // Re-rooted means re-laid: the old canvas had `a1` nested two deep and
    // offset by its ancestors' padding; alone, it sits at the root's own
    // padding and no deeper. Said against the padding rather than as a number,
    // because what the top padding reserves is the container header, and that
    // has changed height once already.
    const { nodes } = await render(filter({ root: 'a1' }));
    const root = find(nodes, 'a1')!;
    expect(root.position.x).toBeLessThanOrEqual(CONTAINER_PADDING.left);
    expect(root.position.y).toBeLessThanOrEqual(CONTAINER_PADDING.top);
  });

  it('drops a relation that leaves the focused subtree, and counts it instead', async () => {
    const { nodes, edges } = await render(filter({ root: 'a' }));
    // a1x blocks c1, and c1 is outside the focus.
    expect(edges.find((e) => e.target === 'c1')).toBeUndefined();
    expect(find(nodes, 'a1x')?.data.hiddenRelations).toBe(1);
    // a2 relates to b1, also outside.
    expect(find(nodes, 'a2')?.data.hiddenRelations).toBe(1);
  });
});

describe('a match brings its ancestors, and they are drawn as context', () => {
  it('renders the chain that holds the match up', async () => {
    const { nodes } = await render(filter({ text: 'the deep one' }));
    expect(idsOf(nodes)).toEqual(['a', 'a1', 'a1x']);
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('marks the chain as context and the match as a result', async () => {
    const { nodes } = await render(filter({ text: 'the deep one' }));
    expect(find(nodes, 'a')?.data.context).toBe(true);
    expect(find(nodes, 'a1')?.data.context).toBe(true);
    expect(find(nodes, 'a1x')?.data.context).toBe(false);
  });

  it('keeps the ancestors as containers, so the match has something to sit in', async () => {
    const { nodes } = await render(filter({ text: 'the deep one' }));
    expect(find(nodes, 'a')?.type).toBe('orkGroup');
    expect(find(nodes, 'a1')?.type).toBe('orkGroup');
    expect(find(nodes, 'a1x')?.type).toBe('ork');
  });

  it('never emits a card whose parent it did not emit, whatever is filtered', async () => {
    // The invariant with real consequences: xyflow reads an unresolvable
    // parentId's position as absolute and puts the card nowhere near its group.
    const cases: FilterState[] = [
      filter({ text: 'one' }),
      filter({ text: 'alpha' }),
      filter({ statuses: new Set(['active']) }),
      filter({ statuses: new Set(['todo', 'done']) }),
      filter({ types: new Set(['feature']) }),
      filter({ types: new Set(['group']) }),
      filter({ root: 'a', types: new Set(['feature']) }),
      filter({ root: 'b' }),
      filter({ root: 'a1', statuses: new Set(['active']) }),
    ];
    for (const state of cases) {
      for (const collapsed of [new Set<string>(), new Set(['a']), new Set(['a', 'a1'])]) {
        const { nodes } = await render(state, collapsed);
        const emitted = new Set(nodes.map((n) => n.id));
        for (const flow of nodes) {
          if (flow.parentId) expect(emitted.has(flow.parentId)).toBe(true);
        }
        expect(containmentBreaks(nodes), JSON.stringify({ ...state, statuses: [...state.statuses], types: [...state.types] })).toEqual([]);
      }
    }
  });
});

describe('the needs-you facet through the pipeline', () => {
  /**
   *   map ─ ready    decision, hitl, unblocked  ← the only match
   *       ├ stuck    decision, hitl, blocked by `wall`
   *       └ quiet    decision, no flag
   *   wall           blocks `stuck`
   */
  const waiting: GraphSnapshot = graph(
    node('map', { type: 'group', title: 'the map' }),
    node('ready', {
      parent: 'map',
      type: 'decision',
      status: 'proposed',
      meta: { hitl: 'yes' },
      title: 'palette',
    }),
    node('stuck', {
      parent: 'map',
      type: 'decision',
      status: 'proposed',
      meta: { hitl: 'yes' },
      blockers: ['wall'],
      title: 'schema',
    }),
    node('quiet', { parent: 'map', type: 'decision', status: 'proposed', title: 'naming' }),
    node('wall', { type: 'feature', status: 'active', edges: [{ to: 'stuck', type: 'blocks' }] }),
  );

  it('keeps the one startable ticket and the group holding it up', async () => {
    const { nodes, projection } = await render(filter({ needsMe: true }), new Set(), waiting);
    // The map is on screen because xyflow cannot place a child without its
    // parent — as context, not as a result. That is the projection doing its
    // ordinary job for a predicate it knows nothing about.
    expect(idsOf(nodes)).toEqual(['map', 'ready']);
    expect([...projection.matched]).toEqual(['ready']);
    expect([...projection.contextOnly]).toEqual(['map']);
  });

  it('emits no card whose parent it left out, and none outside its group', async () => {
    for (const collapsed of [new Set<string>(), new Set(['map'])]) {
      const { nodes } = await render(filter({ needsMe: true }), collapsed, waiting);
      const emitted = new Set(nodes.map((n) => n.id));
      for (const flow of nodes) {
        if (flow.parentId) expect(emitted.has(flow.parentId)).toBe(true);
      }
      expect(containmentBreaks(nodes)).toEqual([]);
    }
  });

  it('draws nothing at all when it is on and nothing is waiting', async () => {
    const none = graph(node('map', { type: 'group' }), node('quiet', { parent: 'map', type: 'decision' }));
    const { nodes } = await render(filter({ needsMe: true }), new Set(), none);
    expect(nodes).toEqual([]);
  });
});

describe('the frontier toggle through the pipeline', () => {
  /**
   *   camp ─ take    feature, todo, unblocked   ← the only takeable node
   *        ├ stuck   feature, todo, blocked by `wall`
   *        └ landed  feature, done
   *   wall           blocks `stuck`
   */
  const camp: GraphSnapshot = graph(
    node('camp', { type: 'group', title: 'the camp' }),
    node('take', { parent: 'camp', type: 'feature', status: 'todo', title: 'takeable' }),
    node('stuck', {
      parent: 'camp',
      type: 'feature',
      status: 'todo',
      blockers: ['wall'],
      title: 'walled off',
    }),
    node('landed', { parent: 'camp', type: 'feature', status: 'done', title: 'already landed' }),
    node('wall', { type: 'feature', status: 'active', edges: [{ to: 'stuck', type: 'blocks' }] }),
  );

  it('keeps the takeable node and the group holding it up, with honest counts', async () => {
    const { nodes, projection } = await render(filter({ frontier: true }), new Set(), camp);
    expect(idsOf(nodes)).toEqual(['camp', 'take']);
    expect([...projection.matched]).toEqual(['take']);
    expect([...projection.contextOnly]).toEqual(['camp']);
    // The group really holds three; this view of it holds one. The badge says
    // what expanding reveals and the count beside it says what was taken.
    expect(find(nodes, 'camp')?.data.hiddenDescendants).toBe(2);
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('draws an empty canvas, not an error, when the frontier is empty', async () => {
    const spent = graph(
      node('camp', { type: 'group' }),
      node('landed', { parent: 'camp', type: 'feature', status: 'done' }),
    );
    const { nodes } = await render(filter({ frontier: true }), new Set(), spent);
    expect(nodes).toEqual([]);
  });

  it('intersects with the facets and the search rather than widening them', async () => {
    // Composed, not special-cased: a status the takeable node does not have
    // answers with nothing, and a text it does have answers with it alone.
    const wrongStatus = await render(
      filter({ frontier: true, statuses: new Set(['done']) }),
      new Set(),
      camp,
    );
    expect(wrongStatus.nodes).toEqual([]);
    const withText = await render(filter({ frontier: true, text: 'takeable' }), new Set(), camp);
    expect(idsOf(withText.nodes)).toEqual(['camp', 'take']);
    const wrongType = await render(
      filter({ frontier: true, types: new Set(['group']) }),
      new Set(),
      camp,
    );
    expect(wrongType.nodes).toEqual([]);
  });
});

describe('the hide-archived toggle through the pipeline', () => {
  /**
   *   shelf ─ live    feature, active
   *         ├ boxed   feature, done, archived
   *         └ kept    feature, done
   */
  const shelf: GraphSnapshot = graph(
    node('shelf', { type: 'group', title: 'the shelf' }),
    node('live', { parent: 'shelf', type: 'feature', status: 'active', title: 'still going' }),
    node('boxed', {
      parent: 'shelf',
      type: 'feature',
      status: 'done',
      archived: true,
      title: 'put away',
    }),
    node('kept', { parent: 'shelf', type: 'feature', status: 'done', title: 'done, not boxed' }),
  );

  it('leaves archived on screen when it is off, which is the untouched default', async () => {
    const { nodes } = await render(NO_FILTER, new Set(), shelf);
    expect(idsOf(nodes)).toEqual(['boxed', 'kept', 'live', 'shelf']);
  });

  it('takes archived off the canvas when engaged, and counts what it took', async () => {
    const { nodes } = await render(filter({ hideArchived: true }), new Set(), shelf);
    expect(idsOf(nodes)).toEqual(['kept', 'live', 'shelf']);
    expect(find(nodes, 'shelf')?.data.hiddenDescendants).toBe(1);
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('composes with status: done-but-not-archived is the difference it draws', async () => {
    const { nodes, projection } = await render(
      filter({ hideArchived: true, statuses: new Set(['done']) }),
      new Set(),
      shelf,
    );
    expect(idsOf(nodes)).toEqual(['kept', 'shelf']);
    expect([...projection.matched]).toEqual(['kept']);
    expect([...projection.contextOnly]).toEqual(['shelf']);
  });
});

describe('the hidden-by-default types through the pipeline', () => {
  /**
   *   map ─ work    feature, active
   *       ├ rec     session, hidden by default
   *       └ note    doc
   */
  const mapped: GraphSnapshot = graph(
    node('map', { type: 'group', title: 'the map' }),
    node('work', { parent: 'map', type: 'feature', status: 'active', title: 'the work' }),
    node('rec', { parent: 'map', type: 'session', title: 'close-out record' }),
    node('note', { parent: 'map', type: 'doc', status: 'planned', title: 'a note' }),
  );

  it('starts without the hidden type, and counts what the default took', async () => {
    // The pre-engaged state the canvas assembles from config: the session is
    // absent, and the badge on the map says one descendant is held back — the
    // honest count the ruling requires, from the ordinary projection.
    const { nodes } = await render(filter({ hiddenTypes: new Set(['session']) }), new Set(), mapped);
    expect(idsOf(nodes)).toEqual(['map', 'note', 'work']);
    expect(find(nodes, 'map')?.data.hiddenDescendants).toBe(1);
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('one click reveals: disengaging the filter is the whole mechanism', async () => {
    const { nodes } = await render(filter(), new Set(), mapped);
    expect(idsOf(nodes)).toEqual(['map', 'note', 'rec', 'work']);
    expect(find(nodes, 'map')?.data.hiddenDescendants).toBe(0);
  });

  it('composes with the other predicates rather than special-casing', async () => {
    const { nodes } = await render(
      filter({ hiddenTypes: new Set(['session']), statuses: new Set(['active']) }),
      new Set(),
      mapped,
    );
    expect(idsOf(nodes)).toEqual(['map', 'work']);
  });
});

describe('counts stay honest under a filter', () => {
  it('badges what expanding will actually reveal, and says what it is holding back', async () => {
    const { nodes } = await render(filter({ statuses: new Set(['active']) }), new Set(['a']));
    const a = find(nodes, 'a')!;
    // `a` really holds a1, a1x and a2; this view of it holds a1 and a1x.
    expect(a.data.counts.total).toBe(2);
    expect(a.data.hiddenDescendants).toBe(1);
    expect(a.data.counts.total + a.data.hiddenDescendants).toBe(fullCounts.get('a')!.total);
  });

  it('counts nothing hidden when nothing is filtered', async () => {
    const { nodes } = await render(NO_FILTER, new Set(['a']));
    const a = find(nodes, 'a')!;
    expect(a.data.counts.total).toBe(3);
    expect(a.data.hiddenDescendants).toBe(0);
    expect(a.data.hiddenRelations).toBe(0);
  });

  it('says so when the filter emptied a container that now looks like a leaf', async () => {
    const { nodes } = await render(filter({ types: new Set(['group']) }));
    const a1 = find(nodes, 'a1')!;
    // Nothing under it survives, so it composes as a card — but it is not a leaf.
    expect(a1.type).toBe('ork');
    expect(a1.data.collapsed).toBe(false);
    expect(a1.data.hiddenDescendants).toBe(1);
  });

  it('still lifts a relation onto a collapsed group, and still counts it', async () => {
    // Collapse and filter are different boundaries: collapse hides something
    // that is genuinely inside the card standing in for it, so the line lifts.
    const { edges } = await render(NO_FILTER, new Set(['c']));
    const lifted = edges.find((e) => e.source === 'a1x');
    expect(lifted?.target).toBe('c');
    expect(lifted?.lifted).toBe(true);
    expect(lifted?.count).toBe(1);
  });

  it('does not let a filtered-out node lift onto anything', async () => {
    // `c1` is filtered out and `c` survives as nothing at all, so there is no
    // card that honestly stands for the far end — the line goes, the count stays.
    const { nodes, edges } = await render(filter({ statuses: new Set(['active']) }));
    expect(edges.find((e) => e.source === 'a1x')).toBeUndefined();
    expect(find(nodes, 'c')).toBeUndefined();
    expect(find(nodes, 'a1x')?.data.hiddenRelations).toBe(1);
  });

  it('counts a hidden relation on the far end when the near end is filtered out', async () => {
    const { nodes } = await render(filter({ types: new Set(['feature']) }));
    // a2 (a doc) is gone; b1 survives and is still related to something.
    expect(find(nodes, 'a2')).toBeUndefined();
    expect(find(nodes, 'b1')?.data.hiddenRelations).toBe(1);
  });

  it('leaves both ends drawn and uncounted when both survive', async () => {
    const { nodes, edges } = await render(filter({ root: ROOT }));
    expect(edges.map((e) => e.id).sort()).toEqual(['a1x|blocks|c1', 'a2|relates|b1']);
    for (const flow of nodes) expect(flow.data.hiddenRelations).toBe(0);
  });
});

describe('the filters compose', () => {
  it('intersects text, status and focus', async () => {
    const { nodes } = await render(
      filter({ root: 'a', statuses: new Set(['active']), text: 'deep' }),
    );
    expect(idsOf(nodes)).toEqual(['a', 'a1', 'a1x']);
  });

  it('answers an unmatchable filter with an empty canvas rather than a wrong one', async () => {
    const { nodes } = await render(filter({ text: 'no node says this' }));
    expect(nodes).toEqual([]);
  });

  it('composes with collapse, which still hides what is under it', async () => {
    const { nodes } = await render(filter({ statuses: new Set(['active']) }), new Set(['a1']));
    expect(idsOf(nodes)).toEqual(['a', 'a1', 'b', 'b1']);
    expect(find(nodes, 'a1')?.data.collapsed).toBe(true);
    expect(find(nodes, 'a1')?.data.counts.total).toBe(1);
  });
});
