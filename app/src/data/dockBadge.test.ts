import { describe, expect, it } from 'vitest';
import { createBadgeApplier, releaseDockBadge } from './dockBadge.js';
import type { BadgeState } from './dockBadge.js';

/**
 * The applier between the count and the chassis, driven without Tauri. What is
 * being pinned is the contract the chassis side cannot check for itself: an
 * unchanged state never reaches the chassis at all, states land in the order
 * they were asked for even through a slow report, and one failed report breaks
 * neither the chain nor the console. The number's meaning is `needsMeCount`'s
 * business, tested with the facets it is derived from.
 *
 * What a zero DRAWS is no longer decided here. A window's zero is one term of
 * a sum across every workspace (decision `01M11DYFC3`, rule 3), so it goes
 * over as a zero and `badge_order` in `workspace.rs` decides whether the dock
 * ends up cleared — which it cannot do if this end quietly turns zero into
 * "nothing to say".
 */

/** Past every pending microtask and timer callback due now. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A chassis that remembers what it was told, in the order it was told. */
function dockRecorder() {
  const calls: BadgeState[] = [];
  return {
    calls,
    set: async (state: BadgeState) => {
      calls.push(state);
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

  it('reports a zero rather than swallowing it', async () => {
    // A workspace with nothing to do is a term of the sum, not an absence:
    // swallowed here, the chassis would go on adding the last count it heard
    // and the dock would keep a queue that has been cleared.
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply(2);
    apply(0);
    await settle();
    expect(dock.calls).toEqual([2, 0]);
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

  it('applies counts in call order through a slow chassis', async () => {
    // Two counts racing through an async set could land newest-first and
    // leave a stale badge standing. The chain is what forbids it: the second
    // set is not even started until the first has settled.
    const calls: BadgeState[] = [];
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
    expect(calls).toEqual([3, 0]);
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

  it('never tells the chassis it is offline twice', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply('offline');
    apply('offline');
    await settle();
    expect(dock.calls).toEqual(['offline']);
  });

  it('recovering from offline reports the count, zero included', async () => {
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    apply('offline');
    apply(0);
    await settle();
    expect(dock.calls).toEqual(['offline', 0]);
  });

  it('a report that failed does not wedge the one after it', async () => {
    const calls: BadgeState[] = [];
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
  it('takes this workspace out of the sum when the graph goes', async () => {
    // The gate unmounts the graph on a failed switch, and a count derived
    // from the repo that just went away must not go on being added to the
    // dock over a welcome page that knows nothing about it.
    const dock = dockRecorder();
    const apply = createBadgeApplier(dock.set);
    const release = releaseDockBadge(apply);
    apply(3);
    release();
    await settle();
    expect(dock.calls).toEqual([3, 0]);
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
    expect(dock.calls).toEqual([3, 0, 3]);
  });
});
