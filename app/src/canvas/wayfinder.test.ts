import { describe, expect, it } from 'vitest';
import {
  Graph,
  NODE_STATUSES,
  toSnapshot,
  type NodeStatus,
  type OrkConfig,
  type OrkNode,
} from '@ork/core/types';
import { graph, node } from './fixture.js';
import { chipsBySnapshot, facetsOf, HITL_KEY, metaChips, TICKET_TYPE } from './wayfinder.js';

/**
 * The derivation the canvas draws its planning states from.
 *
 * Built on real snapshots rather than hand-written `derived` blocks. Frontier
 * is "no *open* blockers", and which blockers count as open is decided in core,
 * on the other side of the wire — so a test that stubs `derived` would pass
 * with the two halves disagreeing about what a done blocker means, which is the
 * only interesting way this can be wrong.
 */

const TICKET = '01TTTTTTTTTTTTTTTTTTTTTTTT';
const BLOCKER = '01BBBBBBBBBBBBBBBBBBBBBBBB';
const OTHER = '01OOOOOOOOOOOOOOOOOOOOOOOO';

function mk(
  id: string,
  fm: {
    type?: string;
    status?: NodeStatus;
    blocks?: string[];
    meta?: Record<string, unknown>;
  } = {},
): OrkNode {
  return {
    fm: {
      id,
      type: fm.type ?? TICKET_TYPE,
      title: id,
      status: fm.status ?? 'idea',
      ...(fm.blocks ? { edges: fm.blocks.map((to) => ({ to, type: 'blocks' })) } : {}),
      ...(fm.meta ? { meta: fm.meta } : {}),
    },
    body: '',
    file: `nodes/${id}.md`,
  };
}

/** The facets of `id`, derived the way the daemon derives them. */
function facets(...nodes: OrkNode[]) {
  const snapshot = toSnapshot(Graph.fromNodes(nodes));
  const snap = snapshot.nodes.find((n) => n.fm.id === TICKET);
  if (!snap) throw new Error('the ticket under test is not in the snapshot');
  return facetsOf(snap);
}

describe('frontier', () => {
  it('is an unblocked ticket that is still an open question', () => {
    expect(facets(mk(TICKET))).toEqual({ frontier: true, blockedBy: 0, needsMe: false });
  });

  it('is not any other type, however open and unblocked', () => {
    for (const type of ['feature', 'doc', 'research', 'session', 'group']) {
      expect(facets(mk(TICKET, { type })).frontier, type).toBe(false);
    }
  });

  it('is only the idea status', () => {
    // A claimed ticket is `active` and a resolved one is `done`, so the status
    // test is also what keeps claimed work off the frontier.
    for (const status of NODE_STATUSES) {
      expect(facets(mk(TICKET, { status })).frontier, status).toBe(status === 'idea');
    }
  });

  describe('and what a blocker does to it', () => {
    it.each([
      ['idea', false],
      ['active', false],
      ['done', true],
      ['archived', true],
    ] as const)('a %s blocker leaves it frontier: %s', (status, frontier) => {
      expect(facets(mk(TICKET), mk(BLOCKER, { status, blocks: [TICKET] })).frontier).toBe(
        frontier,
      );
    });

    it('takes a ticket off the frontier for as long as one blocker is open', () => {
      const result = facets(
        mk(TICKET),
        mk(BLOCKER, { status: 'done', blocks: [TICKET] }),
        mk(OTHER, { status: 'active', blocks: [TICKET] }),
      );
      expect(result).toEqual({ frontier: false, blockedBy: 1, needsMe: false });
    });

    it('ignores a relation that is not a blocks edge', () => {
      const relating = mk(OTHER, { status: 'active' });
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
        mk(BLOCKER, { status: 'idea', blocks: [TICKET] }),
        mk(OTHER, { status: 'active', blocks: [TICKET] }),
        mk('01DDDDDDDDDDDDDDDDDDDDDDDD', { status: 'done', blocks: [TICKET] }),
        mk('01AAAAAAAAAAAAAAAAAAAAAAAA', { status: 'archived', blocks: [TICKET] }),
      ).blockedBy,
    ).toBe(2);
  });

  it('is zero for a node nothing points at', () => {
    expect(facets(mk(TICKET, { type: 'feature' })).blockedBy).toBe(0);
  });

  it('counts blockers of any type — only the edge and the status matter', () => {
    expect(
      facets(mk(TICKET, { type: 'feature' }), mk(BLOCKER, { type: 'doc', blocks: [TICKET] }))
        .blockedBy,
    ).toBe(1);
  });
});

describe('needs me', () => {
  const hitl = (over: Parameters<typeof mk>[1] = {}) =>
    mk(TICKET, { meta: { [HITL_KEY]: 'yes' }, ...over });

  it('is the flag and the frontier together', () => {
    expect(facets(hitl())).toEqual({ frontier: true, blockedBy: 0, needsMe: true });
  });

  it('is not the flag on a ticket something is blocking', () => {
    // The intersection is the whole point: a flagged ticket three blockers deep
    // is not something anybody can act on today, and a "needs you" that keeps
    // showing it is a "needs you" people stop reading.
    expect(facets(hitl(), mk(BLOCKER, { status: 'active', blocks: [TICKET] })).needsMe).toBe(
      false,
    );
  });

  it('comes back once the blocker closes', () => {
    expect(facets(hitl(), mk(BLOCKER, { status: 'done', blocks: [TICKET] })).needsMe).toBe(true);
  });

  it('is not the flag on a ticket already claimed or resolved', () => {
    for (const status of NODE_STATUSES) {
      expect(facets(hitl({ status })).needsMe, status).toBe(status === 'idea');
    }
  });

  it('is not the flag on a type that has no frontier', () => {
    expect(facets(hitl({ type: 'feature' })).needsMe).toBe(false);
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
    const snap = node('a', { type: 'decision', meta: { ticket: 'grilling' } });
    expect(metaChips(snap, ticketConfig)).toEqual([{ key: 'ticket', value: 'grilling' }]);
  });

  it('treats an empty value as absent', () => {
    // `claimed:` with nothing after it is YAML for an empty key, and a chip
    // reading "claimed: null" would say the opposite of what that means.
    const snap = node('a', {
      type: 'decision',
      meta: { ticket: null, claimed: '' },
    });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing for a type that listed no chips', () => {
    const snap = node('a', { type: 'feature', meta: { ticket: 'task', claimed: 'me' } });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing for a type the config has never heard of', () => {
    const snap = node('a', { type: 'invented', meta: { ticket: 'task' } });
    expect(metaChips(snap, ticketConfig)).toEqual([]);
  });

  it('draws nothing before the daemon has said hello', () => {
    expect(metaChips(node('a', { type: 'decision', meta: { ticket: 'task' } }), null)).toEqual([]);
  });

  it('renders non-string values rather than dropping them', () => {
    const snap = node('a', {
      type: 'decision',
      meta: { ticket: 7, claimed: true },
    });
    expect(metaChips(snap, ticketConfig)).toEqual([
      { key: 'ticket', value: '7' },
      { key: 'claimed', value: 'true' },
    ]);
  });

  it('renders a nested value compactly instead of as [object Object]', () => {
    const snap = node('a', { type: 'decision', meta: { ticket: { by: 'me' } } });
    expect(metaChips(snap, ticketConfig)).toEqual([{ key: 'ticket', value: '{"by":"me"}' }]);
  });

  describe('across a snapshot', () => {
    it('holds only the nodes with something to draw', () => {
      const chips = chipsBySnapshot(
        graph(
          node('a', { type: 'decision', meta: { ticket: 'task' } }),
          node('b', { type: 'decision' }),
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
        graph(node('a', { type: 'decision', meta: { ticket: 'task' } })),
        configWith({ decision: undefined }),
      );
      expect(chips.size).toBe(0);
    });

    it('is empty with no config at all', () => {
      expect(
        chipsBySnapshot(graph(node('a', { type: 'decision', meta: { ticket: 'x' } })), null).size,
      ).toBe(0);
    });
  });
});
