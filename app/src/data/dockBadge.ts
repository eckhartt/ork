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

/** The part of the window API the badge drives, so a test can stand in for it.
 *  `undefined` is the cleared badge — the dock draws nothing, not a "0". */
type SetBadge = (count: number | undefined) => Promise<void>;

/**
 * One badge, updated in order, told nothing twice.
 *
 * The dedupe is on what was last *asked for*, recorded before the async set
 * settles, so a broadcast that lands mid-flight cannot re-enqueue the same
 * number. The chain keeps the sets in call order — two counts racing through
 * a dynamic import could otherwise land newest-first and leave a stale badge
 * standing. A rejected set is swallowed and the chain kept: the dock badge is
 * decoration, and no failure to draw it may break the next attempt or reach
 * the console on every broadcast.
 */
export function createBadgeApplier(set: SetBadge): (count: number) => void {
  let asked: number | null = null;
  let chain: Promise<void> = Promise.resolve();
  return (count) => {
    if (count === asked) return;
    asked = count;
    chain = chain.then(() => set(count > 0 ? count : undefined)).catch(() => {});
  };
}

/**
 * The real dock. The import is dynamic for the same reason connection.tsx's
 * is: `@tauri-apps/api` may be loaded only behind the `__TAURI_INTERNALS__`
 * guard, so browser dev mode never touches it.
 */
const applyToDock = createBadgeApplier(async (count) => {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setBadgeCount(count);
});

/**
 * Keeps the dock badge at the graph's needs-me count. Mounted beside the
 * router rather than in the canvas, so the count tracks every broadcast —
 * sync-pulled changes included — whatever page is showing and whatever the
 * canvas is mid-way through.
 *
 * Before the daemon's hello the count is zero and the badge is cleared: an
 * empty dock is the honest reading of "nothing is known to need you yet".
 */
export function useDockBadge(): void {
  const { snapshot, info } = useOrk();
  const count = snapshot ? needsMeCount(snapshot, info?.config ?? null) : 0;
  useEffect(() => {
    // Browser dev mode has no dock. Not an error, not a log line — the same
    // silence as every other Tauri call outside the chassis.
    if (!('__TAURI_INTERNALS__' in window)) return;
    applyToDock(count);
  }, [count]);
}

/** `useDockBadge`, as something main.tsx can mount. Draws nothing itself —
 *  what it renders to is the dock. */
export function DockBadge(): null {
  useDockBadge();
  return null;
}
