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

/** The daemon answers with the body it stored. */
const echo = () => vi.fn().mockImplementation((_id: string, body: string) => Promise.resolve(body));
const rejecting = (code: string, message: string) =>
  vi.fn().mockRejectedValue(Object.assign(new Error(message), { code }));

describe('draft store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces then saves', async () => {
    const saver = echo();
    setDraftSaver(saver);
    noteEdit('a', () => 'he');
    noteEdit('a', () => 'hello');
    expect(draftStatus('a').state).toBe('dirty');
    expect(saver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith('a', 'hello');
    expect(draftStatus('a').state).toBe('saved');
    expect(draftText('a')).toBeNull();
  });

  it('serializes the document at save time, not per keystroke', async () => {
    setDraftSaver(echo());
    const read = vi.fn(() => 'typed');
    noteEdit('b', read);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the text and retries when a save is rejected', async () => {
    const saver = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockImplementation((_id: string, body: string) => Promise.resolve(body));
    setDraftSaver(saver);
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
    noteEdit('e', () => 'typed');
    await flushDraft('e');
    expect(saver).toHaveBeenCalledExactlyOnceWith('e', 'typed');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledTimes(1); // the debounce timer was cancelled
  });

  it('holds a draft instead of saving into a freeze, and resumes on unfreeze', async () => {
    const saver = echo();
    setDraftSaver(saver);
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
    expect(saver).toHaveBeenCalledExactlyOnceWith('f', 'mid-edit when the freeze landed');
  });

  it('discard is the only path that drops text, and asks for a re-seed', async () => {
    setDraftSaver(rejecting('ORK_FROZEN', 'frozen'));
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
      .mockImplementationOnce(() => new Promise<string>((resolve) => (release = () => resolve('first'))))
      .mockImplementation((_id: string, body: string) => Promise.resolve(body));
    setDraftSaver(saver);
    noteEdit('h', () => 'first');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('h').state).toBe('saving');
    noteEdit('h', () => 'first and second');
    release();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenNthCalledWith(2, 'h', 'first and second');
    expect(draftText('h')).toBeNull();
  });

  // The graph arrives on the websocket well after the RPC resolves. In that
  // window the body prop is still the pre-save text, and a remount that seeds
  // from it resurrects the old paragraph and then writes it back.
  it('seeds from the save the graph has not broadcast back yet', async () => {
    setDraftSaver(echo());
    observeBody('i', 'before');
    noteEdit('i', () => 'before and after');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('i').state).toBe('saved');
    expect(draftSeed('i', 'before')).toBe('before and after');
    expect(observeBody('i', 'before')).toBeNull(); // stale echo, not applied
    expect(observeBody('i', 'before and after')).toBe('before and after');
    expect(draftSeed('i', 'before and after')).toBe('before and after');
  });

  it('yields to a write by someone else that lands instead of our echo', async () => {
    setDraftSaver(echo());
    observeBody('j', 'before');
    noteEdit('j', () => 'ours');
    await vi.advanceTimersByTimeAsync(900);
    expect(observeBody('j', 'theirs')).toBe('theirs');
    expect(draftSeed('j', 'theirs')).toBe('theirs');
  });

  it('never yields to the graph while text is unsaved', async () => {
    setDraftSaver(rejecting('ORK_NOT_FOUND', 'no node k'));
    noteEdit('k', () => 'still typing');
    expect(observeBody('k', 'whatever the graph says')).toBeNull();
    await vi.advanceTimersByTimeAsync(900);
    expect(observeBody('k', 'whatever the graph says')).toBeNull();
    expect(draftSeed('k', 'whatever the graph says')).toBe('still typing');
  });

  it('carries the text on stranded drafts, for nodes the panel cannot open', async () => {
    setDraftSaver(rejecting('ORK_NOT_FOUND', 'no node l'));
    noteEdit('l', () => 'text with nowhere to go');
    await vi.advanceTimersByTimeAsync(900);
    const row = strandedDrafts().find((draft) => draft.nodeId === 'l');
    expect(row).toMatchObject({ state: 'error', text: 'text with nowhere to go' });
  });

  it('pushes pending text on unload, once it has been accepted', () => {
    setDraftSaver(rejecting('ORK_UNREACHABLE', 'daemon down'));
    noteEdit('m', () => 'about to quit');
    const sent: string[] = [];
    const send = (accept: boolean) => (id: string, body: string) => {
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
    noteEdit('n', () => 'frozen text');
    holdDraft('n', 'read-only');
    const sent: string[] = [];
    flushDraftsOnUnload((id) => {
      sent.push(id);
      return true;
    });
    expect(sent).not.toContain('n');
  });

  it('reports a missing transport as a retryable failure, keeping the text', async () => {
    setDraftSaver(null);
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
      .mockImplementationOnce(() => new Promise<string>((resolve) => (release = () => resolve('one'))))
      .mockImplementation((_id: string, body: string) => Promise.resolve(body));
    setDraftSaver(saver);
    noteEdit('p', () => 'one');
    noteEdit('q', () => 'two');
    await vi.advanceTimersByTimeAsync(900); // 'p' is now in flight
    expect(draftStatus('p').state).toBe('saving');
    noteEdit('p', () => 'one and more');
    release();
    await flushAllDrafts();
    expect(draftText('p')).toBeNull();
    expect(draftText('q')).toBeNull();
    expect(saver.mock.calls.filter(([id]) => id === 'p')).toEqual([
      ['p', 'one'],
      ['p', 'one and more'],
    ]);
  });

  // The chassis's ask names what it is for — quit, or a repo switch — and the
  // report must echo that purpose back, so the chassis resolves the operation
  // that asked instead of exiting under a switch.
  it('reports flush completion with the purpose of the ask', async () => {
    const saver = echo();
    setDraftSaver(saver);
    const invoke = vi.fn().mockResolvedValue(undefined);
    noteEdit('r', () => 'switching repos');
    await flushForChassis('switch', invoke);
    expect(saver).toHaveBeenCalledExactlyOnceWith('r', 'switching repos');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('drafts_flushed', { purpose: 'switch' });
    noteEdit('s', () => 'now quitting');
    await flushForChassis('quit', invoke);
    expect(saver).toHaveBeenNthCalledWith(2, 's', 'now quitting');
    expect(invoke).toHaveBeenNthCalledWith(2, 'drafts_flushed', { purpose: 'quit' });
  });

  it('reports even when a save fails or the report itself is refused', async () => {
    setDraftSaver(rejecting('ORK_UNREACHABLE', 'daemon down'));
    const invoke = vi.fn().mockRejectedValue(new Error('webview going away'));
    noteEdit('t', () => 'kept for the retry');
    await flushForChassis('quit', invoke);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('drafts_flushed', { purpose: 'quit' });
    expect(draftText('t')).toBe('kept for the retry'); // the text survives
  });
});
