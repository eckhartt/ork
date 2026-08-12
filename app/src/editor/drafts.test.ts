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
  draftStatus,
  draftText,
  flushDraft,
  flushDraftsOnUnload,
  holdDraft,
  noteEdit,
  resumeDraft,
  setDraftSaver,
} from './drafts.js';

const frozen = () => Object.assign(new Error('decision is done and frozen'), { code: 'ORK_FROZEN' });

describe('draft store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces then saves', async () => {
    const saver = vi.fn().mockResolvedValue(undefined);
    setDraftSaver(saver);
    noteEdit('a', 'he');
    noteEdit('a', 'hello');
    expect(draftStatus('a').state).toBe('dirty');
    expect(saver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith('a', 'hello');
    expect(draftStatus('a').state).toBe('saved');
    expect(draftText('a')).toBeNull();
  });

  it('keeps the text and retries when a save is rejected', async () => {
    const saver = vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(undefined);
    setDraftSaver(saver);
    noteEdit('b', 'draft text');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('b').state).toBe('error');
    expect(draftStatus('b').error).toBe('fetch failed');
    expect(draftText('b')).toBe('draft text'); // survives the failure
    await vi.advanceTimersByTimeAsync(1500);
    expect(saver).toHaveBeenCalledTimes(2);
    expect(draftStatus('b').state).toBe('saved');
  });

  it('does not retry a permanent rejection but keeps the text', async () => {
    const saver = vi.fn().mockRejectedValue(frozen());
    setDraftSaver(saver);
    noteEdit('c', 'into the freeze');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('c').state).toBe('error');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saver).toHaveBeenCalledTimes(1);
    expect(draftText('c')).toBe('into the freeze');
  });

  it('flushes early without waiting out the debounce', async () => {
    const saver = vi.fn().mockResolvedValue(undefined);
    setDraftSaver(saver);
    noteEdit('d', 'typed');
    await flushDraft('d');
    expect(saver).toHaveBeenCalledExactlyOnceWith('d', 'typed');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledTimes(1); // the debounce timer was cancelled
  });

  it('holds a draft instead of saving into a freeze, and resumes on unfreeze', async () => {
    const saver = vi.fn().mockResolvedValue(undefined);
    setDraftSaver(saver);
    noteEdit('e', 'mid-edit when the freeze landed');
    holdDraft('e', 'the node became read-only');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saver).not.toHaveBeenCalled();
    expect(draftStatus('e').state).toBe('held');
    expect(draftText('e')).toBe('mid-edit when the freeze landed');
    await flushDraft('e'); // an unmount flush must not push a held draft
    expect(saver).not.toHaveBeenCalled();
    resumeDraft('e');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith('e', 'mid-edit when the freeze landed');
  });

  it('discard is the only path that drops text, and asks for a re-seed', async () => {
    const saver = vi.fn().mockRejectedValue(frozen());
    setDraftSaver(saver);
    noteEdit('f', 'goodbye');
    await vi.advanceTimersByTimeAsync(900);
    const before = draftStatus('f').revision;
    discardDraft('f');
    expect(draftText('f')).toBeNull();
    expect(draftStatus('f').state).toBe('clean');
    expect(draftStatus('f').revision).toBe(before + 1);
  });

  it('re-arms when the user types while a save is in flight', async () => {
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockResolvedValue(undefined);
    setDraftSaver(saver);
    noteEdit('g', 'first');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('g').state).toBe('saving');
    noteEdit('g', 'first and second');
    release();
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenNthCalledWith(2, 'g', 'first and second');
    expect(draftText('g')).toBeNull();
  });

  it('pushes pending text on unload, once per version', async () => {
    const saver = vi.fn().mockRejectedValue(new Error('daemon down'));
    setDraftSaver(saver);
    noteEdit('h', 'about to quit');
    const sent: Array<[string, string]> = [];
    flushDraftsOnUnload((id, body) => sent.push([id, body]));
    flushDraftsOnUnload((id, body) => sent.push([id, body])); // beforeunload + pagehide
    expect(sent.filter(([id]) => id === 'h')).toEqual([['h', 'about to quit']]);
  });

  it('does not push a held draft on unload', () => {
    setDraftSaver(vi.fn().mockResolvedValue(undefined));
    noteEdit('i', 'frozen text');
    holdDraft('i', 'read-only');
    const sent: string[] = [];
    flushDraftsOnUnload((id) => sent.push(id));
    expect(sent).toEqual([]);
  });

  it('reports a missing transport as a retryable failure, keeping the text', async () => {
    setDraftSaver(null);
    noteEdit('j', 'offline text');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('j').state).toBe('error');
    expect(draftText('j')).toBe('offline text');
  });
});
