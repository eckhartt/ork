import type { NodeSnapshot } from '@ork/core/types';

/**
 * The planning states the canvas draws and the graph never stores.
 *
 * The ruling this file exists to keep: stored facts live in `meta:`, derived
 * states are computed. A `frontier: true` written into frontmatter would be
 * wrong the moment the blocker it depends on is closed by someone else, and
 * nothing would be watching — so nothing here is ever written down. Every
 * function below is a pure function of one snapshot node, recomputed from
 * scratch on every broadcast.
 *
 * It is deliberately not in `autoLayout`. The layout stays blind to what an
 * edge *means* — it spaces boxes, and a test pins that by laying out an
 * invented edge kind and requiring the same result as `blocks`. Reading the
 * kind here, to decide what a card looks like, is the other thing entirely.
 */

/**
 * The wayfinder ticket type: one open question, resolved in one session, frozen
 * at done. Frontier is a statement about tickets specifically — a `feature`
 * with nothing blocking it is not a question anybody can answer — so the type
 * is named here, once, rather than inferred from a config field that happens to
 * correlate today.
 */
export const TICKET_TYPE = 'decision';

export interface NodeFacets {
  /**
   * An open question nothing is holding up: the work that could start now.
   * A ticket that is claimed has moved to `active` and left the frontier, so
   * "unclaimed" needs no separate test.
   */
  frontier: boolean;
  /**
   * How many still-open blockers point at this node — the count the card shows.
   * Zero is "not blocked". Blockers that reached done or archived have stopped
   * blocking and are already out of `derived.blockers`, which is computed
   * server-side so that no client re-derives it and disagrees.
   */
  blockedBy: number;
}

export function facetsOf(snap: NodeSnapshot): NodeFacets {
  return {
    frontier:
      snap.fm.type === TICKET_TYPE && snap.fm.status === 'idea' && !snap.derived.blocked,
    blockedBy: snap.derived.blockers.length,
  };
}
