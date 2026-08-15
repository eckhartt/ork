import { describe, expect, it, vi } from 'vitest';
import { chooseRepo, openRepo } from './open.js';

/**
 * The two opens the page asks for, without a chassis. What matters is the pair
 * of commands a Choose… makes — the picker, then the open of what it answered
 * — and that every way of not choosing opens nothing at all.
 */

describe('chooseRepo', () => {
  it('opens the folder the chassis picker answered with', async () => {
    const invoke = vi.fn(async (command: string) =>
      command === 'pick_repo' ? '/work/ork' : undefined,
    );

    expect(await chooseRepo(invoke)).toBe('/work/ork');
    expect(invoke).toHaveBeenNthCalledWith(1, 'pick_repo');
    expect(invoke).toHaveBeenNthCalledWith(2, 'open_repo', { path: '/work/ork' });
  });

  it('opens nothing when the picker was cancelled', async () => {
    const invoke = vi.fn().mockResolvedValue(null);

    expect(await chooseRepo(invoke)).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('pick_repo');
  });

  it('opens nothing when the chassis could not show the picker', async () => {
    const invoke = vi.fn().mockRejectedValue('no such command');

    expect(await chooseRepo(invoke)).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('pick_repo');
  });

  it('answers with the chosen path even when the chassis would not start the open', async () => {
    // The refusal is the launch state's to report; the choice still happened.
    const invoke = vi.fn(async (command: string) => {
      if (command === 'pick_repo') return '/work/ork';
      throw 'another open is in flight';
    });

    expect(await chooseRepo(invoke)).toBe('/work/ork');
  });
});

describe('openRepo', () => {
  it('asks the chassis to open the path it was given', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);

    await openRepo('/work/ork', invoke);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_repo', { path: '/work/ork' });
  });

  it('drops a refusal rather than throwing it at the page', async () => {
    const invoke = vi.fn().mockRejectedValue('another open is in flight');

    await expect(openRepo('/work/ork', invoke)).resolves.toBeUndefined();
  });
});
