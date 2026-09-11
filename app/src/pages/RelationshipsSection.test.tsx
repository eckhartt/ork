import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { graph, node } from '../canvas/fixture.js';
import { RelationshipsSection } from './RelationshipsSection.js';
import { relationships } from './relationships.js';

/**
 * The section as markup, no DOM required — the derivation is pinned next door,
 * so what is checked here is only what the paint can get wrong: a row that
 * shows an id where a title belongs, an unresolvable id offered as a link, and
 * a second navigation path growing beside the panel's own.
 */

const html = (id: string, snapshot: ReturnType<typeof graph>): string =>
  renderToStaticMarkup(
    createElement(RelationshipsSection, { groups: relationships(id, snapshot), onOpen: () => {} }),
  );

const SNAPSHOT = graph(
  node('01ARZ3NDEKTSV4RRFFQ69G5FAV', {
    title: 'The subject',
    edges: [
      { to: '01BX5ZZKBKACTAV9WEVGEMMVRZ', type: 'blocks' },
      { to: '01KZZH05M92DGYQDKQT0M7S26H', type: 'supersedes' },
    ],
  }),
  node('01BX5ZZKBKACTAV9WEVGEMMVRZ', { title: 'Put away', type: 'bug', archived: true }),
  node('01CX5ZZKBKACTAV9WEVGEMMVRZ', {
    title: 'The blocker',
    type: 'spike',
    edges: [{ to: '01ARZ3NDEKTSV4RRFFQ69G5FAV', type: 'blocks' }],
  }),
);

describe('rows', () => {
  const out = html('01ARZ3NDEKTSV4RRFFQ69G5FAV', SNAPSHOT);

  it('name the other node by title alone — no id column', () => {
    expect(out).toContain('Put away');
    expect(out).not.toContain('01bx5zzk');
    // Never the whole ULID as a label.
    expect(out).not.toContain('>01BX5ZZKBKACTAV9WEVGEMMVRZ<');
  });

  it('tag each row with the target’s type, and the title in neutral ink', () => {
    expect(out).toMatch(/var\(--color-type-bug\)">bug<\/span>/);
    expect(out).toMatch(/var\(--color-type-spike\)">spike<\/span>/);
    // The unknown target: a `?` tag in the no-answer colour, title muted too.
    expect(out).toMatch(/var\(--color-ink-600\)">\?<\/span>/);
    expect(out).toContain('text-ink-200">Put away');
  });

  it('carry the target’s type colour, not the panel’s one link colour', () => {
    expect(out).toContain('var(--color-type-bug)');
    expect(out).toContain('var(--color-type-spike)');
  });

  it('head each group with its direction and its count', () => {
    // Outgoing and incoming stand as separate headings — the whole point.
    expect(out).toContain('>blocks <span class="text-ink-700">1</span>');
    expect(out).toContain('>blocked by <span class="text-ink-700">1</span>');
    expect(out).toContain('>supersedes <span class="text-ink-700">1</span>');
  });

  it('mute an archived target without hiding it', () => {
    expect(out).toContain('opacity-55');
    expect(out).toContain('Put away');
  });

  it('render an id the graph does not know as no link at all', () => {
    // The stale target of the supersedes edge: present as a fact, absent as a
    // route. Its short id is the label; nothing around it is a button.
    expect(out).toContain('01kzzh05');
    expect(out).toContain('not on the graph');
    const buttons = out.match(/<button/g) ?? [];
    // Two resolvable targets, two buttons — the third row is inert.
    expect(buttons).toHaveLength(2);
  });
});

describe('the section', () => {
  it('says one quiet line when a node has no relations', () => {
    const out = html('a', graph(node('a'), node('b')));
    expect(out).toContain('No relations.');
    expect(out).not.toContain('<button');
    expect(out).toContain('text-ink-600');
  });

  it('is the panel’s existing link path, not a second one', () => {
    // The click handler is the `onOpen` prop the panel passes straight down —
    // the select-and-frame path CanvasPage already wires to the camera. A
    // camera event or an rpc call raised from this file would be that second
    // path, and this is where it would show up.
    const source = readFileSync(
      fileURLToPath(new URL('./RelationshipsSection.tsx', import.meta.url)),
      'utf8',
    );
    expect(source).toMatch(/onClick=\{\(\) => onOpen\(entry\.id\)\}/);
    expect(source).not.toMatch(/camera|useOrk|rpc\(/);
  });
});
