import { useEffect } from 'react';
import { needsMeCount } from '../canvas/wayfinder.js';
import { useOrk } from './connection.js';

/**
 * The dock icon's badge: the needs-me count, so the owner's queue reaches them
 * while the app is behind other windows.
 *
 * Driven from the webview, deliberately. The chassis knows nothing about the
 * graph — the daemon API is the sole data plane — and a badge the chassis
 * computed for itself would be a second consumer of the graph on the wrong
 * side of that line. So the number is derived here, from the same snapshot and
 * config broadcast everything else reads, and the chassis is only ever handed
 * a count it does not understand (via Tauri's own window API — no custom
 * command, no Rust).
 */

/** What the badge can be asked to show: a needs-me count, or the danger glyph
 *  for a daemon connection that is down. */
export type BadgeState = number | 'offline';

/** The order the dock receives, one step lower — so a test can stand in for
 *  it. Counts above zero pass through; zero becomes `undefined` (a cleared
 *  badge — the dock draws nothing, not a "0"); 'offline' stays itself for the
 *  real set to translate into a label. */
type SetBadge = (order: number | 'offline' | undefined) => Promise<void>;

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
    const order = state === 'offline' ? state : state > 0 ? state : undefined;
    chain = chain.then(() => set(order)).catch(() => {});
  };
}

/**
 * What the badge shows once no graph is mounted: nothing. A count belongs to
 * the repo it was derived from, and the gate takes the graph away the moment a
 * switch fails — leaving the previous repo's queue drawn over a welcome page
 * that knows nothing about it.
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

/** Whether there is a dock to badge at all — the same chassis probe as
 *  connection.tsx's, because it is the same question. */
const hasDock = (): boolean => '__TAURI_INTERNALS__' in window;

/**
 * The real dock. The import is dynamic for the same reason connection.tsx's
 * is: `@tauri-apps/api` may be loaded only behind the `__TAURI_INTERNALS__`
 * guard, so browser dev mode never touches it.
 *
 * Both calls write the same macOS dock-tile label underneath, so each state
 * fully replaces the last: a count after '!' resumes counting, and clearing
 * from '!' clears like any other badge.
 */
const applyToDock = createBadgeApplier(async (order) => {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const dock = getCurrentWindow();
  if (order === 'offline') await dock.setBadgeLabel('!');
  else await dock.setBadgeCount(order);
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
    if (!hasDock()) return;
    applyToDock(state);
  }, [state]);
  // Its own effect, on the mount rather than on the state: folded into the one
  // above, the release would run between every two counts and flicker the
  // badge through cleared on every broadcast.
  useEffect(() => {
    if (!hasDock()) return;
    return releaseDockBadge(applyToDock);
  }, []);
}

/** `useDockBadge`, as something main.tsx can mount. Draws nothing itself —
 *  what it renders to is the dock. */
export function DockBadge(): null {
  useDockBadge();
  return null;
}
