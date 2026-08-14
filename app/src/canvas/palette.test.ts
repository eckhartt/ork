import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { STATUS_CATEGORIES } from '@ork/core/types';
import {
  ARCHIVED_COLOR,
  CATEGORY_COLOR,
  CATEGORY_ORDER,
  UNKNOWN_CATEGORY_COLOR,
  categoryColor,
} from './palette.js';

/**
 * The status palette, against the stylesheet that has to hold up its end.
 *
 * A `var(--color-status-dropped)` naming a token nobody declared is not a
 * failure anything catches: CSS drops the declaration, the swatch draws
 * transparent, and the card looks like a card with no status at all. That is
 * exactly the shape of the bug this change could have shipped — `dropped` is a
 * brand new category, and the four tokens that existed before it were named
 * after status *names*, two of which no longer exist.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url));
const STYLES = readFileSync(join(SRC, 'styles.css'), 'utf8');

/** Every custom property the stylesheet declares, in any block it declares them in. */
const declared = new Set(
  [...STYLES.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((match) => match[1]!),
);

/** The token a `var(--x)` reference names. */
const tokenOf = (value: string): string => {
  const match = /^var\((--[a-z0-9-]+)\)$/.exec(value);
  if (!match) throw new Error(`not a plain token reference: ${value}`);
  return match[1]!;
};

describe('the status palette', () => {
  it('has a colour for every category core declares, and no others', () => {
    expect(Object.keys(CATEGORY_COLOR).sort()).toEqual([...STATUS_CATEGORIES].sort());
  });

  it('draws every category from a token the stylesheet declares', () => {
    const missing = Object.entries(CATEGORY_COLOR)
      .map(([category, value]) => [category, tokenOf(value)] as const)
      .filter(([, token]) => !declared.has(token));
    expect(missing).toEqual([]);
  });

  it('declares the dropped token specifically', () => {
    // The state that had nowhere to be while abandonment hid inside archiving.
    expect(declared.has('--color-status-dropped')).toBe(true);
    expect(CATEGORY_COLOR.dropped).toBe('var(--color-status-dropped)');
  });

  it('keeps archived a colour of its own, beside the categories', () => {
    // Two axes: a node can be dropped *and* archived, and a badge counts both.
    expect(declared.has(tokenOf(ARCHIVED_COLOR))).toBe(true);
    expect(Object.values(CATEGORY_COLOR)).not.toContain(ARCHIVED_COLOR);
  });

  it('draws a status no type declares rather than drawing nothing', () => {
    expect(categoryColor(undefined)).toBe(UNKNOWN_CATEGORY_COLOR);
    expect(declared.has(tokenOf(UNKNOWN_CATEGORY_COLOR))).toBe(true);
  });

  it('resolves each category to its own colour', () => {
    for (const category of STATUS_CATEGORIES) {
      expect(categoryColor(category)).toBe(CATEGORY_COLOR[category]);
    }
  });

  it('counts every category exactly once in the badge order', () => {
    expect([...CATEGORY_ORDER].sort()).toEqual([...STATUS_CATEGORIES].sort());
  });

  it('names no status by name any more', () => {
    // The rename that makes a repo's own vocabulary free: a token called
    // `--color-status-idea` is a promise that some type still says `idea`.
    const byName = [...declared].filter((token) =>
      ['--color-status-idea', '--color-status-todo-item'].includes(token),
    );
    expect(byName).toEqual([]);
  });

  it('declares every token the app actually asks for', () => {
    // The general form of the bug the dropped token could have been. A
    // `var(--color-ink-500)` nobody declared is not an error anywhere: the
    // declaration is dropped and the element takes whatever it inherits, which
    // is how a checked checkbox came to have a border of no particular colour.
    // Tests are excluded — they quote token names to talk about them.
    const source = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      .map((path) => readFileSync(join(SRC, path), 'utf8'))
      .join('\n');
    const referenced = new Set(
      [...source.matchAll(/var\((--color-[a-z0-9-]+)\)/g)].map((match) => match[1]!),
    );
    expect([...referenced].filter((token) => !declared.has(token))).toEqual([]);
  });

  it('has a colour for each of the four actionable types', () => {
    // `bug` and `spike` arrived with the rework; without tokens they would draw
    // in the colour of a type the canvas has never heard of.
    for (const type of ['feature', 'bug', 'spike', 'decision']) {
      expect(declared.has(`--color-type-${type}`), type).toBe(true);
    }
  });
});
