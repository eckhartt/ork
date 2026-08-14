import { describe, expect, it } from 'vitest';
import type { NodeSnapshot } from '@ork/core/types';
import {
  CHIP_MAX_WIDTH,
  CHIP_ROWS_MAX,
  CONTAINER_PADDING,
  NODE_WIDTH,
  cardSize,
  chipCount,
  chipLayout,
  chipsFitOneRow,
  containerHeaderHeight,
  containerPaddingFor,
  containerTitleLines,
  type CardChrome,
} from './geometry.js';
import { TEST_CONFIG, node } from './fixture.js';
import { facetsOf } from './wayfinder.js';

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
  // The strip draws at most two rows: past four chips the card gives the last
  // place to a `+n` rather than growing, so this stops growing there too.
  const rows = Math.min(2, Math.ceil(renderedChipCount(snap, chrome) / 2));
  const strip = rows === 0 ? 0 : 4 + rows * 20;
  return padding + header + titleGap + title + strip;
}

/**
 * How many chips a strip carries, listed the way the card lists them rather
 * than the way `chipCount` counts them — the same second-opinion trick, one
 * level down. They have to agree, or the estimate reserves rows for a strip
 * that is not the one being drawn.
 *
 * There is one of these because there is one strip: the leaf card and the
 * container header draw the same chips.
 */
function renderedChipCount(snap: NodeSnapshot, chrome: CardChrome = {}): number {
  return (
    [
      Boolean(chrome.needsMe),
      snap.derived.blocked,
      snap.derived.superseded,
      Boolean(snap.fm.bindings?.pr),
      (chrome.hiddenRelations ?? 0) > 0,
    ].filter(Boolean).length + (chrome.metaChips ?? 0)
  );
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

    describe('and the needs-you chip', () => {
      // Handed in rather than read off the node, because it stopped being a
      // fact about the node: "needs you" is the hitl flag and *takeability*,
      // and takeability is a question about the repo's config. What keeps a
      // caller from forgetting it is that `compose.ts` reads it off the same
      // facets object the card draws from — proven a few tests down, where the
      // count and the rendered strip are crossed over the whole corpus.
      const needy = (over: Parameters<typeof node>[1] = {}) =>
        node('a', { title: 'title', type: 'decision', status: 'proposed', ...over });

      it('leaves a row for a card that is waiting on a person', () => {
        expect(cardSize(needy(), { needsMe: true }).height).toBe(
          cardSize(titled('title')).height + 24,
        );
      });

      it('leaves none for a flagged ticket nobody can start yet', () => {
        // Blocked, claimed or archived, the facet is false, so no row is left —
        // and the facet is what this is handed.
        const plain = cardSize(titled('title')).height;
        const flagged = { meta: { hitl: 'yes' } };
        const blocked = needy({ ...flagged, blocked: true });
        const claimed = needy({ meta: { hitl: 'yes', claimed: 'opus-3' } });
        expect(facetsOf(blocked, TEST_CONFIG).needsMe).toBe(false);
        expect(facetsOf(claimed, TEST_CONFIG).needsMe).toBe(false);
        expect(cardSize(claimed, { needsMe: false }).height).toBe(plain);
        expect(cardSize(blocked, { needsMe: false }).height).toBe(plain + 24); // the blocked chip
        expect(cardSize(needy()).height).toBe(plain);
      });

      it('shares the strip with the chips already there', () => {
        expect(cardSize(needy(), { needsMe: true, metaChips: 1 }).height).toBe(
          cardSize(titled('title')).height + 24,
        );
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
              // `chipped` builds a feature, which is never needs-you; the
              // needs-you crossing is its own corpus below, where the node has
              // to be a ticket for the chip to exist at all.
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

  describe('and the strip that will not grow past two rows', () => {
    it('stops getting taller once the budget is full', () => {
      // Four chips fill two rows. A fifth does not buy a third row; it buys a
      // `+n`, and the card is the height it already was.
      const plain = cardSize(titled('title')).height;
      expect(cardSize(titled('title'), { metaChips: 4 }).height).toBe(plain + 48);
      expect(cardSize(titled('title'), { metaChips: 9 }).height).toBe(plain + 48);
      expect(cardSize(titled('title'), { metaChips: 40 }).height).toBe(plain + 48);
    });

    it('counts the rows it will actually draw, at every count', () => {
      for (let chips = 0; chips <= 12; chips += 1) {
        const rows = chipLayout(chips).rows;
        expect(cardSize(titled('title'), { metaChips: chips }).height, `${chips} chips`).toBe(
          cardSize(titled('title')).height + rows * 24,
        );
      }
    });
  });

  describe('the chip cap the strip estimate rests on', () => {
    it('fits a full row of chips at their widest', () => {
      // The premise under `CHIPS_PER_ROW`, and the one that must be true rather
      // than merely usual: two chips each as wide as the cap allows still fit
      // on one row of the narrowest card. False here means a two-chip card
      // draws two rows where the estimate reserved one, and the row underneath
      // is drawn over.
      expect(chipsFitOneRow(2)).toBe(true);
    });

    it('does not fit one more than the estimate assumes', () => {
      // Not a safety property — three narrow chips fitting costs whitespace,
      // nothing worse — but it is what makes two the right round-up rather
      // than a number nobody revisited.
      expect(chipsFitOneRow(3)).toBe(false);
    });

    it('caps a chip well inside the card it sits in', () => {
      expect(CHIP_MAX_WIDTH).toBeLessThan(NODE_WIDTH);
    });
  });

  it('never comes in under a ticket card either', () => {
    // The same second opinion over the states only a ticket can be in. Every
    // combination is reachable: a flagged ticket can be blocked, superseded,
    // bound to a PR and chipped by its config all at once.
    const titles = ['x', 'x'.repeat(31), 'x'.repeat(95)];
    for (const title of titles) {
      for (const hitl of [false, true]) {
        for (const status of ['proposed', 'deciding'] as const) {
          for (const blocked of [false, true]) {
            for (const metaChips of [0, 2]) {
              for (const hiddenRelations of [0, 3]) {
                const snap = node('a', {
                  title,
                  type: 'decision',
                  status,
                  blocked,
                  ...(hitl ? { meta: { hitl: 'yes' } } : {}),
                });
                // Composed the way the canvas composes it, so the crossing
                // covers the pairs that are actually reachable: a flagged
                // ticket that is blocked or already deciding draws no chip.
                const chrome = {
                  hiddenRelations,
                  metaChips,
                  needsMe: facetsOf(snap, TEST_CONFIG).needsMe,
                };
                expect(
                  cardSize(snap, chrome).height,
                  `title ${title.length} hitl=${hitl} status=${status} blocked=${blocked} meta=${metaChips} hidden=${hiddenRelations}`,
                ).toBeGreaterThanOrEqual(renderedHeight(snap, chrome));
              }
            }
          }
        }
      }
    }
  });
});

/**
 * A container's header is the same class of number as `cardSize`, and a worse
 * one to get wrong: a card estimated short overlaps the row beneath it, but a
 * header estimated short is drawn over the first row of its own children,
 * because ELK is told to keep them clear by exactly this much.
 *
 * The second opinion, from GroupCard's DOM rather than from the function:
 *
 *   `pt-1.5` and `pb-1`, the identity row at `h-5`, a `gap-0.5`, the title at
 *   `leading-snug` on however many lines `line-clamp-2` lets it have, then the
 *   chip strip under it when there is one.
 */
function renderedHeaderHeight(lines: number, chipRows: number): number {
  const padding = 6 + 4;
  const identityRow = 20;
  const gap = 2;
  const title = Math.min(2, Math.max(1, lines)) * 20;
  const strip = chipRows === 0 ? 0 : gap + chipRows * 20;
  return padding + identityRow + gap + title + strip;
}

/**
 * What the strip does when it cannot draw everything it was given. The ruling
 * this encodes came out of the field: clipping the strip at the box edge left a
 * chip reading "claimed cl…", which hides the value and hides that there is
 * more behind it. Drawing fewer chips is allowed; implying there are fewer is
 * not.
 */
describe('chipLayout', () => {
  it('draws everything that fits, and says nothing about overflow', () => {
    for (const count of [1, 2, 3, 4]) {
      expect(chipLayout(count), `${count} chips`).toEqual({
        shown: count,
        overflow: 0,
        rows: Math.ceil(count / 2),
      });
    }
  });

  it('has no strip at all for a card with no chips', () => {
    expect(chipLayout(0)).toEqual({ shown: 0, overflow: 0, rows: 0 });
  });

  it('gives the last place to the overflow chip exactly when a third row would be needed', () => {
    // Four is the last count that fits. Five is the first that does not, and
    // the count it reports is of chips *not drawn* — the overflow chip takes a
    // place itself, so five chips draw three and say "+2", not "+1".
    expect(chipLayout(4).overflow).toBe(0);
    expect(chipLayout(5)).toEqual({ shown: 3, overflow: 2, rows: 2 });
  });

  it('keeps the sum honest however many chips it is handed', () => {
    for (let count = 1; count <= 50; count += 1) {
      const { shown, overflow } = chipLayout(count);
      expect(shown + overflow, `${count} chips`).toBe(count);
    }
  });

  it('never reserves more than the two rows the card draws', () => {
    for (let count = 0; count <= 50; count += 1) {
      expect(chipLayout(count).rows).toBeLessThanOrEqual(CHIP_ROWS_MAX);
    }
  });
});

describe('chipCount', () => {
  it('agrees with the chips the card actually lists', () => {
    // The estimate reserves rows for this number and the card draws that many
    // chips, so a disagreement is a strip drawn on rows nobody reserved. Every
    // state crossed with every kind of chrome, for both strips.
    const flags = [false, true];
    for (const needsMe of flags) {
      for (const blocked of flags) {
        for (const superseded of flags) {
          for (const pr of flags) {
            for (const metaChips of [0, 1, 5]) {
              for (const hiddenRelations of [0, 4]) {
                const base = node('a', {
                  title: 'title',
                  type: 'decision',
                  status: 'proposed',
                  blocked,
                });
                const snap: NodeSnapshot = {
                  ...base,
                  fm: { ...base.fm, ...(pr ? { bindings: { pr: 7 } } : {}) },
                  derived: { ...base.derived, superseded },
                };
                const chrome = { metaChips, hiddenRelations, needsMe };
                const where = `needsMe=${needsMe} blocked=${blocked} superseded=${superseded} pr=${pr} meta=${metaChips} hidden=${hiddenRelations}`;
                expect(chipCount(snap, chrome), where).toBe(renderedChipCount(snap, chrome));
              }
            }
          }
        }
      }
    }
  });

  it('counts a superseded, PR-bound node the same whatever it is drawn as', () => {
    // The container header used to leave both of these out, which meant a
    // decision that had been superseded stopped saying so the moment a session
    // was filed under it. A node does not stop being superseded by acquiring a
    // child. There is no host argument to get wrong now — one count, one strip,
    // and this is the case that would have needed two.
    const base = node('a', { title: 'title' });
    const snap: NodeSnapshot = {
      ...base,
      fm: { ...base.fm, bindings: { pr: 7 } },
      derived: { ...base.derived, superseded: true },
    };
    expect(chipCount(snap)).toBe(2);
  });

  it('keeps supersession out of reach of the overflow chip', () => {
    // Order is priority, and supersession sits in the state run at index 2 at
    // worst: the needs-you chip wants an unblocked ticket and the blocked chip
    // wants a blocked one, so they cannot both precede it. The strip always
    // draws its first three positions, so the chip is always one of them —
    // however many keys the repo configured on top.
    const needy = node('a', {
      title: 'title',
      type: 'decision',
      status: 'proposed',
      meta: { hitl: 'yes' },
    });
    const blocked = node('a', {
      title: 'title',
      type: 'decision',
      status: 'proposed',
      blocked: true,
      meta: { hitl: 'yes' },
    });
    expect(facetsOf(needy, TEST_CONFIG).needsMe && needy.derived.blocked).toBe(false);
    expect(facetsOf(blocked, TEST_CONFIG).needsMe).toBe(false);

    const snap: NodeSnapshot = {
      ...blocked,
      fm: { ...blocked.fm, bindings: { pr: 7 } },
      derived: { ...blocked.derived, superseded: true },
    };
    const chrome = { metaChips: 6, hiddenRelations: 2 };
    // blocked, superseded, pr, six configured keys, one "outside".
    expect(chipCount(snap, chrome)).toBe(10);
    expect(chipLayout(10).shown).toBeGreaterThanOrEqual(3);
  });

  it('always draws its first three positions, at every count', () => {
    // What the claim above rests on, said once rather than per case.
    for (let count = 3; count <= 50; count += 1) {
      expect(chipLayout(count).shown, `${count} chips`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('containerHeaderHeight', () => {
  const short = 'a short title';
  // The field case: a wayfinder decision, which is the node that gains children
  // and therefore the node that was losing its title.
  const long = 'Who calls gs-router, and how does its own auth work end to end?';

  it('gives a short title one line and a long one two', () => {
    expect(containerTitleLines(short)).toBe(1);
    expect(containerTitleLines(long)).toBe(2);
  });

  it('never asks for a third line, however long the title', () => {
    // `line-clamp-2` is the other half of this: the browser will not draw a
    // third line, so reserving one would only be wasted height — and reserving
    // fewer than are drawn is the failure this pair exists to prevent.
    expect(containerTitleLines('x'.repeat(4000))).toBe(2);
  });

  it('grows by exactly one line when the title needs a second', () => {
    expect(containerHeaderHeight('x'.repeat(31))).toBe(containerHeaderHeight('x'.repeat(30)) + 20);
  });

  it('grows by exactly one row when the strip needs a second', () => {
    expect(containerHeaderHeight(short, 3)).toBe(containerHeaderHeight(short, 2) + 20);
  });

  it('stops growing once the strip is at its budget', () => {
    // Past four the header does not get taller; the strip gives its last place
    // to a `+n`. A container three levels down should not pay for a repo that
    // configured nine chips.
    const full = containerHeaderHeight(short, 4);
    for (const chips of [5, 9, 40]) {
      expect(containerHeaderHeight(short, chips), `${chips} chips`).toBe(full);
    }
  });

  it('costs nothing at all when there are no chips', () => {
    // The resting case has to stay exactly where it was: most containers on a
    // map carry no chips, and every one of them would pay for the gap.
    expect(containerHeaderHeight(short, 0)).toBe(containerHeaderHeight(short));
  });

  it('never comes in under the header that actually draws', () => {
    // The corpus: titles either side of every line boundary, crossed with every
    // strip size from empty to over-budget, against a height derived from
    // GroupCard's DOM rather than from the function under test.
    for (const length of [0, 1, 12, 29, 30, 31, 59, 60, 61, 63, 95, 240, 4000]) {
      for (const chips of [0, 1, 2, 3, 4, 5, 9, 40]) {
        const title = 'x'.repeat(length);
        expect(
          containerHeaderHeight(title, chips),
          `title ${length}, ${chips} chips`,
        ).toBeGreaterThanOrEqual(
          renderedHeaderHeight(containerTitleLines(title), chipLayout(chips).rows),
        );
      }
    }
  });

  it('is covered by the padding ELK is told to leave', () => {
    // Box agreement, as one assertion: whatever the header draws, the top
    // padding reserves it and then some. Two constants that had to agree would
    // be two constants that eventually did not, so there is only the one.
    for (const length of [1, 30, 31, 63, 240]) {
      for (const chips of [0, 1, 4, 9]) {
        const title = 'x'.repeat(length);
        expect(
          containerPaddingFor(title, chips).top,
          `title ${length}, ${chips} chips`,
        ).toBeGreaterThan(containerHeaderHeight(title, chips));
      }
    }
  });

  it('leaves the shared constant as the one-line case', () => {
    // `CONTAINER_PADDING` is what the root and every leaf still get; a
    // container is told its own. They have to start from the same place.
    expect(CONTAINER_PADDING.top).toBe(containerPaddingFor(short).top);
    expect(containerPaddingFor(long).top).toBeGreaterThan(CONTAINER_PADDING.top);
  });
});
