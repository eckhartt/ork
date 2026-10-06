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

  it('opens only web and mail links; a file, app, script or relative link from a body is inert text', () => {
    const out = html('[spec](https://example.com/spec) [mail](mailto:a@b.c) [f](file:///etc/passwd) [app](vscode://open?x) [rel](../secrets) [js](javascript:alert(1))');
    expect(out).toContain('href="https://example.com/spec"');
    expect(out).toContain('href="mailto:a@b.c"');
    for (const inert of ['file:///etc/passwd', 'vscode://open?x', '../secrets', 'javascript:alert(1)']) {
      expect(out).not.toContain(`href="${inert}"`);
      expect(out).toContain(`not opened from a node body: ${inert}`);
    }
    expect(out.match(/<a /g)).toHaveLength(2);
  });

  it('typesets each heading level at its own size, each in a bordered box', () => {
    const one = html('# one');
    const two = html('## two');
    const five = html('##### five');
    expect(one).toContain('<h1');
    expect(two).toContain('<h2');
    expect(five).toContain('<h5');
    expect(one).toContain('text-[19.5px]');
    expect(two).toContain('text-[17px]');
    expect(five).toContain('uppercase');
    for (const out of [one, two, five]) expect(out).toContain('rounded-[4px] border ');
  });

  it('folds a heading and what it owns as one open section', () => {
    const out = html('# A\n\nowned\n\n# B\n\nalso');
    const sections = out.split('<details').slice(1);
    expect(sections).toHaveLength(2);
    expect(sections[0]).toContain('open=""');
    expect(sections[0]).toContain('<summary');
    expect(sections[0]).toContain('owned');
    expect(sections[0]).not.toContain('also');
  });

  it('leaves blocks before the first heading outside any section', () => {
    const out = html('intro\n\n# A');
    expect(out.indexOf('intro')).toBeLessThan(out.indexOf('<details'));
  });

  it('does not fold a heading inside a quote', () => {
    const out = html('> ## quoted');
    expect(out).toContain('<h2');
    expect(out).not.toContain('<details');
  });

  it('renders task boxes as inert marks, not controls', () => {
    const out = html('- [ ] open\n- [x] shut');
    expect(out).not.toContain('<input');
    expect(out).toContain('var(--color-status-active)');
    // Marker syntax never reaches the reader.
    expect(out).not.toContain('[ ]');
    expect(out).not.toContain('[x]');
  });

  it('renders code blocks that wrap rather than scroll sideways', () => {
    const out = html('```\nflushDraft(nodeId)\n```');
    expect(out).toContain('<pre');
    expect(out).toContain('whitespace-pre-wrap');
    expect(out).not.toContain('overflow-x-auto"');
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

  it('links a bare node id the graph cannot name as the id itself', () => {
    const out = html('see 01KZZGV80B4QF1XW2YHM3NRT5C');
    expect(out).toContain('<button');
    expect(out).toContain('01KZZGV80B4QF1XW2YHM3NRT5C</button>');
    expect(out).toContain('var(--color-type-feature)');
  });

  it('names a bare node id the graph knows, in its type colour, id in the tooltip', () => {
    const out = renderToStaticMarkup(
      createElement(MarkdownView, {
        source: 'see 01KZZGV80B4QF1XW2YHM3NRT5C first',
        resolveNode: (id) =>
          id === '01KZZGV80B4QF1XW2YHM3NRT5C' ? { title: 'the camera ruling', color: 'var(--color-type-decision)' } : null,
      }),
    );
    expect(out).toContain('the camera ruling</span>');
    expect(out).toContain('role="button"');
    expect(out).toContain('var(--color-type-decision)');
    expect(out).toContain('title="01KZZGV80B4QF1XW2YHM3NRT5C"');
    expect(out).not.toContain('>01KZZGV80B4QF1XW2YHM3NRT5C<');
  });

  it('resolves a quoted prefix and a backticked id to the same chip', () => {
    const resolveNode = (id: string) =>
      '01KZZGV80B4QF1XW2YHM3NRT5C'.startsWith(id) ? { title: 'the camera ruling', color: 'c' } : null;
    for (const source of ['see 01kzzgv80b for why', 'see `01KZZGV80B` for why']) {
      const out = renderToStaticMarkup(createElement(MarkdownView, { source, resolveNode }));
      expect(out).toContain('the camera ruling</span>');
      expect(out).not.toContain('01KZZGV80B<');
    }
  });

  it('leaves an unresolved prefix as the text or code it was', () => {
    const prose = html('date 2026091100 is not a node');
    expect(prose).not.toContain('<button');
    expect(prose).toContain('date 2026091100 is not a node');
    const code = html('path `01M21RJYQP` unknown');
    expect(code).not.toContain('<button');
    expect(code).toContain('<code');
    expect(code).toContain('01M21RJYQP</code>');
  });

  it('tells a shut section how much it hides', () => {
    const out = html('# A\n\none\n\ntwo\n\n## B\n\nthree');
    // A owns two paragraphs and one subsection; B owns one paragraph.
    const counts = [...out.matchAll(/aria-hidden="true" class="hidden[^"]*"><span[^>]*>(\d+)</g)].map((m) => m[1]);
    expect(counts).toEqual(['3', '1']);
  });

  it('says empty rather than rendering nothing', () => {
    expect(html('')).toContain('empty');
  });
});
