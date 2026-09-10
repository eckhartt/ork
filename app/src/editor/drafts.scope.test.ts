import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion } from '@ork/core/types';
import { setCurrentRepo } from '../launch/repoScope.js';
import {
  discardDraft,
  discardRecovery,
  draftKey,
  draftStatus,
  draftText,
  flushAllDrafts,
  flushDraftsOnUnload,
  forgetDrafts,
  noteEdit,
  observeBody,
  recoveryOf,
  setDraftSaver,
  strandedDrafts,
  unsavedIn,
} from './drafts.js';

/**
 * Drafts are keyed by registration and node, and a draft saves through the
 * registration it was typed in.
 *
 * Both halves matter for the same reason: node IDs are not unique across
 * repositories. `ROOT` is the same string in every graph, so a store keyed by
 * node alone would hand one repository's unsaved text to another's editor, and
 * a save that followed the *selection* would commit it onto a real node in the
 * wrong graph (specification `01M21RJYQP`, decisions 3 and 7).
 */

const A = 'reg-a';
const B = 'reg-b';
/** The node id both repositories have, which is the whole hazard. */
const SAME = '01aaaaaaaa11';

const stored = (body: string) => ({ body, bodyVersion: bodyVersion(body) });
const echo = () =>
  vi.fn().mockImplementation((_at: string, _id: string, body: string) =>
    Promise.resolve(stored(body)),
  );

/** Type in `node` while `at` is the selected repository. */
function typeIn(at: string, node: string, text: string) {
  setCurrentRepo(at);
  observeBody(node, '', bodyVersion(''));
  noteEdit(node, () => text);
}

beforeEach(() => {
  vi.useFakeTimers();
  forgetDrafts(A);
  forgetDrafts(B);
});

afterEach(() => {
  vi.useRealTimers();
  setCurrentRepo(null);
});

describe('one node id, two repositories', () => {
  it('keeps the two drafts apart', () => {
    typeIn(A, SAME, 'what I wrote in a');
    typeIn(B, SAME, 'what I wrote in b');
    setCurrentRepo(A);
    expect(draftText(SAME)).toBe('what I wrote in a');
    setCurrentRepo(B);
    expect(draftText(SAME)).toBe('what I wrote in b');
  });

  it('names the key by both, so neither half alone can address a draft', () => {
    expect(draftKey(A, SAME)).not.toBe(draftKey(B, SAME));
    // Not a NUL: a control byte in a key makes the file it lands in invisible
    // to `grep`, and these keys reach test output and error messages.
    expect(draftKey(A, SAME)).not.toContain('\u0000');
  });

  it('leaves the other repository’s draft exactly where it was after a switch', () => {
    // The switch itself: the reader types in a, goes to b, comes back. What
    // they typed is still there, unsaved, against the node they typed it in.
    typeIn(A, SAME, 'half a sentence');
    setCurrentRepo(B);
    expect(draftText(SAME)).toBeNull();
    expect(draftStatus(SAME).state).toBe('clean');
    setCurrentRepo(A);
    expect(draftText(SAME)).toBe('half a sentence');
    expect(draftStatus(SAME).state).toBe('dirty');
  });

  it('discards one without touching the other', () => {
    typeIn(A, SAME, 'in a');
    typeIn(B, SAME, 'in b');
    discardDraft(SAME, A);
    expect(draftText(SAME, A)).toBeNull();
    expect(draftText(SAME, B)).toBe('in b');
  });
});

describe('a draft saves through the repository it was typed in', () => {
  it('names that registration even when another one is selected', async () => {
    const saver = echo();
    setDraftSaver(saver);
    typeIn(A, SAME, 'typed in a');
    // The reader switches away before the debounce fires. The save that lands
    // afterwards must still go out on a's handle.
    setCurrentRepo(B);
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(A, SAME, 'typed in a', bodyVersion(''));
  });

  it('carries the registration on an unload send too', () => {
    setDraftSaver(echo());
    typeIn(A, SAME, 'about to quit');
    setCurrentRepo(B);
    const sent: string[][] = [];
    flushDraftsOnUnload((at, node, body) => {
      sent.push([at, node, body]);
      return true;
    });
    expect(sent).toEqual([[A, SAME, 'about to quit']]);
  });

  it('carries the registration on a stranded draft, so the retry finds it', async () => {
    setDraftSaver(vi.fn().mockRejectedValue(Object.assign(new Error('no'), { code: 'ORK_NOT_FOUND' })));
    typeIn(A, SAME, 'stranded');
    await vi.advanceTimersByTimeAsync(900);
    const row = strandedDrafts().find((draft) => draft.nodeId === SAME);
    expect(row?.scope).toBe(A);
    expect(row?.text).toBe('stranded');
  });
});

describe('a stale answer stays in the repository it was sent from', () => {
  it('never marks another repository’s draft of the same node saved', async () => {
    // The same node id in two clones, and only one of them is saving. An
    // answer is an answer for the entry it was sent from — every draft is its
    // own object under its own registration — so nothing about b's text can be
    // decided by a call that went out on a's handle (`01M21W87H9`).
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementation(
        () => new Promise((resolve) => (release = () => resolve(stored('typed in a')))),
      );
    setDraftSaver(saver);
    typeIn(A, SAME, 'typed in a');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(A, SAME, 'typed in a', bodyVersion(''));
    // The reader switches and types in the other clone while a's save is out.
    typeIn(B, SAME, 'typed in b');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(draftStatus(SAME, A).state).toBe('saved');
    expect(draftText(SAME, A)).toBeNull();
    // b never went out, and nothing about it moved.
    expect(draftStatus(SAME, B).state).toBe('dirty');
    expect(draftText(SAME, B)).toBe('typed in b');
  });

  it('keeps two recovery copies of one node id apart', async () => {
    setDraftSaver(
      vi.fn().mockImplementation((at: string, id: string) =>
        Promise.reject(
          Object.assign(new Error('moved on'), {
            code: 'ORK_BODY_CONFLICT',
            details: {
              id,
              body: `what ${at} stores`,
              bodyVersion: bodyVersion(`what ${at} stores`),
              expected: bodyVersion(''),
            },
          }),
        ),
      ),
    );
    typeIn(A, SAME, 'mine in a');
    typeIn(B, SAME, 'mine in b');
    await vi.advanceTimersByTimeAsync(900);
    expect(recoveryOf(SAME, A)).toMatchObject({
      text: 'mine in a',
      displacedBy: 'what reg-a stores',
    });
    expect(recoveryOf(SAME, B)).toMatchObject({
      text: 'mine in b',
      displacedBy: 'what reg-b stores',
    });
    // And discarding one is not a decision about the other.
    discardRecovery(SAME, A);
    expect(recoveryOf(SAME, A)).toBeNull();
    expect(recoveryOf(SAME, B)?.text).toBe('mine in b');
    expect(unsavedIn(A)).toBeNull();
    expect(unsavedIn(B)).not.toBeNull();
    discardRecovery(SAME, B);
  });
});

describe('what a close asks the draft store', () => {
  it('says nothing is unsaved in a repository with no drafts', () => {
    expect(unsavedIn(A)).toBeNull();
  });

  it('names the failure that would be lost, so the close can report it', async () => {
    setDraftSaver(
      vi.fn().mockRejectedValue(Object.assign(new Error('the daemon refused'), { code: 'ORK_FROZEN' })),
    );
    typeIn(A, SAME, 'cannot be saved');
    await vi.advanceTimersByTimeAsync(900);
    // The specific reason, in the reader's terms rather than the daemon's
    // (`01M21W87H9`): what a close reports is what a person has to act on.
    expect(unsavedIn(A)).toMatch(/frozen/);
    // And it is that repository's problem alone: closing b is unaffected.
    expect(unsavedIn(B)).toBeNull();
  });

  it('is clear once the flush has landed', async () => {
    setDraftSaver(echo());
    typeIn(A, SAME, 'saves fine');
    await flushAllDrafts(A);
    expect(unsavedIn(A)).toBeNull();
  });

  it('flushes only the repository it was asked about', async () => {
    const saver = echo();
    setDraftSaver(saver);
    typeIn(A, SAME, 'in a');
    typeIn(B, SAME, 'in b');
    await flushAllDrafts(A);
    expect(saver).toHaveBeenCalledExactlyOnceWith(A, SAME, 'in a', bodyVersion(''));
    expect(draftText(SAME, B)).toBe('in b');
  });

  it('forgets one repository’s drafts and keeps every other one’s', async () => {
    setDraftSaver(echo());
    typeIn(A, SAME, 'in a');
    typeIn(B, SAME, 'in b');
    await flushAllDrafts(A);
    forgetDrafts(A);
    expect(draftText(SAME, A)).toBeNull();
    expect(draftText(SAME, B)).toBe('in b');
  });
});
