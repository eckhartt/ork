import { describe, expect, it, vi } from 'vitest';
import { closeRepo, type CloseSteps } from './close.js';

/**
 * The order a close happens in, without a daemon or a draft store. Two things
 * are pinned: nothing is removed before the flush has settled, and a
 * repository with text that would not save stays open with the reason.
 */

function steps(over: Partial<CloseSteps> = {}) {
  const order: string[] = [];
  const made: CloseSteps = {
    flush: vi.fn(async () => {
      order.push('flush');
    }),
    unsaved: vi.fn(() => null),
    flushView: vi.fn(async () => {
      order.push('flushView');
    }),
    viewUnsaved: vi.fn(() => null),
    forget: vi.fn(() => order.push('forget')),
    close: vi.fn(async () => {
      order.push('close');
    }),
    failed: vi.fn(() => order.push('failed')),
    ...over,
  };
  return { steps: made, order };
}

describe('closing a repository', () => {
  it('flushes before it removes anything', async () => {
    const { steps: made, order } = steps();
    await expect(closeRepo(made, { key: 'reg-a', registration: 'reg-a' })).resolves.toBe(true);
    expect(order).toEqual(['flush', 'flushView', 'forget', 'close']);
  });

  it('keeps it open with the reason when something would not save', async () => {
    const { steps: made, order } = steps({ unsaved: () => 'the daemon refused the save' });
    await expect(closeRepo(made, { key: 'reg-a', registration: 'reg-a' })).resolves.toBe(false);
    expect(made.failed).toHaveBeenCalledExactlyOnceWith('reg-a', 'the daemon refused the save');
    expect(made.close).not.toHaveBeenCalled();
    // The text stays exactly where it is: a close that dropped it would be the
    // one way this app can lose something the user typed.
    expect(made.forget).not.toHaveBeenCalled();
    expect(order).toEqual(['flush', 'failed']);
    // The arrangement is not even attempted: the text is the blocker, and a
    // repository that is staying open has nothing to flush on its way out.
    expect(made.flushView).not.toHaveBeenCalled();
  });

  it('keeps it open when the arrangement would not store, after the drafts did', async () => {
    const { steps: made, order } = steps({
      viewUnsaved: () => 'this repository’s tabs and view could not be saved',
    });
    await expect(closeRepo(made, { key: 'reg-a', registration: 'reg-a' })).resolves.toBe(false);
    expect(made.failed).toHaveBeenCalledExactlyOnceWith(
      'reg-a',
      'this repository’s tabs and view could not be saved',
    );
    expect(made.close).not.toHaveBeenCalled();
    expect(order).toEqual(['flush', 'flushView', 'failed']);
  });

  it('retries cleanly once the save goes through', async () => {
    const unsaved = vi.fn().mockReturnValueOnce('save failed').mockReturnValueOnce(null);
    const { steps: made } = steps({ unsaved });
    const repo = { key: 'reg-a', registration: 'reg-a' };
    expect(await closeRepo(made, repo)).toBe(false);
    expect(await closeRepo(made, repo)).toBe(true);
    expect(made.close).toHaveBeenCalledExactlyOnceWith('reg-a');
  });

  it('closes an entry whose open never resolved without flushing anything', async () => {
    const { steps: made, order } = steps();
    await expect(closeRepo(made, { key: 'path:/work/a', registration: null })).resolves.toBe(true);
    expect(made.flush).not.toHaveBeenCalled();
    expect(made.flushView).not.toHaveBeenCalled();
    expect(order).toEqual(['close']);
  });
});
