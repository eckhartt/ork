import { describe, expect, it } from 'vitest';
import { isTaskList, parseMarkdown, type Block, type Inline } from './markdown.js';

/** Flatten an inline run to its visible text. */
const textOf = (nodes: Inline[]): string =>
  nodes
    .map((node) => {
      switch (node.kind) {
        case 'text':
        case 'node-ref':
          return node.text;
        case 'code':
          return node.text;
        case 'break':
          return '\n';
        default:
          return textOf(node.children);
      }
    })
    .join('');

const block = (source: string, index = 0): Block => {
  const model = parseMarkdown(source);
  return model[index]!;
};

describe('headings', () => {
  it('collapses every level to the one pane treatment', () => {
    for (const source of ['# one', '### three', '###### six', 'setext\n===']) {
      const b = block(source);
      expect(b.kind).toBe('heading');
    }
  });

  it('drops the marks from the content', () => {
    const b = block('## What to build');
    if (b.kind !== 'heading') throw new Error(b.kind);
    expect(textOf(b.children)).toBe('What to build');
  });
});

describe('paragraphs and inlines', () => {
  it('keeps emphasis, strong and inline code as structure, marks stripped', () => {
    const b = block('a *fine* **bold** `code` end');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    expect(b.children.map((c) => c.kind)).toEqual([
      'text',
      'emphasis',
      'text',
      'strong',
      'text',
      'code',
      'text',
    ]);
    expect(textOf(b.children)).toBe('a fine bold code end');
  });

  it('resolves links to href plus label', () => {
    const b = block('see [the spec](https://example.com/spec) for detail');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    const link = b.children.find((c) => c.kind === 'link');
    if (link?.kind !== 'link') throw new Error('no link');
    expect(link.href).toBe('https://example.com/spec');
    expect(textOf(link.children)).toBe('the spec');
  });

  it('autolinks bare urls', () => {
    const b = block('at https://ork.dev today');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    const link = b.children.find((c) => c.kind === 'link');
    if (link?.kind !== 'link') throw new Error('no link');
    expect(link.href).toBe('https://ork.dev');
  });

  it('decodes entities and escapes', () => {
    const b = block('a &amp; b \\*c\\*');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    expect(textOf(b.children)).toBe('a & b *c*');
  });
});

describe('raw HTML stays inert', () => {
  it('emits inline tags as text, never as structure', () => {
    const b = block('two <b onmouseover="x()">raw</b> words');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    expect(b.children.every((c) => c.kind === 'text')).toBe(true);
    expect(textOf(b.children)).toBe('two <b onmouseover="x()">raw</b> words');
  });

  it('emits html blocks as literal text paragraphs', () => {
    const b = block('<script>alert(1)</script>');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    expect(b.children).toEqual([{ kind: 'text', text: '<script>alert(1)</script>' }]);
  });
});

describe('lists', () => {
  it('separates bullet from ordered', () => {
    expect(block('- a\n- b')).toMatchObject({ kind: 'list', ordered: false });
    expect(block('1. a\n2. b')).toMatchObject({ kind: 'list', ordered: true });
  });

  it('parses task items with their checked state, markers suppressed', () => {
    const b = block('- [ ] open box\n- [x] closed box');
    if (b.kind !== 'list') throw new Error(b.kind);
    expect(b.items.map((i) => i.checked)).toEqual([false, true]);
    expect(isTaskList(b.items)).toBe(true);
    const first = b.items[0]!.blocks[0]!;
    if (first.kind !== 'paragraph') throw new Error(first.kind);
    // The `[ ]` marker is syntax, not content — read mode draws the box.
    expect(textOf(first.children)).toBe('open box');
  });

  it('does not call a plain list a task list', () => {
    const b = block('- a\n- b');
    if (b.kind !== 'list') throw new Error(b.kind);
    expect(b.items.map((i) => i.checked)).toEqual([null, null]);
    expect(isTaskList(b.items)).toBe(false);
  });

  it('keeps nested blocks inside an item', () => {
    const b = block('- outer\n  - inner one\n  - inner two');
    if (b.kind !== 'list') throw new Error(b.kind);
    const kinds = b.items[0]!.blocks.map((inner) => inner.kind);
    expect(kinds).toEqual(['paragraph', 'list']);
  });
});

describe('code blocks', () => {
  it('keeps the text verbatim and drops fence plus info string', () => {
    const b = block('```ts\nflushDraft(nodeId)\n  .then(commit)\n```');
    if (b.kind !== 'code-block') throw new Error(b.kind);
    expect(b.text).toBe('flushDraft(nodeId)\n  .then(commit)');
    expect(b.text).not.toContain('```');
    expect(b.text).not.toContain('ts\n');
  });

  it('does not linkify ids inside code', () => {
    const b = block('```\n01KZZH05M92DGYQDKQT0M7S26H\n```');
    if (b.kind !== 'code-block') throw new Error(b.kind);
    expect(b.text).toBe('01KZZH05M92DGYQDKQT0M7S26H');
  });
});

describe('tables', () => {
  it('parses header and body rows into cells', () => {
    const b = block('| key | value |\n| --- | --- |\n| renderer | static |\n| save | drafts/ |');
    if (b.kind !== 'table') throw new Error(b.kind);
    expect(b.rows.map((r) => r.header)).toEqual([true, false, false]);
    expect(b.rows[1]!.cells.map(textOf)).toEqual(['renderer', 'static']);
    expect(b.rows[2]!.cells.map(textOf)).toEqual(['save', 'drafts/']);
  });
});

describe('blockquote and rule', () => {
  it('nests blocks under a quote', () => {
    const b = block('> Read the old findings first.');
    if (b.kind !== 'blockquote') throw new Error(b.kind);
    expect(b.children[0]!.kind).toBe('paragraph');
  });

  it('parses a horizontal rule', () => {
    expect(block('---')).toEqual({ kind: 'rule' });
  });
});

describe('node references', () => {
  it('links a bare ULID and uppercases the ref', () => {
    const b = block('history in 01kzzgv80b4qf1xw2yhm3nrt5c today');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    const ref = b.children.find((c) => c.kind === 'node-ref');
    if (ref?.kind !== 'node-ref') throw new Error('no ref');
    expect(ref.id).toBe('01KZZGV80B4QF1XW2YHM3NRT5C');
    expect(ref.text).toBe('01kzzgv80b4qf1xw2yhm3nrt5c');
  });

  it('ignores near-misses', () => {
    // 25 chars, embedded in a word, and an illegal character.
    for (const source of [
      'short 01KZZGV80B4QF1XW2YHM3NRT5 end',
      'stuck x01KZZGV80B4QF1XW2YHM3NRT5C end',
      'bad 01KZZGV80B4QF1XW2YHM3NRTIL end',
    ]) {
      const b = block(source);
      if (b.kind !== 'paragraph') throw new Error(b.kind);
      expect(b.children.every((c) => c.kind !== 'node-ref')).toBe(true);
    }
  });

  it('does not linkify inside inline code', () => {
    const b = block('run `ork show 01KZZGV80B4QF1XW2YHM3NRT5C` locally');
    if (b.kind !== 'paragraph') throw new Error(b.kind);
    expect(b.children.every((c) => c.kind !== 'node-ref')).toBe(true);
  });
});

describe('whole documents', () => {
  it('renders an empty body to an empty model', () => {
    expect(parseMarkdown('')).toEqual([]);
  });

  it('holds the shape of a close-out sized document', () => {
    const long = Array.from(
      { length: 400 },
      (_, i) => `## Section ${i}\n\nParagraph with *emphasis* and \`code\`.\n\n- [x] item ${i}\n`,
    ).join('\n');
    const model = parseMarkdown(long);
    expect(model.filter((b) => b.kind === 'heading')).toHaveLength(400);
    expect(model.filter((b) => b.kind === 'list')).toHaveLength(400);
  });
});
