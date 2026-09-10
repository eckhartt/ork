import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BODY_VERSION_PREFIX,
  bodyVersion,
  canonicalBody,
  isBodyVersion,
  sameBody,
} from '../src/body.js';
import { parseNodeFile, serializeNodeFile } from '../src/fm.js';
import type { NodeFrontmatter } from '../src/types.js';

/**
 * Canonical body text and the version over it (`01M21W85DD`).
 *
 * Testing gate 6 asks for exactly this: "canonical body equivalence for CRLF,
 * trailing whitespace, and serializer/display newlines".
 */

const FM: NodeFrontmatter = {
  id: '01J0000000000000000000000A',
  type: 'doc',
  title: 'A document',
  status: 'living',
};

describe('canonical body text', () => {
  it('is the same document however its line endings are spelled', () => {
    const lf = 'One line.\nAnd another.';
    expect(canonicalBody('One line.\r\nAnd another.')).toBe(lf);
    expect(bodyVersion('One line.\r\nAnd another.')).toBe(bodyVersion(lf));
  });

  it('ignores trailing whitespace at the end of the whole body', () => {
    const base = bodyVersion('Body.');
    for (const spelling of ['Body.', 'Body.\n', 'Body.\n\n\n', 'Body.   ', 'Body.\t\n  \n']) {
      expect(bodyVersion(spelling), spelling).toBe(base);
    }
  });

  it('keeps trailing whitespace inside the body, because two spaces are a line break', () => {
    // `\s+$` anchors at the end of the *body*, not of each line. A markdown
    // hard break is two trailing spaces, and eating them would rewrite what
    // the author wrote — a different document, and rightly a different
    // version.
    const withBreak = 'a line  \nthe next one';
    expect(canonicalBody(withBreak)).toBe(withBreak);
    expect(bodyVersion(withBreak)).not.toBe(bodyVersion('a line\nthe next one'));
  });

  it('gives the serializer newline and the display newline the same version', () => {
    const body = 'Body line one.\n\nBody line two.';
    // What a node file holds: the serializer adds a terminal newline of its
    // own, and a read takes it back off again.
    const file = serializeNodeFile(FM, body);
    expect(file.endsWith('Body line two.\n')).toBe(true);
    const read = parseNodeFile(file).body;
    expect(read).toBe(body);
    // What plain `ork body <ref>` prints: the read plus a display newline.
    const displayed = read + '\n';
    expect(bodyVersion(read)).toBe(bodyVersion(body));
    expect(bodyVersion(displayed)).toBe(bodyVersion(body));
  });

  it('gives a just-created body and a loaded one the same version', () => {
    // The asymmetry the specification names: a loaded node's body used to
    // carry the serializer's newline while a just-created one did not, so one
    // document had two versions and a save conflicted against itself.
    const created = 'made now';
    const loaded = parseNodeFile(serializeNodeFile(FM, created)).body;
    expect(loaded).toBe(created);
    expect(bodyVersion(loaded)).toBe(bodyVersion(created));
  });

  it('answers whether two bodies save to the same bytes', () => {
    expect(sameBody('a\r\nb\n\n', 'a\nb')).toBe(true);
    expect(sameBody('a b', 'a  b')).toBe(false);
  });
});

describe('the version string', () => {
  it('is the prefix plus the lowercase-hex SHA-256 of the canonical text', () => {
    for (const body of [
      '',
      'one',
      'a body\nover several\nlines',
      // Multi-byte: the hash is over UTF-8 bytes, not code units.
      'ⓔmoji 🜲 and ünïcode — “curly” quotes',
      // Past one 64-byte SHA block, and past the padding boundary.
      'x'.repeat(55),
      'x'.repeat(56),
      'x'.repeat(64),
      'y'.repeat(1000),
      'long body\n'.repeat(5000),
    ]) {
      const expected = createHash('sha256').update(canonicalBody(body), 'utf8').digest('hex');
      expect(bodyVersion(body), JSON.stringify(body.slice(0, 24))).toBe(
        `${BODY_VERSION_PREFIX}${expected}`,
      );
    }
  });

  it('is recognizable, so a garbled precondition is not mistaken for one', () => {
    expect(isBodyVersion(bodyVersion('anything'))).toBe(true);
    expect(isBodyVersion('body-v1:' + 'Z'.repeat(64))).toBe(false);
    expect(isBodyVersion('deadbeef')).toBe(false);
    expect(isBodyVersion('')).toBe(false);
    expect(isBodyVersion(undefined)).toBe(false);
  });

  it('is a content precondition, not an edit counter', () => {
    // Editing away and back is the same body, and shares its version. That is
    // the honest consequence of hashing content, and it is correct: a save
    // onto text identical to what was read is a save onto what was read.
    const first = bodyVersion('original');
    expect(bodyVersion('changed')).not.toBe(first);
    expect(bodyVersion('original')).toBe(first);
  });
});
