import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DraftsBannerView, type DraftRowActions } from './UnsavedDrafts.js';
import type { StrandedDraft } from './drafts.js';

/**
 * What the banner offers for text that is not on disk.
 *
 * The app's renders are static — no effects, nothing clicks — so these are
 * claims about the first paint: which actions each kind of row carries, and
 * whether the text itself is on screen. The behaviour behind the actions is
 * `drafts.ts`, pinned in `reconcile.test.ts`.
 *
 * The rule this file exists for is decision 5's: "Copy leaves recovery text
 * available; Discard explicitly removes it" — so both are on every row, and a
 * recovery copy shows its text, because the editor is showing the edit that
 * displaced it and nothing else would.
 */

const row = (over: Partial<StrandedDraft> = {}): StrandedDraft => ({
  scope: 'reg-a',
  nodeId: '01aaaaaaaa',
  kind: 'draft',
  key: 'reg-a\n01aaaaaaaa\ndraft',
  recoveryId: null,
  state: 'error',
  error: 'the daemon refused it',
  text: 'the text I typed',
  ...over,
});

const recovery = (over: Partial<StrandedDraft> = {}): StrandedDraft =>
  row({
    kind: 'recovery',
    key: 'reg-a\n01aaaaaaaa\nrecovery\n1',
    recoveryId: 1,
    state: 'recovered',
    error: 'this node was edited elsewhere while you were typing',
    ...over,
  });

const noActions = (): DraftRowActions => ({
  onOpen: vi.fn(),
  onRetry: vi.fn(),
  onCopy: vi.fn(),
  onDiscard: vi.fn(),
});

const draw = (
  rows: StrandedDraft[],
  titleOf: (draft: StrandedDraft) => string | null = () => 'A node with a title',
  copiedKey: string | null = null,
) =>
  renderToStaticMarkup(
    createElement(DraftsBannerView, { rows, titleOf, copiedKey, actions: noActions() }),
  );

describe('the unsaved-text banner', () => {
  it('draws nothing when nothing is stranded', () => {
    expect(draw([])).toBe('');
  });

  it('offers Copy and Discard on every row, whatever the node is doing', () => {
    const html = draw([row()]);
    expect(html).toContain('copy text');
    expect(html).toContain('discard');
    // A draft is still saveable, so Retry is there too — and the way back to
    // the node it belongs to.
    expect(html).toContain('retry');
    expect(html).toContain('open');
  });

  it('shows a recovery copy’s text, because nothing else does', () => {
    const html = draw([recovery()]);
    expect(html).toContain('recovered text');
    expect(html).toContain('The node shows the other edit now');
    expect(html).toContain('the text I typed');
    expect(html).toContain('copy text');
    expect(html).toContain('discard');
    // Nothing is being retried: the base it was written against is gone.
    expect(html).not.toContain('retry');
  });

  it('shows the text of a draft whose node has left the graph', () => {
    const html = draw([row()], () => null);
    expect(html).toContain('nowhere to open');
    expect(html).toContain('the text I typed');
    expect(html).toContain('01aaaaaaaa');
    expect(html).not.toContain('>open<');
  });

  it('draws a node’s recovery copy and its live draft as two rows', () => {
    // One node can hold both: the text that lost, and the text typed on top of
    // the edit that won. They are separate rows because they are separate
    // decisions.
    const html = draw([recovery(), row()]);
    expect(html).toContain('recovered text');
    expect(html).toContain('unsaved edits');
    expect(html.match(/discard/g)?.length).toBe(2);
  });

  it('says which row is on the clipboard', () => {
    const html = draw([recovery()], () => 'A node', 'reg-a\n01aaaaaaaa\nrecovery\n1');
    expect(html).toContain('copied');
  });
});
