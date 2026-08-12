import { describe, expect, it } from 'vitest';
import { Graph, NODE_STATUSES, toSnapshot, type NodeStatus, type OrkNode } from '@ork/core/types';
import { facetsOf, TICKET_TYPE } from './wayfinder.js';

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
  fm: { type?: string; status?: NodeStatus; blocks?: string[] } = {},
): OrkNode {
  return {
    fm: {
      id,
      type: fm.type ?? TICKET_TYPE,
      title: id,
      status: fm.status ?? 'idea',
      ...(fm.blocks ? { edges: fm.blocks.map((to) => ({ to, type: 'blocks' })) } : {}),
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
    expect(facets(mk(TICKET))).toEqual({ frontier: true, blockedBy: 0 });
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
      expect(result).toEqual({ frontier: false, blockedBy: 1 });
    });

    it('ignores a relation that is not a blocks edge', () => {
      const relating = mk(OTHER, { status: 'active' });
      relating.fm.edges = [{ to: TICKET, type: 'relates' }];
      expect(facets(mk(TICKET), relating)).toEqual({ frontier: true, blockedBy: 0 });
    });

    it('ignores an outgoing blocks edge — blocking is not being blocked', () => {
      expect(facets(mk(TICKET, { blocks: [OTHER] }), mk(OTHER))).toEqual({
        frontier: true,
        blockedBy: 0,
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
