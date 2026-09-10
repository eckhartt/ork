import { describe, expect, it } from 'vitest';
import type { NavTarget } from './navigate.js';
import { FOLLOW_DEBOUNCE_MS, FollowDebounce } from './attach.js';
import { FollowStore } from './follow.js';

/**
 * The follow debounce, driven on a clock a test owns.
 *
 * Everything the daemon used to do with a burst of attaches, and the two
 * things it could not: cancel on the toggle, and cancel on the reader. Spec
 * `01M21RJYQP`, decision 8.
 */

/** A hand-cranked timer, so nothing here spends 300 milliseconds. */
function clock() {
  const pending: { run: () => void; at: number }[] = [];
  let now = 0;
  return {
    schedule: (run: () => void, ms: number) => {
      const entry = { run, at: now + ms };
      pending.push(entry);
      return () => {
        const at = pending.indexOf(entry);
        if (at !== -1) pending.splice(at, 1);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const entry of pending.splice(0).sort((a, b) => a.at - b.at)) {
        if (entry.at <= now) entry.run();
        else pending.push(entry);
      }
    },
    get scheduled() {
      return pending.length;
    },
  };
}

const target = (node: string): NavTarget => ({
  registration: 'reg',
  checkout: '/tmp/repo',
  node,
  form: 'new-tab',
});

function debounced(enabled: () => boolean = () => true) {
  const time = clock();
  const went: NavTarget[] = [];
  const debounce = new FollowDebounce({
    enabled,
    go: (t) => went.push(t),
    windowMs: 50,
    schedule: time.schedule,
  });
  return { time, went, debounce };
}

describe('the follow debounce', () => {
  it('keeps the value the daemon used to hold — 300ms, relocated, not changed', () => {
    // "the existing daemon-side value relocated to the UI" (decision 8).
    expect(FOLLOW_DEBOUNCE_MS).toBe(300);
  });

  it('lands one attachment as one follow', () => {
    const { time, went, debounce } = debounced();
    debounce.offer(target('N1'));
    expect(went).toEqual([]);
    time.advance(50);
    expect(went).toEqual([target('N1')]);
  });

  it('coalesces a burst onto the last one — a flick through the fleet is one tab change', () => {
    const { time, went, debounce } = debounced();
    debounce.offer(target('N1'));
    time.advance(20);
    debounce.offer(target('N2'));
    time.advance(20);
    debounce.offer(target('N3'));
    time.advance(50);
    expect(went).toEqual([target('N3')]);
  });

  it('filters before the window, so an ineligible attach cannot extend one', () => {
    // Filter-then-debounce. With Follow off nothing opens a window and nothing
    // extends one, so a reader who switches it back on is not made to wait out
    // a window somebody else's attach opened.
    let on = false;
    const { time, went, debounce } = debounced(() => on);
    debounce.offer(target('N1'));
    expect(time.scheduled).toBe(0);
    on = true;
    debounce.offer(target('N2'));
    time.advance(50);
    expect(went).toEqual([target('N2')]);
  });

  it('reads the toggle again at the far end of the window', () => {
    let on = true;
    const { time, went, debounce } = debounced(() => on);
    debounce.offer(target('N1'));
    on = false;
    time.advance(50);
    expect(went).toEqual([]);
  });

  it('drops what is waiting when it is cancelled, and keeps working after', () => {
    // "Explicit zoom cancels a pending older automatic follow; later real
    // attachments can follow normally."
    const { time, went, debounce } = debounced();
    debounce.offer(target('N1'));
    expect(debounce.waiting).toBe(true);
    debounce.cancel();
    expect(debounce.waiting).toBe(false);
    time.advance(50);
    expect(went).toEqual([]);

    debounce.offer(target('N2'));
    time.advance(50);
    expect(went).toEqual([target('N2')]);
  });
});

describe('the Follow toggle', () => {
  it('is on for a new window, with nothing stored to make it so', () => {
    expect(new FollowStore().on).toBe(true);
  });

  it('tells its watchers, which is how a pending follow is cancelled', () => {
    // The debounce cannot poll the toggle: the whole point of a pending follow
    // is that nothing is running while it waits.
    const follow = new FollowStore();
    const { time, went, debounce } = debounced(() => follow.on);
    follow.watch((on) => {
      if (!on) debounce.cancel();
    });
    debounce.offer(target('N1'));
    follow.set(false);
    time.advance(50);
    expect(went).toEqual([]);
  });

  it('says nothing when it is set to what it already is', () => {
    const follow = new FollowStore();
    let calls = 0;
    follow.watch(() => calls++);
    follow.set(true);
    expect(calls).toBe(0);
    follow.set(false);
    expect(calls).toBe(1);
  });

  it('lets a watcher go', () => {
    const follow = new FollowStore();
    let calls = 0;
    const stop = follow.watch(() => calls++);
    stop();
    follow.set(false);
    expect(calls).toBe(0);
  });
});
