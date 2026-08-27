import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The window-scoped listener, with Tauri's two modules stood in for.
 *
 * One assertion carries this file, and it is worth a file: the listener must
 * register with THIS window's label as its target. A Tauri listener registered
 * the ordinary way has the `Any` target, and `Any` is matched unconditionally
 * — the emitting side's filter never runs. So an unscoped listener hears every
 * window's events, and the flush ask aimed at window A is answered by window B
 * as well: B saves for an operation it is not part of, and the chassis sees an
 * answer from a window it never asked.
 */

const listen = vi.fn(async () => () => {});

vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'workspace-2' }),
}));

afterEach(() => listen.mockClear());

describe('listenForThisWindow', () => {
  it('registers with this window as the target', async () => {
    const { listenForThisWindow } = await import('./chassis.js');
    await listenForThisWindow('ork:flush-drafts', () => {});
    expect(listen).toHaveBeenCalledOnce();
    const [event, , options] = listen.mock.calls[0] as unknown as [
      string,
      unknown,
      { target: string },
    ];
    expect(event).toBe('ork:flush-drafts');
    expect(options).toEqual({ target: 'workspace-2' });
  });

  it('hands the payload through, not the envelope', async () => {
    const { listenForThisWindow } = await import('./chassis.js');
    const seen: unknown[] = [];
    await listenForThisWindow<string>('ork:launch-state', (payload) => seen.push(payload));
    const handler = (listen.mock.calls[0] as unknown as [string, (e: unknown) => void])[1];
    handler({ event: 'ork:launch-state', id: 1, payload: 'running' });
    expect(seen).toEqual(['running']);
  });

  it('hands back the way to stop', async () => {
    const stop = vi.fn();
    listen.mockResolvedValueOnce(stop);
    const { listenForThisWindow } = await import('./chassis.js');
    const unlisten = await listenForThisWindow('ork:launch-state', () => {});
    unlisten();
    expect(stop).toHaveBeenCalledOnce();
  });
});
