import * as YAML from 'yaml';

import { OrkError } from './types.js';

/**
 * The narrow frontmatter splice: remove named metadata keys from a node file
 * by cutting their bytes out, and leave every other byte of the file exactly
 * where it was.
 *
 * This exists because the format-3 conversion has to clear legacy claims "even
 * on frozen/app-authored nodes: splice only the approved frontmatter changes
 * **without running the ordinary whole-node serializer**, and preserve body
 * bytes, all other frontmatter values, node IDs, status, and history"
 * (specification `01M21RJYQP`, decision 9).
 *
 * Both halves of that matter and they are different halves:
 *
 * - **Without the serializer** is about authority. `serializeNodeFile` is the
 *   canonical writer: it reorders keys, drops empty collections, restyles
 *   scalars and trims the body. Run over a graph it would produce a diff
 *   nobody asked for on every node in the repository, and the migration's own
 *   verifier could not then tell an approved change from an accidental one.
 * - **Preserve body bytes** is about the freeze. A frozen decision's body is
 *   the record; a diagram node's body is a document some other tool wrote. The
 *   conversion has a privilege ordinary APIs do not — it edits nodes
 *   validation would refuse — and the price of that privilege is that it must
 *   touch nothing it was not authorized to touch.
 *
 * So the transform is a byte cut, and it is checked: the caller re-parses the
 * result and compares it with the original, which is how "preserved" becomes a
 * thing the migration proves rather than a thing it intends.
 */

export interface FrontmatterBlock {
  /** Everything before the frontmatter's YAML, `---\n` included. */
  readonly open: string;
  /** The YAML text of the frontmatter, exactly as the file holds it. */
  readonly yaml: string;
  /** The closing fence and everything after it: the body, byte for byte. */
  readonly rest: string;
}

/**
 * Split a node file the way the splice needs it: three raw slices that
 * concatenate back to the original string.
 *
 * Deliberately *not* `parseNodeFile`, which normalizes CRLF and canonicalizes
 * the body — both of which are rewrites, and a rewrite is what this module
 * exists to avoid. It accepts what that parser accepts and nothing more, so a
 * file the store can read is a file this can splice.
 */
export function splitFrontmatter(raw: string): FrontmatterBlock | null {
  const bom = raw.startsWith('﻿') ? '﻿' : '';
  const text = raw.slice(bom.length);
  const opener = text.startsWith('---\n') ? '---\n' : text.startsWith('---\r\n') ? '---\r\n' : null;
  if (opener === null) return null;
  const start = opener.length;
  // The closing fence: a bare `---` on its own line. Searched for both line
  // endings, because a file written on Windows is still a file this must be
  // able to splice without converting it to LF on the way through.
  for (const close of ['\n---\n', '\r\n---\r\n', '\n---\r\n', '\r\n---\n']) {
    const at = text.indexOf(close, start - 1);
    if (at === -1) continue;
    return {
      open: bom + opener,
      yaml: text.slice(start, at + (close.startsWith('\r\n') ? 2 : 1)),
      rest: text.slice(at + (close.startsWith('\r\n') ? 2 : 1)),
    };
  }
  return null;
}

/** What one splice removed, for the migration record. */
export interface SpliceOutcome {
  /** The file, with the named keys' bytes gone. */
  readonly text: string;
  /** The metadata keys actually removed, in the order they appeared. */
  readonly removed: readonly string[];
  /** True when `meta:` itself went, because nothing was left under it. */
  readonly metaEmptied: boolean;
}

/**
 * Where a mapping entry's bytes begin and end, including the newline that
 * terminates it.
 *
 * A pair's own range starts at its key and stops at the end of its value, so
 * cutting exactly that would leave the entry's indentation and its line break
 * behind — a blank, indented line where a claim used to be. The line is the
 * unit a reader sees, so the line is the unit that goes.
 */
function entrySpan(source: string, pair: { key?: unknown; value?: unknown }): [number, number] {
  const rangeOf = (node: unknown): [number, number, number] | null => {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return Array.isArray(range) ? range : null;
  };
  const key = rangeOf(pair.key);
  if (key === null) throw new Error('a frontmatter mapping entry with no key range');
  const value = rangeOf(pair.value);
  let from = key[0];
  // Back up over this line's indentation, and no further: the previous line's
  // newline stays where it is.
  while (from > 0 && (source[from - 1] === ' ' || source[from - 1] === '\t')) from -= 1;
  let to = value === null ? key[2] : value[2];
  // Forward to the end of the line the entry finishes on, newline included.
  const newline = source.indexOf('\n', to === 0 ? 0 : to - 1);
  to = newline === -1 ? source.length : newline + 1;
  return [from, to];
}

/** Cut a set of byte spans out of a string, highest first so offsets hold. */
function cutSpans(source: string, spans: readonly [number, number][]): string {
  let out = source;
  for (const [from, to] of [...spans].sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, from) + out.slice(to);
  }
  return out;
}

/**
 * Remove named keys from a node file's `meta:` mapping, by byte span.
 *
 * Answers `null` when the file carries none of them, which is the common case
 * and must produce no write at all: a conversion that rewrote every node file
 * to identical bytes would still be a conversion that touched every node file,
 * and the diff it has to verify would be the whole repository.
 *
 * When the last key under `meta:` goes, `meta:` goes with it. An empty mapping
 * is not what the serializer writes — `serializeNodeFile` omits empty
 * collections — so leaving one behind would make the migration's own output a
 * shape no ordinary write produces.
 */
export function spliceMetaKeys(raw: string, keys: readonly string[]): SpliceOutcome | null {
  const block = splitFrontmatter(raw);
  if (block === null) {
    throw new OrkError('node file must start with a `---` frontmatter block', 'ORK_PARSE');
  }
  const doc = YAML.parseDocument(block.yaml);
  const contents = doc.contents;
  if (!YAML.isMap(contents)) {
    throw new OrkError('frontmatter must be a YAML mapping', 'ORK_PARSE');
  }
  const metaPair = contents.items.find(
    (item) => YAML.isScalar(item.key) && item.key.value === 'meta',
  );
  if (metaPair === undefined || !YAML.isMap(metaPair.value)) return null;
  const metaMap = metaPair.value;
  const targets = metaMap.items.filter(
    (item) => YAML.isScalar(item.key) && keys.includes(String(item.key.value)),
  );
  if (targets.length === 0) return null;

  const removed = targets.map((item) => String((item.key as YAML.Scalar).value));
  const metaEmptied = targets.length === metaMap.items.length;
  const spans = metaEmptied
    ? [entrySpan(block.yaml, metaPair)]
    : targets.map((item) => entrySpan(block.yaml, item));
  const yaml = cutSpans(block.yaml, spans);
  return { text: block.open + yaml + block.rest, removed, metaEmptied };
}
