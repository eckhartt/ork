import { describe, expect, it } from 'vitest';
import type { NodeSnapshot } from '@ork/core/types';
import { NODE_WIDTH, cardSize, type CardChrome } from './geometry.js';
import { node } from './fixture.js';

/**
 * The card estimate, which is the one number the canvas cannot get wrong
 * quietly. Nothing measures a card: ELK spaces siblings by this, and containers
 * are sized to hold it, so an estimate that comes in under the rendered card
 * costs an overlapping row and a card hanging out through the bottom of its
 * group — both of which show up on screen and in no test that only checks the
 * estimate against itself.
 */

const titled = (title: string, over: Parameters<typeof node>[1] = {}): NodeSnapshot =>
  node('a', { title, ...over });

/** A card wearing whichever of its own state chips the test is about. */
function chipped(
  title: string,
  state: { blocked?: boolean; superseded?: boolean; pr?: boolean } = {},
): NodeSnapshot {
  const base = titled(title);
  return {
    ...base,
    fm: { ...base.fm, ...(state.pr ? { bindings: { pr: 7 } } : {}) },
    derived: {
      ...base.derived,
      blocked: state.blocked ?? false,
      superseded: state.superseded ?? false,
    },
  };
}

/**
 * A second opinion on how tall the card actually draws, written from NodeCard's
 * DOM rather than from `cardSize`, so it fails when the two drift apart. It is
 * deliberately not the same arithmetic: the point is to have something to
 * disagree with.
 *
 *   py-2 twice, a header line, a `mt-1` gap, the title at `leading-snug`, then
 *   the badge strip when there is one.
 */
function renderedHeight(snap: NodeSnapshot, chrome: CardChrome = {}): number {
  const padding = 8 + 8;
  const header = 14;
  const titleGap = 4;
  const titleLines = Math.ceil(snap.fm.title.length / 30);
  const title = Math.max(1, titleLines) * 20;
  const chips =
    [
      snap.derived.blocked,
      snap.derived.superseded,
      Boolean(snap.fm.bindings?.pr),
      (chrome.hiddenRelations ?? 0) > 0,
    ].filter(Boolean).length + (chrome.metaChips ?? 0);
  const strip = chips === 0 ? 0 : 4 + Math.ceil(chips / 2) * 20;
  return padding + header + titleGap + title + strip;
}

describe('cardSize', () => {
  it('is the fixed card width, always', () => {
    expect(cardSize(titled('short')).width).toBe(NODE_WIDTH);
    expect(cardSize(titled('x'.repeat(400))).width).toBe(NODE_WIDTH);
  });

  it('gives a one-line title one line', () => {
    expect(cardSize(titled('a short title')).height).toBe(66);
  });

  describe('the title is not capped', () => {
    it('keeps growing past the three lines it used to stop at', () => {
      // The regression: NodeCard renders the whole title, and an estimate that
      // stopped at three lines put a six-line title in a three-line box. The
      // shortfall outgrew the 48px ELK leaves between siblings, so the row
      // underneath was drawn on top of it.
      const six = cardSize(titled('x'.repeat(180))).height;
      const three = cardSize(titled('x'.repeat(90))).height;
      expect(six).toBe(three + 3 * 20);
    });

    it('grows without ever flattening off, however long the title', () => {
      let previous = 0;
      for (const length of [1, 30, 31, 60, 90, 120, 150, 200, 400]) {
        const height = cardSize(titled('x'.repeat(length))).height;
        expect(height).toBeGreaterThanOrEqual(previous);
        previous = height;
      }
      // A 400-character title is not a 3-line card by any reading.
      expect(cardSize(titled('x'.repeat(400))).height).toBeGreaterThan(300);
    });

    it('rounds a partial line up rather than down', () => {
      expect(cardSize(titled('x'.repeat(31))).height).toBe(
        cardSize(titled('x'.repeat(60))).height,
      );
      expect(cardSize(titled('x'.repeat(31))).height).toBeGreaterThan(
        cardSize(titled('x'.repeat(30))).height,
      );
    });
  });

  describe('the badge strip', () => {
    it('leaves room for a relation chip the filter put there', () => {
      // The card draws "⇢ n outside" in the same strip as blocked and
      // superseded, so a card carrying only that one still has the strip.
      const plain = cardSize(titled('title')).height;
      expect(cardSize(titled('title'), { hiddenRelations: 2 }).height).toBe(plain + 24);
    });

    it('still leaves room for the node’s own state chips', () => {
      const plain = cardSize(titled('title')).height;
      expect(cardSize(titled('title', { blocked: true })).height).toBe(plain + 24);
    });

    it('keeps two chips on one row', () => {
      const two = chipped('title', { blocked: true, superseded: true });
      expect(cardSize(two).height).toBe(cardSize(titled('title')).height + 24);
    });

    it('wraps a strip too crowded for one row', () => {
      const four = chipped('title', { blocked: true, superseded: true, pr: true });
      expect(cardSize(four, { hiddenRelations: 1 }).height).toBe(
        cardSize(titled('title')).height + 48,
      );
    });

    it('counts nothing for a card the filter left alone', () => {
      // The requirement that keeps every unfiltered caller on today's numbers.
      const plain = cardSize(titled('title')).height;
      expect(cardSize(titled('title'), {}).height).toBe(plain);
      expect(cardSize(titled('title'), { hiddenRelations: 0 }).height).toBe(plain);
      expect(cardSize(titled('title'), { hiddenRelations: undefined }).height).toBe(plain);
    });

    describe('and the meta chips the repo configured', () => {
      it('leaves a row for two of them', () => {
        const plain = cardSize(titled('title')).height;
        expect(cardSize(titled('title'), { metaChips: 1 }).height).toBe(plain + 24);
        expect(cardSize(titled('title'), { metaChips: 2 }).height).toBe(plain + 24);
        expect(cardSize(titled('title'), { metaChips: 3 }).height).toBe(plain + 48);
      });

      it('adds them to the chips the card already had rather than beside them', () => {
        // They share one wrapping strip, so a card with a blocked chip and one
        // meta chip is a single row — not one row each.
        const plain = cardSize(titled('title')).height;
        const blocked = chipped('title', { blocked: true });
        expect(cardSize(blocked, { metaChips: 1 }).height).toBe(plain + 24);
        expect(cardSize(blocked, { metaChips: 2 }).height).toBe(plain + 48);
      });

      it('counts nothing for a repo that configured none', () => {
        // Absent `chips:` has to render byte-identically to before the field
        // existed, and the estimate is half of what that means.
        const plain = cardSize(titled('title')).height;
        expect(cardSize(titled('title'), { metaChips: 0 }).height).toBe(plain);
        expect(cardSize(titled('title'), { metaChips: undefined }).height).toBe(plain);
      });
    });
  });

  it('never comes in under the card that actually draws', () => {
    // The whole corpus: every title length crossed with every chip combination,
    // checked against a height derived from the DOM rather than from cardSize.
    const titles = ['x', 'x'.repeat(29), 'x'.repeat(31), 'x'.repeat(95), 'x'.repeat(240)];
    const flags = [false, true];
    for (const title of titles) {
      for (const blocked of flags) {
        for (const superseded of flags) {
          for (const pr of flags) {
            for (const hiddenRelations of [0, 3]) {
              // Meta chips are in the crossing because they are the one kind of
              // chip a *repo* adds: the corpus has to cover a card carrying
              // several of them on top of everything else it already drew.
              for (const metaChips of [0, 1, 3]) {
                const snap = chipped(title, { blocked, superseded, pr });
                const chrome = { hiddenRelations, metaChips };
                expect(
                  cardSize(snap, chrome).height,
                  `title ${title.length} blocked=${blocked} superseded=${superseded} pr=${pr} hidden=${hiddenRelations} meta=${metaChips}`,
                ).toBeGreaterThanOrEqual(renderedHeight(snap, chrome));
              }
            }
          }
        }
      }
    }
  });
});
