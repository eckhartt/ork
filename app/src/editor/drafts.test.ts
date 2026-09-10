/**
 * The save lifecycle is the one place in this app where a bug costs the user
 * text they typed, so it is tested away from React entirely.
 *
 * The app has no test script on purpose: Vite 7 needs node >= 20.19 and the
 * repo's default node is older, so wiring `npm test` here would break the
 * root `npm test --workspaces`. Run it directly:
 *
 *   cd app && /opt/homebrew/bin/node ../node_modules/.bin/vitest run
 *
 * The store is module state, so no node id is reused between cases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion } from '@ork/core/types';
import {
  discardDraft,
  draftSeed,
  draftStatus,
  draftText,
  flushAllDrafts,
  flushDraft,
  flushDraftsOnUnload,
  flushForChassis,
  holdDraft,
  noteEdit,
  observeBody,
  resumeDraft,
  setDraftSaver,
  strandedDrafts,
} from './drafts.js';

/** The daemon answers with the body it stored, and the version it is now at. */
const stored = (body: string) => ({ body, bodyVersion: bodyVersion(body) });
const echo = () =>
  vi.fn().mockImplementation((_at: string, _id: string, body: string) =>
    Promise.resolve(stored(body)),
  );
const rejecting = (code: string, message: string) =>
  vi.fn().mockRejectedValue(Object.assign(new Error(message), { code }));

/**
 * The version of an empty body — what a node the tests seeded with `''` is at,
 * and therefore the precondition every first save below names.
 */
const EMPTY = bodyVersion('');

/**
 * The registration these cases type in.
 *
 * Nothing is selected in a unit test, so the scope is the empty one — which is
 * exactly what browser development against a manual daemon gets before a
 * repository is open, and it is a scope like any other. The registration keying
 * itself is pinned in `drafts.scope.test.ts`.
 */
const HERE = '';

/**
 * What the graph told the draft store this node's body is.
 *
 * Every case does this before typing, because the app does: a save names the
 * version its text was written against (`01M21W85DD`), and the only place that
 * version can come from is a read. A draft store that had never been told
 * would have nothing to name — see the `no base` case at the end.
 */
const seed = (nodeId: string, body = '') => observeBody(nodeId, body, bodyVersion(body));

describe('draft store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces then saves', async () => {
    const saver = echo();
    setDraftSaver(saver);
    seed('a');
    noteEdit('a', () => 'he');
    noteEdit('a', () => 'hello');
    expect(draftStatus('a').state).toBe('dirty');
    expect(saver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'a', 'hello', EMPTY);
    expect(draftStatus('a').state).toBe('saved');
    expect(draftText('a')).toBeNull();
  });

  it('serializes the document at save time, not per keystroke', async () => {
    setDraftSaver(echo());
    const read = vi.fn(() => 'typed');
    seed('b');
    noteEdit('b', read);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the text and retries when a save is rejected', async () => {
    const saver = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockImplementation((_at: string, _id: string, body: string) =>
        Promise.resolve(stored(body)),
      );
    setDraftSaver(saver);
    seed('c');
    noteEdit('c', () => 'draft text');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('c').state).toBe('error');
    expect(draftStatus('c').error).toBe('fetch failed');
    expect(draftText('c')).toBe('draft text'); // survives the failure
    await vi.advanceTimersByTimeAsync(1500);
    expect(saver).toHaveBeenCalledTimes(2);
    expect(draftStatus('c').state).toBe('saved');
  });

  it('does not retry a permanent rejection but keeps the text', async () => {
    const saver = rejecting('ORK_FROZEN', 'decision is done and frozen');
    setDraftSaver(saver);
    seed('d');
    noteEdit('d', () => 'into the freeze');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('d').state).toBe('error');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saver).toHaveBeenCalledTimes(1);
    expect(draftText('d')).toBe('into the freeze');
  });

  it('flushes early without waiting out the debounce', async () => {
    const saver = echo();
    setDraftSaver(saver);
    seed('e');
    noteEdit('e', () => 'typed');
    await flushDraft('e');
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'e', 'typed', EMPTY);
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledTimes(1); // the debounce timer was cancelled
  });

  it('holds a draft instead of saving into a freeze, and resumes on unfreeze', async () => {
    const saver = echo();
    setDraftSaver(saver);
    seed('f');
    noteEdit('f', () => 'mid-edit when the freeze landed');
    holdDraft('f', 'the node became read-only');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saver).not.toHaveBeenCalled();
    expect(draftStatus('f').state).toBe('held');
    expect(draftText('f')).toBe('mid-edit when the freeze landed');
    await flushDraft('f'); // an unmount flush must not push a held draft
    expect(saver).not.toHaveBeenCalled();
    resumeDraft('f');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'f', 'mid-edit when the freeze landed', EMPTY);
  });

  it('discard is the only path that drops text, and asks for a re-seed', async () => {
    setDraftSaver(rejecting('ORK_FROZEN', 'frozen'));
    seed('g');
    noteEdit('g', () => 'goodbye');
    await vi.advanceTimersByTimeAsync(900);
    const before = draftStatus('g').revision;
    discardDraft('g');
    expect(draftText('g')).toBeNull();
    expect(draftStatus('g').state).toBe('clean');
    expect(draftStatus('g').revision).toBe(before + 1);
    expect(draftSeed('g', 'the node body')).toBe('the node body');
  });

  it('re-arms when the user types while a save is in flight', async () => {
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve(stored('first')))),
      )
      .mockImplementation((_at: string, _id: string, body: string) =>
        Promise.resolve(stored(body)),
      );
    setDraftSaver(saver);
    seed('h');
    noteEdit('h', () => 'first');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('h').state).toBe('saving');
    noteEdit('h', () => 'first and second');
    release();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenNthCalledWith(2, HERE, 'h', 'first and second', bodyVersion('first'));
    expect(draftText('h')).toBeNull();
  });

  // The graph arrives on the websocket well after the RPC resolves. In that
  // window the body prop is still the pre-save text, and a remount that seeds
  // from it resurrects the old paragraph and then writes it back.
  it('seeds from the save the graph has not broadcast back yet', async () => {
    setDraftSaver(echo());
    seed('i', 'before');
    noteEdit('i', () => 'before and after');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('i').state).toBe('saved');
    expect(draftSeed('i', 'before')).toBe('before and after');
    expect(observeBody('i', 'before', bodyVersion('before'))).toBeNull(); // stale echo, not applied
    expect(observeBody('i', 'before and after', bodyVersion('before and after'))).toBe(
      'before and after',
    );
    expect(draftSeed('i', 'before and after')).toBe('before and after');
  });

  it('yields to a write by someone else that lands instead of our echo', async () => {
    setDraftSaver(echo());
    seed('j', 'before');
    noteEdit('j', () => 'ours');
    await vi.advanceTimersByTimeAsync(900);
    expect(observeBody('j', 'theirs', bodyVersion('theirs'))).toBe('theirs');
    expect(draftSeed('j', 'theirs')).toBe('theirs');
  });

  it('never yields to the graph while text is unsaved', async () => {
    setDraftSaver(rejecting('ORK_NOT_FOUND', 'no node k'));
    seed('k');
    noteEdit('k', () => 'still typing');
    const theirs = bodyVersion('whatever the graph says');
    expect(observeBody('k', 'whatever the graph says', theirs)).toBeNull();
    await vi.advanceTimersByTimeAsync(900);
    expect(observeBody('k', 'whatever the graph says', theirs)).toBeNull();
    expect(draftSeed('k', 'whatever the graph says')).toBe('still typing');
  });

  it('carries the text on stranded drafts, for nodes the panel cannot open', async () => {
    setDraftSaver(rejecting('ORK_NOT_FOUND', 'no node l'));
    seed('l');
    noteEdit('l', () => 'text with nowhere to go');
    await vi.advanceTimersByTimeAsync(900);
    const row = strandedDrafts().find((draft) => draft.nodeId === 'l');
    expect(row).toMatchObject({ state: 'error', text: 'text with nowhere to go' });
  });

  it('pushes pending text on unload, once it has been accepted', () => {
    setDraftSaver(rejecting('ORK_UNREACHABLE', 'daemon down'));
    seed('m');
    noteEdit('m', () => 'about to quit');
    const sent: string[] = [];
    const send = (accept: boolean) => (_at: string, id: string, body: string) => {
      if (id === 'm') sent.push(body);
      return accept;
    };
    flushDraftsOnUnload(send(false)); // refused: quota, or unknowable
    flushDraftsOnUnload(send(true)); // pagehide gets to try again
    flushDraftsOnUnload(send(true)); // now it is known sent
    expect(sent).toEqual(['about to quit', 'about to quit']);
  });

  it('does not push a held draft on unload', () => {
    setDraftSaver(echo());
    seed('n');
    noteEdit('n', () => 'frozen text');
    holdDraft('n', 'read-only');
    const sent: string[] = [];
    flushDraftsOnUnload((_at, id) => {
      sent.push(id);
      return true;
    });
    expect(sent).not.toContain('n');
  });

  it('reports a missing transport as a retryable failure, keeping the text', async () => {
    setDraftSaver(null);
    seed('o');
    noteEdit('o', () => 'offline text');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('o').state).toBe('error');
    expect(draftText('o')).toBe('offline text');
  });

  // What the desktop shell awaits before it lets the window go.
  it('flushAllDrafts settles every node, including text typed mid-flight', async () => {
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve(stored('one')))),
      )
      .mockImplementation((_at: string, _id: string, body: string) =>
        Promise.resolve(stored(body)),
      );
    setDraftSaver(saver);
    seed('p');
    noteEdit('p', () => 'one');
    seed('q');
    noteEdit('q', () => 'two');
    await vi.advanceTimersByTimeAsync(900); // 'p' is now in flight
    expect(draftStatus('p').state).toBe('saving');
    noteEdit('p', () => 'one and more');
    release();
    await flushAllDrafts();
    expect(draftText('p')).toBeNull();
    expect(draftText('q')).toBeNull();
    expect(saver.mock.calls.filter(([, id]) => id === 'p')).toEqual([
      [HERE, 'p', 'one', EMPTY],
      // The second save names what the first one committed, not what the
      // editor started from: the base advances with every accepted save.
      [HERE, 'p', 'one and more', bodyVersion('one')],
    ]);
  });

  // The chassis's ask names what it is for — a quit, or this window closing —
  // and the report must echo that purpose back, so the chassis resolves the
  // operation that asked instead of exiting under the other one.
  it('reports flush completion with the purpose of the ask', async () => {
    const saver = echo();
    setDraftSaver(saver);
    const invoke = vi.fn().mockResolvedValue(undefined);
    seed('r');
    noteEdit('r', () => 'closing the window');
    await flushForChassis('close', invoke);
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'r', 'closing the window', EMPTY);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('drafts_flushed', { purpose: 'close' });
    seed('s');
    noteEdit('s', () => 'now quitting');
    await flushForChassis('quit', invoke);
    expect(saver).toHaveBeenNthCalledWith(2, HERE, 's', 'now quitting', EMPTY);
    expect(invoke).toHaveBeenNthCalledWith(2, 'drafts_flushed', { purpose: 'quit' });
  });

  // ── the body precondition (`01M21W85DD`) ───────────────────────────

  it('saves against the version the graph last showed, not against nothing', async () => {
    const saver = echo();
    setDraftSaver(saver);
    seed('u', 'what the graph says');
    noteEdit('u', () => 'what I typed');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(
      HERE,
      'u',
      'what I typed',
      bodyVersion('what the graph says'),
    );
  });

  it('does not advance the base while a draft is unsaved', async () => {
    // Somebody else's body arriving mid-edit must not become the version this
    // draft claims to replace — that would turn a conflict into a silent
    // overwrite of their text.
    const saver = echo();
    setDraftSaver(saver);
    seed('v', 'the original');
    noteEdit('v', () => 'mine');
    expect(observeBody('v', 'theirs', bodyVersion('theirs'))).toBeNull();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'v', 'mine', bodyVersion('the original'));
  });

  it('keeps the text and stops retrying when the save conflicts', async () => {
    // Waiting cannot turn a stale base into a current one, so a conflict is
    // permanent: the draft is surfaced with its text intact instead of
    // spinning. The Copy / Discard recovery is `01M21W87H9`.
    const saver = rejecting('ORK_BODY_CONFLICT', 'edited elsewhere');
    setDraftSaver(saver);
    seed('w', 'the original');
    noteEdit('w', () => 'my paragraph');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('w').state).toBe('error');
    expect(draftStatus('w').error).toMatch(/edited elsewhere while you were typing/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saver).toHaveBeenCalledTimes(1);
    expect(draftText('w')).toBe('my paragraph');
    expect(strandedDrafts().find((draft) => draft.nodeId === 'w')).toMatchObject({
      state: 'error',
      text: 'my paragraph',
    });
  });

  it('refuses to save at all when nothing told it which body it replaces', async () => {
    // Unreachable through the editor, which observes before the first
    // keystroke — and it must fail visibly rather than become an
    // unconditional write if it ever is reached.
    const saver = echo();
    setDraftSaver(saver);
    noteEdit('x', () => 'no base for this');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).not.toHaveBeenCalled();
    expect(draftStatus('x').state).toBe('error');
    expect(draftText('x')).toBe('no base for this');
  });

  it('does not push an unload beacon it cannot make conditional', async () => {
    // The unload path cannot hear a refusal, so an unconditional beacon there
    // would be the one write in the app that could overwrite unseen.
    setDraftSaver(echo());
    noteEdit('y', () => 'about to quit, with no base');
    const sent: string[] = [];
    flushDraftsOnUnload((_at, id) => {
      sent.push(id);
      return true;
    });
    expect(sent).not.toContain('y');
  });

  it('sends the base with the unload beacon once it has one', async () => {
    setDraftSaver(echo());
    seed('z', 'on disk');
    noteEdit('z', () => 'about to quit');
    const sent: unknown[][] = [];
    flushDraftsOnUnload((_at, id, body, version) => {
      if (id === 'z') sent.push([id, body, version]);
      return true;
    });
    expect(sent).toEqual([['z', 'about to quit', bodyVersion('on disk')]]);
  });

  it('reports even when a save fails or the report itself is refused', async () => {
    setDraftSaver(rejecting('ORK_UNREACHABLE', 'daemon down'));
    const invoke = vi.fn().mockRejectedValue(new Error('webview going away'));
    seed('t');
    noteEdit('t', () => 'kept for the retry');
    await flushForChassis('quit', invoke);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('drafts_flushed', { purpose: 'quit' });
    expect(draftText('t')).toBe('kept for the retry'); // the text survives
  });
});
