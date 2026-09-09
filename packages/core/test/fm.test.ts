import { describe, expect, it } from 'vitest';
import { parseNodeFile, serializeNodeFile } from '../src/fm.js';
import type { NodeFrontmatter } from '../src/types.js';

const FM: NodeFrontmatter = {
  id: '01J9F3ZK8Q2W7XW5B6N7M8P9RS',
  type: 'feature',
  title: 'Payment retry logic',
  status: 'active',
  parent: '01J9F3ZJH0K4D2M1V8C6T3E9XA',
  edges: [{ to: '01J9F3ZKQ4T7N2R8W3H6D1M5YB', type: 'implements' }],
  bindings: { pr: 142, branch: 'feat/payment-retry' },
  meta: { estimate: 'L' },
};

describe('parseNodeFile', () => {
  it('round-trips through serialize', () => {
    const text = serializeNodeFile(FM, 'Body line one.\n\nBody line two.');
    const { fm, body } = parseNodeFile(text);
    expect(fm).toEqual(FM);
    // Canonical: the serializer's terminal newline is not part of the body
    // (`01M21W85DD`), so what a read returns is what a version is taken over.
    expect(body).toBe('Body line one.\n\nBody line two.');
    expect(serializeNodeFile(fm as unknown as NodeFrontmatter, body)).toBe(text);
  });

  it('rejects files without frontmatter', () => {
    expect(() => parseNodeFile('just a body')).toThrow(/must start with/);
    expect(() => parseNodeFile('---\nid: x\nno close')).toThrow(/unterminated/);
  });

  it('parses a file a Windows editor prefixed with a BOM', () => {
    const text = serializeNodeFile(FM, 'Body.');
    const { fm, body } = parseNodeFile('\uFEFF' + text.replace(/\n/g, '\r\n'));
    expect(fm).toEqual(FM);
    expect(body).toBe('Body.');
  });

  it('rejects non-mapping frontmatter', () => {
    expect(() => parseNodeFile('---\n- a\n- b\n---\nbody')).toThrow(/mapping/);
  });

  it('handles empty body and closing fence at EOF', () => {
    const { body } = parseNodeFile('---\nid: x\n---\n');
    expect(body).toBe('');
  });
});

describe('serializeNodeFile', () => {
  it('emits keys in canonical order and omits empties', () => {
    const text = serializeNodeFile(
      { id: FM.id, type: 'doc', title: 'T', status: 'idea', edges: [], meta: {} },
      '',
    );
    expect(text).toBe(`---\nid: ${FM.id}\ntype: doc\ntitle: T\nstatus: idea\n---\n`);
  });

  it('writes the archived flag beside status, and only when it is set', () => {
    const open = serializeNodeFile({ id: FM.id, type: 'doc', title: 'T', status: 'filed' }, '');
    expect(open).not.toContain('archived');
    const away = serializeNodeFile(
      { id: FM.id, type: 'doc', title: 'T', status: 'filed', archived: true },
      '',
    );
    expect(away).toBe(
      `---\nid: ${FM.id}\ntype: doc\ntitle: T\nstatus: filed\narchived: true\n---\n`,
    );
    expect(parseNodeFile(away).fm.archived).toBe(true);
  });

  it('keeps exactly one trailing newline on the body', () => {
    const text = serializeNodeFile(FM, 'x\n\n\n');
    expect(text.endsWith('x\n')).toBe(true);
    expect(text.endsWith('x\n\n')).toBe(false);
  });
});
