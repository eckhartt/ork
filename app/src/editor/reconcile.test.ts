import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion, type GraphSnapshot, type NodeSnapshot } from '@ork/core/types';
import {
  discardDraft,
  discardRecovery,
  draftGeneration,
  draftSeed,
  draftStatus,
  draftText,
  flushAllDrafts,
  noteEdit,
  observeBody,
  recoveriesOf,
  recoveryOf,
  reconcileDraft,
  reconcileFromSnapshot,
  setDraftSaver,
  strandedDrafts,
  unsavedIn,
  draftMarks,
} from './drafts.js';
import { setCurrentRepo } from '../launch/repoScope.js';

/**
 * Draft reconciliation (`01M21W87H9`).
 *
 * A conflicting save used to leave text stranded with nothing to do about it.
 * Now the draft is put beside what the graph actually stores and the
 * comparison decides, in canonical representations on both sides:
 *
 *   * the stored text **is** this draft — somebody stored it, so it is saved;
 *   * the stored version is still this draft's **base** — nothing moved past
 *     it, so an ordinary conditional autosave can carry it;
 *   * otherwise the node moved on: the stored text is shown, and the text that
 *     lost is kept as a recovery copy behind Copy and Discard.
 *
 * "After conflict/reconnect, compare canonical representations … Copy leaves
 * recovery text available; Discard explicitly removes it. Unresolved recovery
 * copies count as unsaved during close" (specification `01M21RJYQP`,
 * decision 5).
 *
 * The store is module state, so no node id is reused between cases.
 */

const stored = (body: string) => ({ body, bodyVersion: bodyVersion(body) });
const echo = () =>
  vi
    .fn()
    .mockImplementation((_at: string, _id: string, body: string) => Promise.resolve(stored(body)));

/** The registration these cases type in — the same empty scope drafts.test uses. */
const HERE = '';

/** What the graph told the store this node holds, before the first keystroke. */
const seed = (nodeId: string, body = '') => observeBody(nodeId, body, bodyVersion(body));

/**
 * A daemon refusing a stale precondition, with the details a real refusal
 * carries: the competing body and the version it is now at (`01M21W85DD`).
 */
const conflicting = (nodeId: string, body: string, expected: string) =>
  vi.fn().mockRejectedValue(
    Object.assign(new Error('the body has moved on'), {
      code: 'ORK_BODY_CONFLICT',
      details: { id: nodeId, body, bodyVersion: bodyVersion(body), expected },
    }),
  );

/** A refusal that carries no details at all — an older daemon, or a bad one. */
const bareConflict = () =>
  vi.fn().mockRejectedValue(
    Object.assign(new Error('the body has moved on'), { code: 'ORK_BODY_CONFLICT' }),
  );

const rejecting = (code: string) =>
  vi.fn().mockRejectedValue(Object.assign(new Error(`the daemon said ${code}`), { code }));

/** One node in a snapshot, with only the fields reconciliation reads. */
const snapshotOf = (nodeId: string, body: string): GraphSnapshot =>
  ({
    nodes: [{ fm: { id: nodeId }, body, bodyVersion: bodyVersion(body) } as unknown as NodeSnapshot],
    problems: [],
  }) as GraphSnapshot;

describe('reconciling a draft with the stored body', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setCurrentRepo(null);
  });

  it('resolves as saved when the stored text is this draft', async () => {
    // Our own save landed and the answer was lost, or somebody typed exactly
    // the same thing. Either way the text is on disk, and calling it unsaved
    // would send the reader looking for an edit they have not lost.
    setDraftSaver(conflicting('r1', 'my paragraph', bodyVersion('')));
    seed('r1');
    noteEdit('r1', () => 'my paragraph');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('r1').state).toBe('saved');
    expect(draftText('r1')).toBeNull();
    expect(recoveryOf('r1')).toBeNull();
    expect(strandedDrafts().filter((row) => row.nodeId === 'r1')).toEqual([]);
  });

  it('resumes the conditional autosave when the stored version is still the base', async () => {
    const saver = echo();
    setDraftSaver(saver);
    seed('r2', 'the original');
    noteEdit('r2', () => 'mine');
    // The graph is exactly where this draft started from: nothing has moved
    // past it, so the precondition it names is current and the save can go.
    expect(reconcileDraft('r2', stored('the original'))).toBe('resume');
    expect(draftStatus('r2').state).toBe('dirty');
    expect(draftText('r2')).toBe('mine');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenCalledExactlyOnceWith(HERE, 'r2', 'mine', bodyVersion('the original'));
  });

  it('shows the stored text and keeps the draft behind Copy and Discard', async () => {
    setDraftSaver(conflicting('r3', 'their paragraph', bodyVersion('the original')));
    seed('r3', 'the original');
    noteEdit('r3', () => 'my paragraph');
    const before = draftStatus('r3').revision;
    await vi.advanceTimersByTimeAsync(900);

    expect(draftStatus('r3').state).toBe('recovered');
    // The editor re-seeds, and from the winner's text — not from the `body`
    // prop, which is still the pre-conflict body until the broadcast lands.
    expect(draftStatus('r3').revision).toBe(before + 1);
    expect(draftSeed('r3', 'the original')).toBe('their paragraph');
    // And the text that lost is kept, with the reason it lost.
    expect(recoveryOf('r3')).toMatchObject({
      text: 'my paragraph',
      code: 'ORK_BODY_CONFLICT',
      displacedBy: 'their paragraph',
    });
    expect(recoveryOf('r3')?.reason).toMatch(/edited elsewhere while you were typing/);
    expect(strandedDrafts().find((row) => row.nodeId === 'r3')).toMatchObject({
      kind: 'recovery',
      text: 'my paragraph',
    });
  });

  it('compares canonical representations, so a trailing newline is not a lost edit', async () => {
    // The version is computed over canonical text (`01M21W85DD`), and so is
    // this comparison: text that differs only by trailing whitespace is the
    // same body, and telling the reader they lost an edit to it would be a lie.
    setDraftSaver(conflicting('r4', 'same text\n\n', bodyVersion('')));
    seed('r4');
    noteEdit('r4', () => 'same text');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('r4').state).toBe('saved');
    expect(recoveryOf('r4')).toBeNull();
  });

  it('leaves a recovery copy after Copy and removes it only on Discard', async () => {
    setDraftSaver(conflicting('r5', 'theirs', bodyVersion('')));
    seed('r5');
    noteEdit('r5', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);

    // Copy is not a decision about the text: reading it — which is all the
    // clipboard does — leaves it exactly where it was.
    const copied = recoveryOf('r5')?.text;
    expect(copied).toBe('mine');
    expect(recoveryOf('r5')?.text).toBe('mine');
    expect(unsavedIn(HERE)).not.toBeNull();

    discardRecovery('r5');
    expect(recoveryOf('r5')).toBeNull();
    expect(draftStatus('r5').state).toBe('clean');
    expect(strandedDrafts().filter((row) => row.nodeId === 'r5')).toEqual([]);
  });

  it('counts an unresolved recovery copy as unsaved, so a close is refused', async () => {
    setCurrentRepo('reg-close');
    setDraftSaver(conflicting('r6', 'theirs', bodyVersion('')));
    seed('r6');
    noteEdit('r6', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);

    // Nothing left to flush — and still not closeable, which is the point:
    // "unresolved recovery copies count as unsaved during close".
    await flushAllDrafts('reg-close');
    expect(unsavedIn('reg-close')).toMatch(/copy it or discard it/);
    discardRecovery('r6', 'reg-close');
    expect(unsavedIn('reg-close')).toBeNull();
  });

  it('keeps a new draft typed on the stored text apart from the recovery copy', async () => {
    const saver = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('moved on'), {
          code: 'ORK_BODY_CONFLICT',
          details: { id: 'r7', body: 'theirs', bodyVersion: bodyVersion('theirs'), expected: bodyVersion('') },
        }),
      )
      .mockImplementation((_at: string, _id: string, body: string) => Promise.resolve(stored(body)));
    setDraftSaver(saver);
    seed('r7');
    noteEdit('r7', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);
    expect(recoveryOf('r7')?.text).toBe('mine');

    // The reader carries on typing on the text that won. That draft is written
    // against the *new* base and saves normally; the displaced text is
    // untouched and still waiting for an answer.
    noteEdit('r7', () => 'theirs, and mine after it');
    await vi.advanceTimersByTimeAsync(900);
    expect(saver).toHaveBeenNthCalledWith(
      2,
      HERE,
      'r7',
      'theirs, and mine after it',
      bodyVersion('theirs'),
    );
    expect(draftStatus('r7').state).toBe('saved');
    expect(recoveryOf('r7')?.text).toBe('mine');

    // And discarding the live draft is not a decision about the older text.
    discardDraft('r7');
    expect(recoveryOf('r7')?.text).toBe('mine');
  });

  it('keeps every copy when a draft typed on the stored text is displaced again', async () => {
    // Two conflicts in a row. The first draft lost to "theirs"; the reader
    // typed on top of "theirs" and that draft lost to "theirs again". Nothing
    // was discarded, so nothing may be gone: the second loss sits beside the
    // first, each with its own row and its own Discard.
    setDraftSaver(
      vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('moved on'), {
            code: 'ORK_BODY_CONFLICT',
            details: { id: 'r11', body: 'theirs', bodyVersion: bodyVersion('theirs'), expected: bodyVersion('') },
          }),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('moved on again'), {
            code: 'ORK_BODY_CONFLICT',
            details: {
              id: 'r11',
              body: 'theirs again',
              bodyVersion: bodyVersion('theirs again'),
              expected: bodyVersion('theirs'),
            },
          }),
        ),
    );
    // A repository of its own, so the close question counts only this node.
    const TWICE = 'reg-twice';
    setCurrentRepo(TWICE);
    seed('r11');
    noteEdit('r11', () => 'first irreplaceable draft');
    await vi.advanceTimersByTimeAsync(900);
    expect(recoveryOf('r11', TWICE)?.text).toBe('first irreplaceable draft');

    noteEdit('r11', () => 'second local draft');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('r11', TWICE).state).toBe('recovered');
    expect(recoveriesOf('r11', TWICE).map((copy) => copy.text)).toEqual([
      'first irreplaceable draft',
      'second local draft',
    ]);
    const rows = strandedDrafts().filter((row) => row.nodeId === 'r11' && row.scope === TWICE);
    expect(rows.map((row) => row.text)).toEqual(['first irreplaceable draft', 'second local draft']);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    expect(unsavedIn(TWICE)).toBe('2 drafts are waiting to be copied or discarded');

    // Discard is per copy. Dropping the second says nothing about the first.
    discardRecovery('r11', TWICE, rows[1]!.recoveryId!);
    expect(recoveriesOf('r11', TWICE).map((copy) => copy.text)).toEqual([
      'first irreplaceable draft',
    ]);
    expect(draftStatus('r11', TWICE).state).toBe('recovered');
    discardRecovery('r11', TWICE, rows[0]!.recoveryId!);
    expect(recoveriesOf('r11', TWICE)).toEqual([]);
    expect(draftStatus('r11', TWICE).state).toBe('clean');
    expect(unsavedIn(TWICE)).toBeNull();
  });

  it('reconciles from a fresh snapshot when the refusal carried no details', async () => {
    // The reconnect half of the rule: a conflict this build could not read the
    // details of leaves the draft stranded with no retry, and the snapshot a
    // reconnect takes is the only thing that can resolve it.
    setCurrentRepo('reg-snap');
    setDraftSaver(bareConflict());
    seed('r8', 'the original');
    noteEdit('r8', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftStatus('r8', 'reg-snap').state).toBe('error');

    reconcileFromSnapshot('reg-snap', snapshotOf('r8', 'theirs'));
    expect(draftStatus('r8', 'reg-snap').state).toBe('recovered');
    expect(recoveryOf('r8', 'reg-snap')?.text).toBe('mine');
  });

  it('does not reconcile a draft against a snapshot that has no such node', async () => {
    setCurrentRepo('reg-gone');
    setDraftSaver(bareConflict());
    seed('r9');
    noteEdit('r9', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);
    reconcileFromSnapshot('reg-gone', snapshotOf('somebody-else', 'unrelated'));
    // No stored text to compare with is not a reconciliation: the draft keeps
    // its text and keeps saying what it said.
    expect(draftStatus('r9', 'reg-gone').state).toBe('error');
    expect(draftText('r9', 'reg-gone')).toBe('mine');
  });

  it('leaves a draft that is still being typed alone', async () => {
    setCurrentRepo('reg-typing');
    setDraftSaver(echo());
    seed('r10', 'the original');
    noteEdit('r10', () => 'half a sen');
    reconcileFromSnapshot('reg-typing', snapshotOf('r10', 'somebody else entirely'));
    expect(draftText('r10', 'reg-typing')).toBe('half a sen');
    expect(recoveryOf('r10', 'reg-typing')).toBeNull();
  });
});

describe('the edit generation a save is answered for', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setCurrentRepo(null);
  });

  it('does not mark a newer local edit saved by an older save’s acknowledgement', async () => {
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve(stored('first')))),
      )
      .mockImplementation((_at: string, _id: string, body: string) => Promise.resolve(stored(body)));
    setDraftSaver(saver);
    seed('g1');
    noteEdit('g1', () => 'first');
    await vi.advanceTimersByTimeAsync(900);
    const sentFor = draftGeneration('g1');
    expect(draftStatus('g1').state).toBe('saving');

    noteEdit('g1', () => 'first, and a second thought');
    expect(draftGeneration('g1')).toBeGreaterThan(sentFor);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // The answer acknowledged the generation it was sent for. The newer edit
    // is not what landed, and must not be reported as saved.
    expect(draftStatus('g1').state).toBe('dirty');
    expect(draftText('g1')).toBe('first, and a second thought');
    expect(draftStatus('g1').pending).toBe(true);
  });

  it('marks nothing saved when the draft was discarded while the save was out', async () => {
    let release!: () => void;
    const saver = vi
      .fn()
      .mockImplementation(() => new Promise((resolve) => (release = () => resolve(stored('gone')))));
    setDraftSaver(saver);
    seed('g2');
    noteEdit('g2', () => 'gone');
    await vi.advanceTimersByTimeAsync(900);
    discardDraft('g2');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(draftStatus('g2').state).toBe('clean');
    expect(draftText('g2')).toBeNull();
  });
});

describe('a target that cannot take the text names why', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setCurrentRepo(null);
  });

  const cases: [string, RegExp][] = [
    ['ORK_NOT_FOUND', /no longer in the graph/],
    ['ORK_FROZEN', /frozen/],
    ['ORK_REPO_UNAVAILABLE', /repository is unavailable/],
  ];

  for (const [code, reason] of cases) {
    it(`keeps the text and names ${code} in the reader's terms`, async () => {
      const node = `why-${code}`;
      const saver = rejecting(code);
      setDraftSaver(saver);
      seed(node);
      noteEdit(node, () => 'text with nowhere to go');
      await vi.advanceTimersByTimeAsync(900);
      expect(draftStatus(node).state).toBe('error');
      expect(draftStatus(node).error).toMatch(reason);
      // Not the daemon's own prose, which is written for an agent reading JSON.
      expect(draftStatus(node).error).not.toMatch(/the daemon said/);
      expect(draftText(node)).toBe('text with nowhere to go');
      // And no retry loop against a target that is not coming back.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(saver).toHaveBeenCalledTimes(1);
      expect(draftText(node)).toBe('text with nowhere to go');
      // The row offers the text, so it can be copied out of a node that is
      // gone, frozen, or in a repository that has been replaced.
      expect(strandedDrafts().find((row) => row.nodeId === node)).toMatchObject({
        kind: 'draft',
        text: 'text with nowhere to go',
      });
    });
  }
});

describe('what the switcher is told about each repository', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setCurrentRepo(null);
  });

  it('marks text on its way apart from text that cannot get there', async () => {
    setCurrentRepo('mark-b');
    setDraftSaver(rejecting('ORK_FROZEN'));
    seed('m2');
    noteEdit('m2', () => 'into the freeze');
    await vi.advanceTimersByTimeAsync(900);
    expect(draftMarks().get('mark-b')).toBe('error');

    // Text still on its way is ordinary news, and a different marker.
    setCurrentRepo('mark-a');
    setDraftSaver(echo());
    seed('m1');
    noteEdit('m1', () => 'still typing');
    expect(draftMarks().get('mark-a')).toBe('unsaved');
    // The reader is in a; b's failure is still b's, and still visible.
    expect(draftMarks().get('mark-b')).toBe('error');
    expect(draftMarks().get('mark-c')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(900);
    expect(draftMarks().get('mark-a')).toBeUndefined();
  });

  it('keeps an error marker on a repository nobody is looking at until it is discarded', async () => {
    setCurrentRepo('mark-away');
    setDraftSaver(conflicting('m3', 'theirs', bodyVersion('')));
    seed('m3');
    noteEdit('m3', () => 'mine');
    await vi.advanceTimersByTimeAsync(900);
    // Navigate away — as far as the store is concerned, that is all a switch is.
    setCurrentRepo('somewhere-else');
    expect(draftMarks().get('mark-away')).toBe('error');
    discardRecovery('m3', 'mark-away');
    expect(draftMarks().get('mark-away')).toBeUndefined();
  });
});
