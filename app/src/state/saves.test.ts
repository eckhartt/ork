import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IMMEDIATE,
  SAVE_DEBOUNCE_MS,
  flushSaves,
  hasPending,
  pendingPayload,
  queueSave,
  resetSaves,
  retrySaves,
  saveState,
  subscribeSaves,
} from './saves.js';

/**
 * The pending-save scheduler (`01M21W86W9`).
 *
 * Every rule decision 6 states about *when* a durable write happens is here,
 * and each of them is a way of losing something if it is wrong: a debounce
 * that dropped the last value, a toggle that waited, a failure that threw the
 * payload away, a flush that returned before its answers.
 */

beforeEach(() => {
  vi.useFakeTimers();
  resetSaves();
});

afterEach(() => {
  resetSaves();
  vi.useRealTimers();
});

describe('a continuous gesture is one write, of where it stopped', () => {
  it('waits 300 ms and sends only the last payload', async () => {
    const send = vi.fn(async () => {});
    queueSave('panes', { width: 400 }, send, SAVE_DEBOUNCE_MS);
    queueSave('panes', { width: 460 }, send, SAVE_DEBOUNCE_MS);
    queueSave('panes', { width: 512 }, send, SAVE_DEBOUNCE_MS);

    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledExactlyOnceWith({ width: 512 });
  });

  it('restarts the wait on each new value, so a drag is not a write per frame', async () => {
    const send = vi.fn(async () => {});
    for (let width = 400; width < 600; width += 10) {
      queueSave('panes', { width }, send, SAVE_DEBOUNCE_MS);
      await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 50);
    }
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps two keys apart — a divider drag does not hold up a toggle', async () => {
    const send = vi.fn(async () => {});
    queueSave('panes', { width: 400 }, send, SAVE_DEBOUNCE_MS);
    queueSave('rail', { mode: 'collapsed' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledExactlyOnceWith({ mode: 'collapsed' });
  });
});

describe('a toggle commits without debounce', () => {
  it('goes out on the next turn rather than after a wait', async () => {
    const send = vi.fn(async () => {});
    queueSave('rail', { mode: 'collapsed' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('a failed save keeps its payload and says so', () => {
  it('raises the error, retains the state, and Retry sends it', async () => {
    const send = vi
      .fn<(payload: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('the ork service refused it'))
      .mockResolvedValueOnce(undefined);

    queueSave('tabs:reg', { tabs: 1 }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);

    expect(saveState().error).toBe('the ork service refused it');
    // "Retain pending state in memory": the payload is still here, and it is
    // exactly what a Retry sends.
    expect(pendingPayload('tabs:reg')).toEqual({ tabs: 1 });
    expect(hasPending(['tabs:reg'])).toBe(true);

    await retrySaves();
    expect(send).toHaveBeenCalledTimes(2);
    expect(saveState().error).toBeNull();
    expect(hasPending()).toBe(false);
  });

  it('lets a newer value take the key rather than putting the stale one back', async () => {
    // Two sends, each held open until this test lets it go, so the ordering is
    // stated rather than raced.
    const flights: { payload: unknown; fail: (why: string) => void }[] = [];
    const send = vi.fn(
      (payload: unknown) =>
        new Promise<unknown>((_resolve, reject) => {
          flights.push({ payload, fail: (why) => reject(new Error(why)) });
        }),
    );

    queueSave('tabs:reg', { tabs: 'old' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    // The reader kept working while the first save was out.
    queueSave('tabs:reg', { tabs: 'new' }, send, SAVE_DEBOUNCE_MS);
    flights[0]!.fail('the ork service refused it');
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

    // The failure did not put the older arrangement back over the newer one:
    // one send per key at a time, and the second carries what the window is.
    expect(send).toHaveBeenCalledTimes(2);
    expect(flights[1]!.payload).toEqual({ tabs: 'new' });

    flights[1]!.fail('still refused');
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingPayload('tabs:reg')).toEqual({ tabs: 'new' });
  });

  it('does not retry on its own — a loop against a dead service says nothing', async () => {
    const send = vi.fn(async () => {
      throw new Error('offline');
    });
    queueSave('panes', { width: 400 }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it('publishes to its subscribers when the error arrives and when it clears', async () => {
    const seen: (string | null)[] = [];
    const stop = subscribeSaves(() => seen.push(saveState().error));
    const send = vi
      .fn<(payload: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValueOnce(undefined);
    queueSave('panes', { width: 400 }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    await retrySaves();
    stop();
    expect(seen).toContain('nope');
    expect(seen[seen.length - 1]).toBeNull();
  });
});

describe('a flush sends what is waiting and waits for the answers', () => {
  it('sends a debounced payload immediately, without its timer', async () => {
    const send = vi.fn(async () => {});
    queueSave('tabs:reg', { tabs: 1 }, send, SAVE_DEBOUNCE_MS);
    await flushSaves(['tabs:reg']);
    expect(send).toHaveBeenCalledOnce();
    expect(hasPending(['tabs:reg'])).toBe(false);
  });

  it('flushes only the keys it was given — a close is one repository', async () => {
    const send = vi.fn(async () => {});
    queueSave('tabs:a', { tabs: 'a' }, send, SAVE_DEBOUNCE_MS);
    queueSave('tabs:b', { tabs: 'b' }, send, SAVE_DEBOUNCE_MS);
    await flushSaves(['tabs:a']);
    expect(send).toHaveBeenCalledExactlyOnceWith({ tabs: 'a' });
    expect(hasPending(['tabs:b'])).toBe(true);
  });

  it('leaves what would not send still pending, which is what refuses a close', async () => {
    const send = vi.fn(async () => {
      throw new Error('the ork service refused it');
    });
    queueSave('tabs:a', { tabs: 'a' }, send, SAVE_DEBOUNCE_MS);
    await flushSaves(['tabs:a']);
    expect(hasPending(['tabs:a'])).toBe(true);
    expect(saveState().error).toBe('the ork service refused it');
  });

  it('waits for a send that is already out, and counts it as pending until it is answered', async () => {
    // "Never report persistence before acknowledgement." A write on the wire
    // is not stored yet: a quit that flushed and returned while it was out
    // would close over an arrangement nobody has acknowledged.
    let answer!: () => void;
    const send = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          answer = () => resolve(undefined);
        }),
    );
    queueSave('tabs:a', { tabs: 'a' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(hasPending(['tabs:a'])).toBe(true);
    expect(hasPending()).toBe(true);
    expect(saveState().pending).toBe(1);

    let flushed = false;
    const flush = flushSaves(['tabs:a']).then(() => {
      flushed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(false);

    answer();
    await flush;
    expect(hasPending(['tabs:a'])).toBe(false);
    expect(saveState().pending).toBe(0);
  });
});

describe('one send per key on the wire', () => {
  it('holds a value queued while its key is out, so the older write cannot land last', async () => {
    // Two sends held open, answered in the order the test chooses. Without
    // the wait, the newer value's send would go out beside the older one and
    // the two could be applied in either order.
    const flights: { payload: unknown; ok: () => void }[] = [];
    const send = vi.fn(
      (payload: unknown) =>
        new Promise<unknown>((resolve) => {
          flights.push({ payload, ok: () => resolve(undefined) });
        }),
    );
    queueSave('tabs:reg', { tabs: 'old' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();

    // The reader kept working; the newer arrangement is queued without a
    // wait, and still does not go out while the older is unanswered.
    queueSave('tabs:reg', { tabs: 'new' }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(pendingPayload('tabs:reg')).toEqual({ tabs: 'new' });

    flights[0]!.ok();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(flights[1]!.payload).toEqual({ tabs: 'new' });
    expect(hasPending(['tabs:reg'])).toBe(true);

    flights[1]!.ok();
    await vi.advanceTimersByTimeAsync(0);
    expect(hasPending(['tabs:reg'])).toBe(false);
  });

  it('treats a send that throws synchronously as a failed flight, not a crash', async () => {
    const send = vi.fn(() => {
      throw new Error('bad payload');
    }) as unknown as (payload: unknown) => Promise<unknown>;
    queueSave('panes', { width: 1 }, send, IMMEDIATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(saveState().error).toBe('bad payload');
    expect(hasPending(['panes'])).toBe(true);
    expect(pendingPayload('panes')).toEqual({ width: 1 });
  });
});
