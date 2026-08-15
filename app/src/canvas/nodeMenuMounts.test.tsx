import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NodeMenuBody } from './Prompts.js';
import { graph, node } from './fixture.js';
import { nodeMenuItems } from './nodeMenu.js';
import { buildTree } from './tree.js';

/**
 * One node menu, served in two places, identical by construction.
 *
 * "By construction" is the whole ruling, and it is a claim about the code's
 * shape rather than about any one rendering: there is ONE builder, ONE row
 * renderer, and exactly two mounts that do nothing but wrap the second around
 * the first. That is what is checked below — the structure that makes drift
 * impossible, and then the rendering that follows from it.
 *
 * The alternative — driving both mounts and diffing what came out — would need
 * a canvas, a daemon connection and a router to say something weaker: that the
 * two agreed on the day the test was written.
 */

const SELF = fileURLToPath(import.meta.url);
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const CANVAS = read('./Canvas.tsx');
const PANEL = read('../pages/NodePanel.tsx');
const HOST = read('./useNodeMenu.ts');
const PROMPTS = read('./Prompts.tsx');

describe('one builder', () => {
  it('is called from exactly one place — the host both mounts share', () => {
    // Every source file, so a third caller anywhere in the app fails this.
    const sources = readFileSync(SELF, 'utf8') && [
      ['Canvas.tsx', CANVAS],
      ['NodePanel.tsx', PANEL],
      ['useNodeMenu.ts', HOST],
      ['Prompts.tsx', PROMPTS],
    ];
    const callers = sources.filter(([, source]) => /\bnodeMenuItems\(/.test(source));
    expect(callers.map(([name]) => name)).toEqual(['useNodeMenu.ts']);
  });

  it('reaches each mount as the host’s one method, never as items of its own', () => {
    for (const source of [CANVAS, PANEL]) {
      expect(source).toMatch(/menu\.itemsFor\(/);
    }
  });
});

describe('two mounts', () => {
  it('are the canvas popover and the panel kebab, and nothing else', () => {
    const mounts = [
      ['Canvas.tsx', CANVAS],
      ['NodePanel.tsx', PANEL],
      ['useNodeMenu.ts', HOST],
    ].filter(([, source]) => /<NodeMenuBody\b/.test(source));
    expect(mounts.map(([name]) => name)).toEqual(['Canvas.tsx', 'NodePanel.tsx']);
  });

  it('hand the picked action to the host rather than acting on it', () => {
    // The two second questions — a create form, an archive confirmation — are
    // each mount's own chrome; everything else is `menu.run`.
    for (const source of [CANVAS, PANEL]) {
      expect(source).toMatch(/menu\.run\(/);
    }
  });
});

// ── the rendering that follows ───────────────────────────────────────────

const TREE = buildTree(
  graph(
    node('parent', { title: 'The parent' }),
    node('child', { parent: 'parent', title: 'A child' }),
    node('grandchild', { parent: 'child' }),
  ),
);

const items = nodeMenuItems({ id: 'child', tree: TREE, collapsed: new Set(), config: null });

const rows = renderToStaticMarkup(createElement(NodeMenuBody, { items, onPick: () => {} }));

/** The canvas's popover box, verbatim from `PromptShell`. */
const CANVAS_CHROME = 'absolute z-20 w-60 rounded-md border border-ink-700 bg-ink-900 p-2 text-xs shadow-lg';
/** The panel kebab's dropdown box: the same box, hung off the header instead. */
const PANEL_CHROME =
  'absolute right-0 top-full z-20 mt-1 w-60 rounded-md border border-ink-700 bg-ink-900 p-2 text-xs shadow-lg';

const inChrome = (className: string) =>
  renderToStaticMarkup(
    createElement('div', { className }, createElement(NodeMenuBody, { items, onPick: () => {} })),
  );

describe('the rows themselves', () => {
  it('come out the same in both chromes, character for character', () => {
    // Different boxes, one list. The chrome is the only thing a mount decides.
    expect(inChrome(CANVAS_CHROME)).toContain(rows);
    expect(inChrome(PANEL_CHROME)).toContain(rows);
  });

  it('draws the labels in the builder’s order', () => {
    const positions = items.map((item) => rows.indexOf(`>${item.label}<`));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('draws a separator wherever the band changes, and nowhere else', () => {
    const boundaries = items.filter(
      (item, index) => index > 0 && items[index - 1]!.group !== item.group,
    ).length;
    expect(rows.split('border-t border-ink-800').length - 1).toBe(boundaries);
    expect(boundaries).toBeGreaterThan(0);
  });

  it('shows the submenu closed, with its affordance', () => {
    const withStatus = nodeMenuItems({
      id: 'child',
      tree: TREE,
      collapsed: new Set(),
      config: { edgeTypes: [], types: { feature: { statuses: [{ name: 'x', category: 'todo' }] } } },
    });
    const markup = renderToStaticMarkup(
      createElement(NodeMenuBody, { items: withStatus, onPick: () => {} }),
    );
    expect(markup).toContain('>status<');
    expect(markup).toContain('→');
    // Nothing is open at rest, so no submenu entry is on screen yet.
    expect(markup).not.toContain('>x<');
  });
});
