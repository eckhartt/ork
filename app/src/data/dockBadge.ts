import { useEffect } from 'react';
import { needsMeCount } from '../canvas/wayfinder.js';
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

/** What the badge can be asked to show: a needs-me count, or the danger glyph
 *  for a daemon connection that is down. */
export type BadgeState = number | 'offline';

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
    if (state === asked) return;
    asked = state;
    chain = chain.then(() => set(state)).catch(() => {});
  };
}

/**
 * What this workspace contributes once no graph is mounted: nothing. A count
 * belongs to the repo it was derived from, and the gate takes the graph away
 * the moment a switch fails — leaving the previous repo's queue in the sum
 * behind a welcome page that knows nothing about it.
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
  await invoke('set_badge', { badge: state === 'offline' ? 'offline' : { count: state } });
});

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
  const { snapshot, info, status } = useOrk();
  const count = snapshot ? needsMeCount(snapshot, info?.config ?? null) : 0;
  const state: BadgeState = status === 'offline' ? 'offline' : count;
  useEffect(() => {
    // Browser dev mode has no dock. Not an error, not a log line — the same
    // silence as every other Tauri call outside the chassis.
    if (!hasChassis()) return;
    applyToDock(state);
  }, [state]);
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
