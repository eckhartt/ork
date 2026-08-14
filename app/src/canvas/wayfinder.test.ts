import { describe, expect, it } from 'vitest';
import { Graph, toSnapshot, type OrkConfig, type OrkNode } from '@ork/core/types';
import { NO_FILTER, projectTree } from './filter.js';
import { TEST_CONFIG, graph, node } from './fixture.js';
import { buildTree } from './tree.js';
import {
  chipsBySnapshot,
  facetsBySnapshot,
  facetsOf,
  HITL_KEY,
  metaChips,
  needsMeCount,
} from './wayfinder.js';

/**
 * The derivation the canvas draws its planning states from.
 *
 * Built on real snapshots rather than hand-written `derived` blocks. The
 * frontier is core's `isTakeable` now, and half of what it reads — is anything
 * blocking this, what category is this status — is computed on the other side
 * of the wire; a test that stubbed `derived` would pass with the two halves
 * disagreeing, which is the only interesting way this can be wrong.
 *
 * The config is the seed taxonomy, because that is the other half of the
 * answer: which types are actionable and which of their names mean `todo` are
 * facts about the repo, not about this file.
 */

const TICKET = '01TTTTTTTTTTTTTTTTTTTTTTTT';
const BLOCKER = '01BBBBBBBBBBBBBBBBBBBBBBBB';
const OTHER = '01OOOOOOOOOOOOOOOOOOOOOOOO';

/** The four types the seed config marks actionable — the whole frontier. */
const ACTIONABLE = ['feature', 'bug', 'spike', 'decision'] as const;
/** And the four it does not. A doc is findings; a group is scope. */
const UNACTIONABLE = ['doc', 'research', 'group', 'session'] as const;

function mk(
  id: string,
  fm: {
    type?: string;
    status?: string;
    blocks?: string[];
    meta?: Record<string, unknown>;
    archived?: boolean;
  } = {},
): OrkNode {
  return {
    fm: {
      id,
      type: fm.type ?? 'decision',
      title: id,
      status: fm.status ?? 'proposed',
      ...(fm.archived ? { archived: true as const } : {}),
      ...(fm.blocks ? { edges: fm.blocks.map((to) => ({ to, type: 'blocks' })) } : {}),
      ...(fm.meta ? { meta: fm.meta } : {}),
    },
    body: '',
    file: `nodes/${id}.md`,
  };
}

/** The facets of `id`, derived the way the daemon derives them. */
function facets(...nodes: OrkNode[]) {
  const snapshot = toSnapshot(Graph.fromNodes(nodes, [], TEST_CONFIG));
  const snap = snapshot.nodes.find((n) => n.fm.id === TICKET);
  if (!snap) throw new Error('the ticket under test is not in the snapshot');
  return facetsOf(snap, TEST_CONFIG);
}

/** The type's first-listed name — where a node of it is born. */
const todoNameOf = (type: string): string => TEST_CONFIG.types[type]!.statuses![0]!.name;

describe('frontier', () => {
  it('is an actionable node at a todo status that nothing is holding up', () => {
    expect(facets(mk(TICKET))).toEqual({ frontier: true, blockedBy: 0, needsMe: false });
  });

  it.each(ACTIONABLE)('lights a takeable %s', (type) => {
    // The accent used to light decisions and nothing else, by a hardcode this
    // file owned. Under the ruled definition it lights every type the config
    // marks actionable — a visible widening on existing maps, and the point.
    expect(facets(mk(TICKET, { type, status: todoNameOf(type) })).frontier).toBe(true);
  });

  it.each(UNACTIONABLE)('never lights a %s, however open and unblocked', (type) => {
    expect(facets(mk(TICKET, { type, status: todoNameOf(type) })).frontier).toBe(false);
  });

  it('lights every actionable type on one map at once', () => {
    // The map a person actually looks at: four takeable tickets of four types,
    // and the accent has to be on all four rather than on the one this file
    // used to name.
    const map = ACTIONABLE.map((type, i) =>
      node(`0${i}${type.toUpperCase().padEnd(24, 'X')}`, {
        type,
        status: todoNameOf(type),
      }),
    );
    const lit = facetsBySnapshot(graph(...map), TEST_CONFIG);
    expect([...lit.values()].map((f) => f.frontier)).toEqual([true, true, true, true]);
  });

  it.each(['proposed', 'deciding', 'ruled', 'moot'])('is only the todo category (%s)', (status) => {
    expect(facets(mk(TICKET, { status })).frontier).toBe(status === 'proposed');
  });

  it('is not a claimed node, whatever its status still says', () => {
    // The bug this closes: the canvas assumed a claim implies an active status
    // and tested the status alone, so a node someone had taken but not moved
    // went on glowing as available work. The claim is the `claimed` meta key
    // and nothing else, exactly as the CLI has always had it.
    expect(facets(mk(TICKET, { meta: { claimed: 'opus-3' } })).frontier).toBe(false);
    expect(facets(mk(TICKET, { meta: { claimed: 'opus-3' } })).blockedBy).toBe(0);
  });

  it.each([
    ['', true],
    [false, true],
    [null, true],
    ['opus-3', false],
  ])('reads claimed: %o as frontier: %s', (claimed, frontier) => {
    expect(facets(mk(TICKET, { meta: { claimed } })).frontier).toBe(frontier);
  });

  it('is not an archived node', () => {
    expect(facets(mk(TICKET, { archived: true })).frontier).toBe(false);
  });

  it('comes back when the node is restored', () => {
    // Archiving no longer touches the status, so restoring is the whole of the
    // reversal: the node returns to the frontier it left.
    expect(facets(mk(TICKET, { archived: true })).frontier).toBe(false);
    expect(facets(mk(TICKET)).frontier).toBe(true);
  });

  it('is nothing at all before the daemon has said hello', () => {
    // Which types are actionable is in the config. With none, the honest answer
    // is that nothing is known to be takeable — not that everything is.
    const snap = node(TICKET, { type: 'feature', status: 'todo' });
    expect(facetsOf(snap, null)).toEqual({ frontier: false, blockedBy: 0, needsMe: false });
  });

  it('is not a status that belongs to no vocabulary at all', () => {
    // A node the validator has already reported. It has no category, so it is
    // in no category — least of all `todo`. (A *legacy* name is a different
    // case: core still maps `idea` to `todo` so that an unmigrated branch goes
    // on working, and that clause goes with the migration, not with this file.)
    expect(facets(mk(TICKET, { status: 'somebodys-typo' })).frontier).toBe(false);
  });

  describe('and what a blocker does to it', () => {
    it.each([
      ['proposed', false],
      ['deciding', false],
      ['ruled', true],
      ['moot', true],
    ])('a %s blocker leaves it frontier: %s', (status, frontier) => {
      // Terminal is terminal: a dropped blocker has stopped blocking exactly
      // like a done one, which is the categories doing the work.
      expect(facets(mk(TICKET), mk(BLOCKER, { status, blocks: [TICKET] })).frontier).toBe(
        frontier,
      );
    });

    it('an archived blocker has stopped blocking', () => {
      expect(
        facets(mk(TICKET), mk(BLOCKER, { status: 'proposed', archived: true, blocks: [TICKET] }))
          .frontier,
      ).toBe(true);
    });

    it('takes a ticket off the frontier for as long as one blocker is open', () => {
      const result = facets(
        mk(TICKET),
        mk(BLOCKER, { status: 'ruled', blocks: [TICKET] }),
        mk(OTHER, { status: 'deciding', blocks: [TICKET] }),
      );
      expect(result).toEqual({ frontier: false, blockedBy: 1, needsMe: false });
    });

    it('ignores a relation that is not a blocks edge', () => {
      const relating = mk(OTHER, { status: 'deciding' });
      relating.fm.edges = [{ to: TICKET, type: 'relates' }];
      expect(facets(mk(TICKET), relating)).toEqual({ frontier: true, blockedBy: 0, needsMe: false });
    });

    it('ignores an outgoing blocks edge — blocking is not being blocked', () => {
      expect(facets(mk(TICKET, { blocks: [OTHER] }), mk(OTHER))).toEqual({
        frontier: true,
        blockedBy: 0,
        needsMe: false,
      });
    });
  });
});

describe('blockedBy', () => {
  it('counts open blockers and nothing else', () => {
    expect(
      facets(
        mk(TICKET),
        mk(BLOCKER, { status: 'proposed', blocks: [TICKET] }),
        mk(OTHER, { status: 'deciding', blocks: [TICKET] }),
        mk('01DDDDDDDDDDDDDDDDDDDDDDDD', { status: 'ruled', blocks: [TICKET] }),
        mk('01AAAAAAAAAAAAAAAAAAAAAAAA', { status: 'proposed', archived: true, blocks: [TICKET] }),
      ).blockedBy,
    ).toBe(2);
  });

  it('is zero for a node nothing points at', () => {
    expect(facets(mk(TICKET, { type: 'feature', status: 'todo' })).blockedBy).toBe(0);
  });

  it('counts blockers of any type — only the edge and the status matter', () => {
    expect(
      facets(
        mk(TICKET, { type: 'feature', status: 'todo' }),
        mk(BLOCKER, { type: 'doc', status: 'draft', blocks: [TICKET] }),
      ).blockedBy,
    ).toBe(1);
  });

  it('is counted with no config, where the frontier is not', () => {
    // It is a fact about the snapshot rather than about the taxonomy, so the
    // blocked chip is drawn correctly from the first frame.
    const snap = node(TICKET, { blockers: [BLOCKER, OTHER] });
    expect(facetsOf(snap, null).blockedBy).toBe(2);
  });
});

describe('needs me', () => {
  const hitl = (over: Parameters<typeof mk>[1] = {}) =>
    mk(TICKET, { meta: { [HITL_KEY]: 'yes' }, ...over });

  it('is the flag and the frontier together', () => {
    expect(facets(hitl())).toEqual({ frontier: true, blockedBy: 0, needsMe: true });
  });

  it.each(ACTIONABLE)('widens with the frontier: a flagged %s', (type) => {
    // It is defined as hitl ∧ takeable, so widening the second widens the
    // first. Stated as a test because it is a visible change on existing maps.
    expect(facets(hitl({ type, status: todoNameOf(type) })).needsMe).toBe(true);
  });

  it('is not the flag on a ticket something is blocking', () => {
    // The intersection is the whole point: a flagged ticket three blockers deep
    // is not something anybody can act on today, and a "needs you" that keeps
    // showing it is a "needs you" people stop reading.
    expect(facets(hitl(), mk(BLOCKER, { status: 'deciding', blocks: [TICKET] })).needsMe).toBe(
      false,
    );
  });

  it('comes back once the blocker closes', () => {
    expect(facets(hitl(), mk(BLOCKER, { status: 'ruled', blocks: [TICKET] })).needsMe).toBe(true);
  });

  it('is not the flag on a ticket somebody has already claimed', () => {
    expect(facets(hitl({ meta: { [HITL_KEY]: 'yes', claimed: 'opus-3' } })).needsMe).toBe(false);
  });

  it('is not the flag on an archived ticket', () => {
    expect(facets(hitl({ archived: true })).needsMe).toBe(false);
  });

  it.each(['deciding', 'ruled', 'moot'])('is not the flag on a %s ticket', (status) => {
    expect(facets(hitl({ status })).needsMe).toBe(false);
  });

  it('is not the flag on a type that has no frontier', () => {
    expect(facets(hitl({ type: 'doc', status: 'planned' })).needsMe).toBe(false);
  });

  it('is not a frontier ticket that never asked for anyone', () => {
    expect(facets(mk(TICKET)).needsMe).toBe(false);
    expect(facets(mk(TICKET, { meta: { ticket: 'research' } })).needsMe).toBe(false);
  });

  it.each([
    ['yes', true],
    ['YES', true],
    ['  yes  ', true],
    ['true', true],
    [true, true],
    ['no', false],
    [false, false],
    ['', false],
    ['maybe', false],
    [1, false],
  ])('reads %o as %s', (value, expected) => {
    // `yes` as written in the ruling, plus the boolean someone gets by writing
    // `hitl: true` — a flag that meant nothing because of the quoting is the
    // kind of thing nobody ever finds.
    expect(facets(mk(TICKET, { meta: { [HITL_KEY]: value } })).needsMe).toBe(expected);
  });
});

describe('facets across a snapshot', () => {
  it('holds every node, so a missing entry is never mistaken for a fact', () => {
    const snapshot = graph(
      node('a', { type: 'feature', status: 'todo' }),
      node('b', { type: 'doc', status: 'planned' }),
    );
    const all = facetsBySnapshot(snapshot, TEST_CONFIG);
    expect([...all.keys()]).toEqual(['a', 'b']);
    expect(all.get('a')!.frontier).toBe(true);
    expect(all.get('b')!.frontier).toBe(false);
  });

  it('lights nothing with no config', () => {
    const all = facetsBySnapshot(graph(node('a', { type: 'feature', status: 'todo' })), null);
    expect(all.get('a')).toEqual({ frontier: false, blockedBy: 0, needsMe: false });
  });
});

describe('needs-me count', () => {
  /** A takeable node with the flag: what the dock badge exists to count. */
  const flagged = (id: string, over: Parameters<typeof node>[1] = {}) =>
    node(id, { meta: { [HITL_KEY]: 'yes' }, ...over });

  it('counts the flagged, takeable nodes and nothing else', () => {
    const snapshot = graph(
      flagged('a'),
      flagged('b', { blocked: true }),
      flagged('c', { meta: { [HITL_KEY]: 'yes', claimed: 'opus-3' } }),
      node('d'),
    );
    // One: the blocked flag is not actionable today, the claimed one is
    // somebody else's, and the frontier node never asked for anyone.
    expect(needsMeCount(snapshot, TEST_CONFIG)).toBe(1);
  });

  it('does not count an archived flag — takeable already excludes it', () => {
    expect(needsMeCount(graph(flagged('a', { archived: true })), TEST_CONFIG)).toBe(0);
  });

  it('counts a hidden-by-default type the canvas starts without', () => {
    // The badge is the whole graph's answer. A repo may hide a type from the
    // resting canvas and still flag its tickets for a person — the canvas not
    // showing it is exactly why the dock has to.
    const config: OrkConfig = {
      ...TEST_CONFIG,
      types: {
        ...TEST_CONFIG.types,
        chore: {
          statuses: [{ name: 'todo', category: 'todo' }],
          actionable: true,
          hiddenByDefault: true,
        },
      },
    };
    const snapshot = graph(flagged('a', { type: 'chore', status: 'todo', config }));
    expect(needsMeCount(snapshot, config)).toBe(1);
  });

  it('is the raw snapshot’s answer even when a filter empties the canvas', () => {
    // The badge cannot take a filter — the signature has nowhere to put one —
    // and this is that fact doing its job: a view narrowed to nothing while
    // the dock still says two people-shaped tickets are waiting.
    const snapshot = graph(flagged('a'), flagged('b'));
    const facets = facetsBySnapshot(snapshot, TEST_CONFIG);
    const view = projectTree(
      buildTree(snapshot),
      { ...NO_FILTER, statuses: new Set(['done']) },
      facets,
    );
    expect(view.tree.byId.size).toBe(0);
    expect(needsMeCount(snapshot, TEST_CONFIG)).toBe(2);
  });

  it('counts exactly the nodes the needs-you accent lights', () => {
    // One derivation, stated as a test: whatever the fixtures, the dock's
    // number and the amber cards may never disagree.
    const snapshot = graph(flagged('a'), node('b'), flagged('c', { blocked: true }));
    const lit = [...facetsBySnapshot(snapshot, TEST_CONFIG).values()].filter(
      (f) => f.needsMe,
    ).length;
    expect(needsMeCount(snapshot, TEST_CONFIG)).toBe(lit);
  });

  it('is zero before the daemon has said hello', () => {
    expect(needsMeCount(graph(flagged('a')), null)).toBe(0);
  });
});

describe('meta chips', () => {
  const configWith = (chips: Record<string, string[] | undefined>): OrkConfig => ({
    edgeTypes: ['relates', 'blocks'],
    types: Object.fromEntries(
      Object.entries(chips).map(([type, keys]) => [type, keys ? { chips: keys } : {}]),
    ),
  });

  const ticketConfig = configWith({ decision: ['ticket', 'claimed'], feature: undefined });

  it('draws the keys the type asked for, in the order it asked for them', () => {
    const snap = node('a', {
      type: 'decision',
      status: 'proposed',
      meta: { claimed: 'opus-3', ticket: 'research' },
    });
    // Config order, not the order the node happens to store them in — the repo
    // decides which of its own keys reads first.
    expect(metaChips(snap, ticketConfig)).toEqual([
      { key: 'ticket', value: 'research' },
      { key: 'claimed', value: 'opus-3' },
    ]);
  });

  it('skips a listed key the node does not carry', () => {
    const snap = node('a', { type: 'decision', status: 'proposed', meta: { ticket: 'grilling' } });
    expect(metaChips(snap, ticketConfig)).toEqual([{ key: 'ticket', value: 'grilling' }]);
  });

  it('treats an empty value as absent', () => {
    // `claimed:` with nothing after it is YAML for an empty key, and a chip
    // reading "claimed: null" would say the opposite of what that means.
    const snap = node('a', {
      type: 'decision',
      status: 'proposed',
      meta: { ticket: null, claimed: '' },
    });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing for a type that listed no chips', () => {
    const snap = node('a', { type: 'feature', meta: { ticket: 'task', claimed: 'me' } });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing for a type the config has never heard of', () => {
    const snap = node('a', { type: 'invented', status: 'todo', meta: { ticket: 'task' } });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing before the daemon has said hello', () => {
    expect(
      metaChips(node('a', { type: 'decision', status: 'proposed', meta: { ticket: 'task' } }), null),
    ).toEqual([]);
  });

  it('renders non-string values rather than dropping them', () => {
    const snap = node('a', {
      type: 'decision',
      status: 'proposed',
      meta: { ticket: 7, claimed: true },
    });
    expect(metaChips(snap, ticketConfig)).toEqual([
      { key: 'ticket', value: '7' },
      { key: 'claimed', value: 'true' },
    ]);
  });

  it('renders a nested value compactly instead of as [object Object]', () => {
    const snap = node('a', { type: 'decision', status: 'proposed', meta: { ticket: { by: 'me' } } });
    expect(metaChips(snap, ticketConfig)).toEqual([{ key: 'ticket', value: '{"by":"me"}' }]);
  });

  describe('across a snapshot', () => {
    it('holds only the nodes with something to draw', () => {
      const chips = chipsBySnapshot(
        graph(
          node('a', { type: 'decision', status: 'proposed', meta: { ticket: 'task' } }),
          node('b', { type: 'decision', status: 'proposed' }),
          node('c', { type: 'feature', meta: { ticket: 'task' } }),
        ),
        ticketConfig,
      );
      expect([...chips.keys()]).toEqual(['a']);
    });

    it('is empty for a config that declares no chips anywhere', () => {
      // The requirement behind "absent field renders exactly as today": every
      // lookup downstream misses, so every card composes and sizes as before.
      const chips = chipsBySnapshot(
        graph(node('a', { type: 'decision', status: 'proposed', meta: { ticket: 'task' } })),
        configWith({ decision: undefined }),
      );
      expect(chips.size).toBe(0);
    });

    it('is empty with no config at all', () => {
      expect(
        chipsBySnapshot(
          graph(node('a', { type: 'decision', status: 'proposed', meta: { ticket: 'x' } })),
          null,
        ).size,
      ).toBe(0);
    });
  });
});
