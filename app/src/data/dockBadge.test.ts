import { describe, expect, it } from 'vitest';
import { createBadgeApplier, releaseDockBadge } from './dockBadge.js';

/**
 * The applier between the count and the dock, driven without Tauri. What is
 * being pinned is the contract the chassis side cannot check for itself: zero
 * arrives as a cleared badge rather than a drawn "0", an unchanged count never
 * reaches the API at all, counts land in the order they were asked for even
 * through a slow set, and one failed set breaks neither the chain nor the
 * console. The number's meaning is `needsMeCount`'s business, tested with the
 * facets it is derived from — none of it is visible from here.
 */

/** Past every pending microtask and timer callback due now. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A dock that remembers what it was told, in the order it was told. */
function dockRecorder() {
  const calls: Array<number | 'offline' | undefined> = [];
  return {
    calls,
    set: async (order: number | 'offline' | undefined) => {
      calls.push(order);
    },
  };
}

describe('createBadgeApplier', () => {
  it('shows the count', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(3);
    await settle();
    expect(dock.calls).toEqual([3]);
  });

  it('clears at zero rather than drawing a "0"', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(2);
    apply(0);
    await settle();
    expect(dock.calls).toEqual([2, undefined]);
  });

  it('never tells the dock a number it already has', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(3);
    apply(3);
    apply(3);
    await settle();
    expect(dock.calls).toEqual([3]);
  });

  it('applies counts in call order through a slow dock', async () => {
    // Two counts racing through an async set could land newest-first and
    // leave a stale badge standing. The chain is what forbids it: the second
    // set is not even started until the first has settled.
    const calls: Array<number | 'offline' | undefined> = [];
    const gates: Array<() => void> = [];
    const apply = createBadgeApplier((count) => {
      calls.push(count);
      return new Promise((resolve) => gates.push(() => resolve()));
    });

    apply(3);
    apply(0);
    await settle();
    expect(calls).toEqual([3]);

    gates[0]!();
    await settle();
    expect(calls).toEqual([3, undefined]);
  });

  it('a downed connection replaces the count with the danger order', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(3);
    apply('offline');
    await settle();
    expect(dock.calls).toEqual([3, 'offline']);
  });

  it('coming back replaces the danger order with the count again', async () => {
    // The same count as before the outage still passes the dedupe: the state
    // moved to 'offline' in between, so the badge is genuinely stale.
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(3);
    apply('offline');
    apply(3);
    await settle();
    expect(dock.calls).toEqual([3, 'offline', 3]);
  });

  it('never tells the dock it is offline twice', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply('offline');
    apply('offline');
    await settle();
    expect(dock.calls).toEqual(['offline']);
  });

  it('recovering to zero clears rather than counting', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply('offline');
    apply(0);
    await settle();
    expect(dock.calls).toEqual(['offline', undefined]);
  });

  it('a set that failed does not wedge the one after it', async () => {
    const calls: Array<number | 'offline' | undefined> = [];
    let broken = true;
    const apply = createBadgeApplier(async (count) => {
      calls.push(count);
      if (broken) {
        broken = false;
        throw new Error('no dock today');
      }
    });

    apply(2);
    await settle();
    apply(5);
    await settle();
    expect(calls).toEqual([2, 5]);
  });
});

describe('releaseDockBadge', () => {
  it('clears the badge when the graph goes', async () => {
    // The gate unmounts the graph on a failed switch, and a count derived
    // from the repo that just went away must not stand over a welcome page.
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    const release = releaseDockBadge(apply);
    apply(3);
    release();
    await settle();
    expect(dock.calls).toEqual([3, undefined]);
  });

  it('leaves the next graph free to draw the same count again', async () => {
    // The applier's dedupe remembers what it last asked for across mounts, so
    // a release that did not go through it would swallow the count that
    // follows and leave the dock blank for a repo that needs the owner.
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(3);
    releaseDockBadge(apply)();
    apply(3);
    await settle();
    expect(dock.calls).toEqual([3, undefined, 3]);
  });
});
