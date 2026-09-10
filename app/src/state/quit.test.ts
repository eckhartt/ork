/**
 * Closing the window (`01M21W87VB`).
 *
 * "UI close/quit flushes all drafts and pending UI state and waits for
 * acknowledgements. Any failure or unresolved conflicting copy keeps the window
 * open with Retry or explicit Quit and discard unsaved changes" (specification
 * `01M21RJYQP`, decision 7).
 *
 * Two halves, and they are tested differently. The **order and the verdict** are
 * pure over injected steps, the way `repos/close.test.ts` tests one repository's
 * close. What is actually unsaved is the draft store's own answer, so the second
 * half drives the real store and the real save scheduler across two
 * registrations — which is the case the old one-repository handshake could not
 * have got right.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion } from '@ork/core/types';
import { setCurrentRepo } from '../launch/repoScope.js';
import {
  discardRecovery,
  draftScopes,
  draftText,
  flushAllDrafts,
  forgetDrafts,
  noteEdit,
  observeBody,
  recoveryOf,
  setDraftSaver,
  unsavedIn,
} from '../editor/drafts.js';
import { flushArrangement, resetArrangement, saveTabs, setArrangementTransport } from './arrangement.js';
import { discardPendingSaves, hasPending, resetSaves, saveState } from './saves.js';
import { discardForQuit, flushForQuit, type QuitSteps } from './quit.js';

/** Steps that say everything is saved, so a case can spoil exactly one. */
const clean = (over: Partial<QuitSteps> = {}): QuitSteps => ({
  flushDrafts: vi.fn().mockResolvedValue(undefined),
  scopes: () => [],
  unsavedIn: () => null,
  flushView: vi.fn().mockResolvedValue(true),
  viewError: () => null,
  disconnect: vi.fn().mockResolvedValue(undefined),
  ...over,
});

describe('the quit flush, as an order of steps', () => {
  it('flushes the drafts, then the arrangement, then gives the session back', async () => {
    const order: string[] = [];
    const steps = clean({
      flushDrafts: vi.fn().mockImplementation(async () => void order.push('drafts')),
      flushView: vi.fn().mockImplementation(async () => {
        order.push('view');
        return true;
      }),
      disconnect: vi.fn().mockImplementation(async () => void order.push('disconnect')),
    });
    await expect(flushForQuit(steps)).resolves.toEqual({ ok: true });
    // Text first: it is what a reader would mind losing most, and there is no
    // reason to make it wait behind a viewport. The disconnect is last because
    // it is the only step that is not a save.
    expect(order).toEqual(['drafts', 'view', 'disconnect']);
  });

  it('asks every repository holding a draft, not the selected one', async () => {
    const asked: string[] = [];
    const steps = clean({
      scopes: () => ['reg-a', 'reg-b', 'reg-c'],
      unsavedIn: (registration) => {
        asked.push(registration);
        return null;
      },
    });
    await flushForQuit(steps);
    expect(asked).toEqual(['reg-a', 'reg-b', 'reg-c']);
  });

  it('collects every blocker rather than the first', async () => {
    // A repository close reports one problem because the reader is closing one
    // repository. A quit is the whole window: a reader who fixes the one thing
    // they were shown and is refused again has been told half the truth twice.
    const steps = clean({
      scopes: () => ['reg-a', 'reg-b'],
      unsavedIn: (registration) =>
        registration === 'reg-a' ? 'one draft is still unsaved' : 'two drafts are still unsaved',
      flushView: vi.fn().mockResolvedValue(false),
      viewError: () => 'the ork service is not connected, so nothing was saved',
    });
    expect(await flushForQuit(steps)).toEqual({
      ok: false,
      blockers: [
        { registration: 'reg-a', reason: 'one draft is still unsaved' },
        { registration: 'reg-b', reason: 'two drafts are still unsaved' },
        { registration: null, reason: 'the ork service is not connected, so nothing was saved' },
      ],
    });
  });

  it('stores the arrangement even when a draft has already refused the quit', async () => {
    // The quit is not going to happen, but the tabs and panes are still worth
    // storing, and storing them costs a round trip that was going out anyway.
    const flushView = vi.fn().mockResolvedValue(true);
    const steps = clean({ scopes: () => ['reg-a'], unsavedIn: () => 'one draft is still unsaved', flushView });
    expect((await flushForQuit(steps)).ok).toBe(false);
    expect(flushView).toHaveBeenCalledOnce();
  });

  it('never gives the session back while anything is unsaved', async () => {
    // The window is staying. A session closed under it would take every
    // subscription with it and leave the reader looking at a dead canvas while
    // they decide what to do about their text.
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const steps = clean({ scopes: () => ['reg-a'], unsavedIn: () => 'held', disconnect });
    await flushForQuit(steps);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('quits anyway when the session could not be closed', async () => {
    // Everything the reader typed is acknowledged by here. A session the daemon
    // has to expire on its own costs a minute of its bookkeeping; refusing the
    // quit over it would cost the reader their quit.
    const steps = clean({ disconnect: vi.fn().mockRejectedValue(new Error('socket gone')) });
    await expect(flushForQuit(steps)).resolves.toEqual({ ok: true });
  });

  it('names the window itself when it is the arrangement that would not store', async () => {
    const steps = clean({ flushView: vi.fn().mockResolvedValue(false), viewError: () => null });
    expect(await flushForQuit(steps)).toEqual({
      ok: false,
      blockers: [{ registration: null, reason: 'the window arrangement is not stored' }],
    });
  });
});

// ── through the real stores, across two repositories ────────────────────

const A = 'reg-a';
const B = 'reg-b';
const EMPTY = bodyVersion('');
const echo = () =>
  vi.fn().mockImplementation((_at: string, _id: string, body: string) =>
    Promise.resolve({ body, bodyVersion: bodyVersion(body) }),
  );
/**
 * Type `text` into `node` while `at` is the selected repository — the only way
 * a draft is ever created, and the reason a quit has to ask the store which
 * registrations it is holding rather than ask the switcher.
 */
const typeIn = (at: string, node: string, text: string) => {
  setCurrentRepo(at);
  observeBody(node, '', bodyVersion(''));
  noteEdit(node, () => text);
};

/** The window's real steps, over the real stores. */
const realSteps = (over: Partial<QuitSteps> = {}): QuitSteps => ({
  flushDrafts: () => flushAllDrafts(),
  scopes: () => draftScopes(),
  unsavedIn,
  flushView: () => flushArrangement(),
  viewError: () => saveState().error,
  disconnect: vi.fn().mockResolvedValue(undefined),
  ...over,
});

const snapshot = { v: 2 as const, tabs: [], activeId: 'one', mru: [] };

describe('the quit flush, over the stores it actually reaches', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const at of [A, B]) forgetDrafts(at);
    resetSaves();
    resetArrangement();
  });
  afterEach(() => {
    for (const at of [A, B]) forgetDrafts(at);
    resetSaves();
    resetArrangement();
    vi.useRealTimers();
  });

  it('saves text typed in a repository that is not on screen', async () => {
    // The one-repository handshake could flush only what was selected. A window
    // holding two repositories has to save both, and this is the case that
    // proves the ask reaches the one nobody is looking at.
    const saver = echo();
    setDraftSaver(saver);
    setArrangementTransport(vi.fn().mockResolvedValue(undefined));
    typeIn(A, 'n1', 'typed in A');
    typeIn(B, 'n2', 'typed in B');
    expect(await flushForQuit(realSteps())).toEqual({ ok: true });
    expect(saver.mock.calls).toEqual([
      [A, 'n1', 'typed in A', EMPTY],
      [B, 'n2', 'typed in B', EMPTY],
    ]);
  });

  it('sends the pending view snapshots before it lets the window go', async () => {
    // "Flush pending snapshots on explicit repository close and UI close"
    // (decision 6). The snapshot is inside the 300 ms debounce and would have
    // died with the process.
    const write = vi.fn().mockResolvedValue(undefined);
    setDraftSaver(echo());
    setArrangementTransport(write);
    saveTabs(A, snapshot);
    expect(hasPending()).toBe(true);
    expect(await flushForQuit(realSteps())).toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith(A, 'view.write', [{ tabs: snapshot }]);
    expect(hasPending()).toBe(false);
  });

  it('keeps the window open when a draft save fails, and quits after a retry', async () => {
    setArrangementTransport(vi.fn().mockResolvedValue(undefined));
    setDraftSaver(vi.fn().mockRejectedValue(Object.assign(new Error('daemon down'), { code: 'ORK_UNREACHABLE' })));
    typeIn(B, 'n3', 'text that could not go');
    const refused = await flushForQuit(realSteps());
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.blockers).toEqual([
      { registration: B, reason: 'daemon down' },
    ]);
    // The text is still here, which is what makes a Retry mean something.
    expect(draftText('n3', B)).toBe('text that could not go');

    // The daemon recovers, and the same ask goes out again — a Retry is a fresh
    // quit, not a resumed one.
    setDraftSaver(echo());
    expect(await flushForQuit(realSteps())).toEqual({ ok: true });
    expect(draftText('n3', B)).toBeNull();
  });

  it('treats an unresolved recovery copy as unsaved, until it is discarded', async () => {
    // "Unresolved recovery copies count as unsaved during close" (decision 5),
    // and a flush can never clear one: the reader has to copy it or drop it.
    setArrangementTransport(vi.fn().mockResolvedValue(undefined));
    setDraftSaver(
      vi.fn().mockRejectedValue(
        Object.assign(new Error('stale'), {
          code: 'ORK_BODY_CONFLICT',
          details: { body: 'what somebody else wrote', bodyVersion: bodyVersion('what somebody else wrote') },
        }),
      ),
    );
    typeIn(A, 'n4', 'what I wrote');
    const refused = await flushForQuit(realSteps());
    expect(refused.ok).toBe(false);
    expect(recoveryOf('n4', A)?.text).toBe('what I wrote');
    expect(refused.ok === false && refused.blockers[0]?.reason).toContain(
      'copy it or discard it before closing',
    );

    // Discarding the copy is the reader's answer, and the quit then goes.
    discardRecovery('n4', A);
    setDraftSaver(echo());
    expect(await flushForQuit(realSteps())).toEqual({ ok: true });
  });
});

describe('quit and discard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const at of [A, B]) forgetDrafts(at);
    resetSaves();
    resetArrangement();
  });
  afterEach(() => {
    for (const at of [A, B]) forgetDrafts(at);
    resetSaves();
    resetArrangement();
    vi.useRealTimers();
  });

  it('drops the text and the queued snapshots, in every repository', async () => {
    setArrangementTransport(vi.fn().mockRejectedValue(new Error('nope')));
    setDraftSaver(vi.fn().mockRejectedValue(Object.assign(new Error('down'), { code: 'ORK_UNREACHABLE' })));
    typeIn(A, 'n5', 'unsent A');
    typeIn(B, 'n6', 'unsent B');
    saveTabs(A, snapshot);
    await flushForQuit(realSteps());
    expect((await flushForQuit(realSteps())).ok).toBe(false);

    discardForQuit({ scopes: draftScopes, forgetDrafts, discardPendingSaves });

    expect(draftScopes()).toEqual([]);
    expect(draftText('n5', A)).toBeNull();
    expect(draftText('n6', B)).toBeNull();
    expect(hasPending()).toBe(false);
    expect(saveState().error).toBeNull();
  });

  it('cannot reach a write the daemon already acknowledged', async () => {
    // "Discard applies to remaining in-memory state only and does not undo
    // acknowledged graph/SQLite writes" (decision 7). What proves it is that
    // discard has nothing to send: the acknowledged save left these stores at
    // the acknowledgement, and nothing here talks to a daemon at all.
    const saver = echo();
    const write = vi.fn().mockResolvedValue(undefined);
    setDraftSaver(saver);
    setArrangementTransport(write);
    typeIn(A, 'n7', 'this one landed');
    saveTabs(A, snapshot);
    expect(await flushForQuit(realSteps())).toEqual({ ok: true });
    const sent = [...saver.mock.calls, ...write.mock.calls];

    discardForQuit({ scopes: draftScopes, forgetDrafts, discardPendingSaves });

    expect([...saver.mock.calls, ...write.mock.calls]).toEqual(sent);
  });
});
