import { useEffect } from 'react';
import { dockTotal } from '../repos/repos.js';
import { hasChassis } from './chassis.js';
import { useOrk } from './connection.js';

/**
 * The dock icon's badge: the needs-me count, so the owner's queue reaches them
 * while the app is behind other windows.
 *
 * Derived in the webview, deliberately. The chassis knows nothing about the
 * graph — the daemon API is the sole data plane — and a badge the chassis
 * computed for itself would be a second consumer of the graph on the wrong
 * side of that line. So the number is derived here, from the same snapshot and
 * config broadcast everything else reads, and the chassis is only ever handed
 * a count it does not understand.
 *
 * *Drawn* by the chassis, though, which is the part that changed with a
 * workspace per window (decision `01M11DYFC3`, rule 3). The macOS badge is per
 * app: two windows setting it directly would each overwrite the other, last
 * writer winning, and the owner would see one repo's queue and never know the
 * other had one. So each window reports its own count and the chassis sums
 * across workspaces — a job no window can do, since no window knows another
 * exists.
 */

/**
 * What the badge can be asked to show: a needs-me count, a needs-me count that
 * is only part of the answer, or the danger glyph for a service connection
 * that is down.
 *
 * The partial one is the multi-repository case. "The Dock total sums known
 * needs-me counts for open ready repositories … and the UI labels a partial
 * total rather than presenting it as complete" (specification `01M21RJYQP`,
 * decision 7): a repository that is failed, unavailable, owned elsewhere or
 * simply has not delivered its first snapshot has no count to add, and a sum
 * drawn as a plain number would tell the reader it was all of it.
 */
export type BadgeState = number | 'offline' | { partial: number };

/** Whether two orders say the same thing. Objects need more than `===`. */
export function sameBadge(a: BadgeState | null, b: BadgeState): boolean {
  if (typeof a === 'object' && a !== null && typeof b === 'object') return a.partial === b.partial;
  return a === b;
}

/** The report the chassis receives, one step lower — so a test can stand in
 *  for it. The state goes over whole, zero included: what a zero means for the
 *  dock is now the sum's business, and a window that reported nothing is not
 *  the same as one reporting nothing to do. */
type SetBadge = (state: BadgeState) => Promise<void>;

/**
 * One badge, updated in order, told nothing twice.
 *
 * The dedupe is on what was last *asked for*, recorded before the async set
 * settles, so a broadcast that lands mid-flight cannot re-enqueue the same
 * state. The chain keeps the sets in call order — two states racing through
 * a dynamic import could otherwise land newest-first and leave a stale badge
 * standing. A rejected set is swallowed and the chain kept: the dock badge is
 * decoration, and no failure to draw it may break the next attempt or reach
 * the console on every broadcast.
 */
export function createBadgeApplier(set: SetBadge): (state: BadgeState) => void {
  let asked: BadgeState | null = null;
  let chain: Promise<void> = Promise.resolve();
  return (state) => {
    if (sameBadge(asked, state)) return;
    asked = state;
    chain = chain.then(() => set(state)).catch(() => {});
  };
}

/**
 * What this window contributes once nothing is mounted: nothing. A count
 * belongs to the repositories it was derived from, and a window that has gone
 * away has none.
 */
const NO_GRAPH: BadgeState = 0;

/**
 * The badge one mounted graph holds, and the release that ends it.
 *
 * A function rather than the effect body it is called from, for the reason
 * `openConnection` next door is one: what has to be pinned here is a disposal,
 * and this app's tests render markup without a DOM — no unmount can be reached
 * from one.
 */
export function releaseDockBadge(apply: (state: BadgeState) => void): () => void {
  return () => apply(NO_GRAPH);
}

/**
 * The real report. The import is dynamic for the same reason connection.tsx's
 * is: `@tauri-apps/api` may be loaded only behind the `__TAURI_INTERNALS__`
 * guard, so browser dev mode never touches it.
 *
 * The two shapes are the two the chassis's `Badge` reads: an object for a
 * count, the bare string for the danger glyph.
 */
const applyToDock = createBadgeApplier(async (state) => {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('set_badge', { badge: badgeOrder(state) });
});

/** The three shapes the chassis's `Badge` reads: an object for a count, another
 *  for a partial one, the bare string for the danger glyph. */
export function badgeOrder(state: BadgeState): unknown {
  if (state === 'offline') return 'offline';
  if (typeof state === 'object') return { partial: state.partial };
  return { count: state };
}

/**
 * Keeps the dock badge at the graph's needs-me count. Mounted beside the
 * router rather than in the canvas, so the count tracks every broadcast —
 * sync-pulled changes included — whatever page is showing and whatever the
 * canvas is mid-way through.
 *
 * Before the daemon's hello the count is zero and the badge is cleared: an
 * empty dock is the honest reading of "nothing is known to need you yet".
 * 'connecting' is that same launch quiet, not danger. 'offline' IS danger —
 * a daemon that was expected and is not there — and shows '!' instead of a
 * stale count that would read as "nothing needs you" while nothing is known.
 */
export function useDockBadge(): void {
  const { repos, status } = useOrk();
  // The sum across every open repository, not the selected one's: "the Dock
  // total sums known needs-me counts" (specification `01M21RJYQP`, decision 7).
  // An unselected repository has no canvas and still has a count, because its
  // subscription is what keeps one.
  const { total, partial } = dockTotal(repos);
  const state: BadgeState =
    status === 'offline' ? 'offline' : partial ? { partial: total } : total;
  // A primitive to depend on: the partial state is an object, rebuilt on every
  // render, and depending on it would report the same badge on every broadcast.
  const key = typeof state === 'object' ? `partial:${state.partial}` : String(state);
  useEffect(() => {
    // Browser dev mode has no dock. Not an error, not a log line — the same
    // silence as every other Tauri call outside the chassis.
    if (!hasChassis()) return;
    applyToDock(state);
    // `state` is rebuilt every render; `key` is what actually moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // Its own effect, on the mount rather than on the state: folded into the one
  // above, the release would run between every two counts and flicker the
  // badge through cleared on every broadcast.
  useEffect(() => {
    if (!hasChassis()) return;
    return releaseDockBadge(applyToDock);
  }, []);
}

/** `useDockBadge`, as something main.tsx can mount. Draws nothing itself —
 *  what it renders to is the dock. */
export function DockBadge(): null {
  useDockBadge();
  return null;
}
