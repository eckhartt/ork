import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownView } from './MarkdownView.js';

/**
 * The read surface as actual markup, no DOM required. These pin the spec's
 * element treatments and the one security property that must never regress:
 * raw HTML in a body renders as text.
 */
const html = (source: string): string =>
  renderToStaticMarkup(createElement(MarkdownView, { source }));

describe('MarkdownView', () => {
  it('escapes raw HTML instead of rendering it', () => {
    const out = html('hello <img src=x onerror="alert(1)"> and <script>alert(2)</script>');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<script');
    expect(out).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('typesets every heading level identically', () => {
    const two = html('## two');
    const five = html('##### five');
    expect(two).toContain('uppercase');
    expect(two.replace('two', 'x')).toBe(five.replace('five', 'x'));
  });

  it('renders task boxes as inert marks, not controls', () => {
    const out = html('- [ ] open\n- [x] shut');
    expect(out).not.toContain('<input');
    expect(out).toContain('var(--color-status-active)');
    // Marker syntax never reaches the reader.
    expect(out).not.toContain('[ ]');
    expect(out).not.toContain('[x]');
  });

  it('renders code blocks that scroll rather than wrap', () => {
    const out = html('```\nflushDraft(nodeId)\n```');
    expect(out).toContain('<pre');
    expect(out).toContain('overflow-x-auto');
    expect(out).toContain('flushDraft(nodeId)');
  });

  it('renders tables with a border on every row but the last', () => {
    const out = html('| k | v |\n| - | - |\n| a | 1 |\n| b | 2 |');
    expect(out).toContain('<table');
    const rows = out.split('<tr').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows.slice(0, -1).every((row) => row.includes('border-b'))).toBe(true);
    expect(rows[rows.length - 1]!.includes('border-b')).toBe(false);
  });

  it('links bare node ids in the link colour', () => {
    const out = html('see 01KZZGV80B4QF1XW2YHM3NRT5C');
    expect(out).toContain('<button');
    expect(out).toContain('var(--color-type-feature)');
  });

  it('says empty rather than rendering nothing', () => {
    expect(html('')).toContain('empty');
  });
});
