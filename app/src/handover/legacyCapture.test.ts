/**
 * The old window's draft flush for the stopped-service handover (ticket
 * `01M44WRXYP`; specification `01M44SZ5ZZ` §8): every buffer a legacy window
 * holds only in page memory — pending, failed and held text and its
 * in-memory recovery copies — goes through the durable client interface
 * before the window closes, and a quit treats it as saved only once that
 * write answered and only while nothing has been typed since.
 *
 * The real draft store; the bridge is a recording stand-in here (the real
 * CLI bridge process is exercised by the packaged rehearsal). No daemon: the
 * legacy saver refuses as an unreachable one would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion } from '@ork/core/types';
import {
  forgetDrafts,
  legacyBuffers,
  markCaptured,
  noteEdit,
  observeBody,
  reconcileDraft,
  setDraftSaver,
  unsavedIn,
} from '../editor/drafts.js';
import { setCurrentRepo } from '../launch/repoScope.js';
import { captureLegacyDrafts, type CaptureDeps } from './legacyCapture.js';

const SCOPE = 'registration-plans';
const CHECKOUT = '/laptop/plans';
let node = 0;
const nextNode = () => `01M48NODE${String((node += 1)).padStart(17, '0')}`;

type Captured = Parameters<CaptureDeps['bridge']['captureDraft']>[0];

function bridge(prepared: boolean | Error, fail: (input: Captured) => Error | null = () => null) {
  const writes: Captured[] = [];
  return {
    writes,
    api: {
      handover: vi.fn(async () => {
        if (prepared instanceof Error) throw prepared;
        return { captureDrafts: prepared };
      }),
      captureDraft: vi.fn(async (input: Captured) => {
        const err = fail(input);
        if (err !== null) throw err;
        writes.push(input);
        return { captured: true as const, revision: writes.length, checkout: input.checkout };
      }),
    },
  };
}

const deps = (b: ReturnType<typeof bridge>, checkoutOf: (r: string) => string | null = (r) => (r === SCOPE ? CHECKOUT : null)): CaptureDeps => ({
  bridge: b.api,
  buffers: legacyBuffers,
  checkoutOf,
  markCaptured,
  captureId: () => 'capture-fixture',
});

beforeEach(() => {
  setCurrentRepo(SCOPE);
  // The daemon is gone (or about to be): every legacy save fails and the text stays.
  setDraftSaver(() => Promise.reject(Object.assign(new Error('the ork service is not reachable'), { code: 'ORK_UNAVAILABLE' })));
});
afterEach(() => {
  forgetDrafts(SCOPE);
  setDraftSaver(null);
  setCurrentRepo(null);
});

describe("flushing a legacy window's in-memory drafts for the handover", () => {
  it('writes every buffer — exact text, base and recovery copies — and only then lets the quit through', async () => {
    const typed = nextNode();
    const conflicted = nextNode();
    observeBody(typed, 'The base.', bodyVersion('The base.'));
    noteEdit(typed, () => 'Typed in memory, trailing spaces kept.  ');
    observeBody(conflicted, 'Old.', bodyVersion('Old.'));
    noteEdit(conflicted, () => 'My version.');
    reconcileDraft(conflicted, { body: 'Their version.', bodyVersion: bodyVersion('Their version.') });
    expect(unsavedIn(SCOPE)).not.toBeNull();

    const b = bridge(true);
    const report = await captureLegacyDrafts(deps(b));
    expect(report).toEqual({ prepared: true, captured: 2, failed: [] });
    const byNode = new Map(b.writes.map((w) => [w.nodeId, w]));
    expect(byNode.get(typed)).toMatchObject({
      checkout: CHECKOUT,
      registration: SCOPE,
      text: 'Typed in memory, trailing spaces kept.  ',
      base: { body: 'The base.', bodyVersion: bodyVersion('The base.') },
      recoveries: [],
      captureId: 'capture-fixture',
    });
    const copy = byNode.get(conflicted)!;
    expect(copy.recoveries.map((r) => r.text)).toContain('My version.');
    // Captured and unchanged: the quit is no longer refused for it.
    expect(unsavedIn(SCOPE)).toBeNull();

    // A keystroke after the capture is unsaved again.
    noteEdit(typed, () => 'One more word.');
    expect(unsavedIn(SCOPE)).not.toBeNull();
  });

  it('does nothing on a device that was not prepared, or whose bridge cannot say — the quit keeps its old rules', async () => {
    const typed = nextNode();
    observeBody(typed, 'The base.', bodyVersion('The base.'));
    noteEdit(typed, () => 'Typed.');
    for (const prepared of [false, new Error('no bridge')]) {
      const b = bridge(prepared);
      expect(await captureLegacyDrafts(deps(b))).toEqual({ prepared: false, captured: 0, failed: [] });
      expect(b.api.captureDraft).not.toHaveBeenCalled();
      expect(unsavedIn(SCOPE)).not.toBeNull();
    }
  });

  it('a write that did not answer, or a checkout the window cannot name, stays unsaved and keeps the window open', async () => {
    const typed = nextNode();
    observeBody(typed, 'The base.', bodyVersion('The base.'));
    noteEdit(typed, () => 'Typed.');
    const failing = bridge(true, () => Object.assign(new Error('the device state is locked'), { code: 'ORK_DEVICE_STATE_LOCKED' }));
    const report = await captureLegacyDrafts(deps(failing));
    expect(report.captured).toBe(0);
    expect(report.failed).toEqual([{ scope: SCOPE, nodeId: typed, reason: 'the device state is locked' }]);
    expect(unsavedIn(SCOPE)).not.toBeNull();

    const unnamed = await captureLegacyDrafts(deps(bridge(true), () => null));
    expect(unnamed.failed[0]!.reason).toMatch(/cannot name the checkout/);
    expect(unsavedIn(SCOPE)).not.toBeNull();
  });

  it('with nothing held in memory it asks nothing: an ordinary quit spawns no bridge process', async () => {
    const b = bridge(true);
    expect(await captureLegacyDrafts(deps(b))).toEqual({ prepared: false, captured: 0, failed: [] });
    expect(b.api.handover).not.toHaveBeenCalled();
  });

  it('migrated graphs are not legacy buffers: their drafts are already durable records', () => {
    const typed = nextNode();
    setCurrentRepo('remote:svc/01M48ZZZZZZZZZZZZZZZZZZZZ1');
    observeBody(typed, 'Body.', bodyVersion('Body.'));
    expect(legacyBuffers().some((b) => b.nodeId === typed)).toBe(false);
    forgetDrafts('remote:svc/01M48ZZZZZZZZZZZZZZZZZZZZ1');
  });
});
