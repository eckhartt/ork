import * as YAML from 'yaml';
import { canonicalBody } from './body.js';
import { OrkError, type NodeFrontmatter } from './types.js';

export interface ParsedFile {
  fm: Record<string, unknown>;
  body: string;
}

/**
 * Split a node file into raw frontmatter and body. Strict: the file must
 * open with `---` on the first line and close the block with a bare `---`.
 * A leading BOM is dropped first — the branch is meant to be hand-editable,
 * and Windows editors prepend one — otherwise the file would be rejected
 * for not starting with `---` when it plainly does.
 *
 * The body comes back **canonical** (`01M21W85DD`): CRLF normalized, trailing
 * whitespace gone from the end of the whole body, no terminal newline. This is
 * the read path the specification changes — a loaded node's body used to carry
 * the serializer's newline while a just-created one did not, and a version
 * computed over two different representations of one document would conflict
 * a save against itself. Every reader of a node file goes through here, so
 * this is the one place it has to be true.
 */
export function parseNodeFile(content: string): ParsedFile {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new OrkError('node file must start with a `---` frontmatter block', 'ORK_PARSE');
  }
  const close = normalized.indexOf('\n---\n', 3);
  let fmText: string;
  let body: string;
  if (close !== -1) {
    fmText = normalized.slice(4, close + 1);
    body = normalized.slice(close + 5);
  } else if (normalized.endsWith('\n---')) {
    fmText = normalized.slice(4, -3);
    body = '';
  } else {
    throw new OrkError('unterminated frontmatter block', 'ORK_PARSE');
  }
  const fm = YAML.parse(fmText);
  if (fm === null || typeof fm !== 'object' || Array.isArray(fm)) {
    throw new OrkError('frontmatter must be a YAML mapping', 'ORK_PARSE');
  }
  return { fm: fm as Record<string, unknown>, body: canonicalBody(body) };
}

const KEY_ORDER: (keyof NodeFrontmatter)[] = [
  'id',
  'type',
  'title',
  'status',
  // Beside status: the other half of the same sentence about where a node
  // stands. It writes itself out only when true, which falls out of the key
  // being undefined on every node that is not archived.
  'archived',
  'parent',
  'edges',
  'bindings',
  'meta',
];

/**
 * Canonical serialization. Field order is fixed, empty collections are
 * omitted, and output is stable so machine rewrites produce minimal diffs.
 */
export function serializeNodeFile(fm: NodeFrontmatter, body: string): string {
  const ordered: Record<string, unknown> = {};
  for (const key of KEY_ORDER) {
    const value = fm[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value as object).length === 0
    ) {
      continue;
    }
    ordered[key] = value;
  }
  const yaml = YAML.stringify(ordered, { lineWidth: 0, indent: 2 });
  // The same normalization `bodyVersion` hashes, by construction rather than
  // by coincidence: what a file holds and what a version names must never be
  // two different rules that happen to agree today.
  const canonical = canonicalBody(body);
  return `---\n${yaml}---\n${canonical === '' ? '' : canonical + '\n'}`;
}
