import type { SyntaxNode } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';

/**
 * Markdown for the panel's read mode: source text in, a plain document model
 * out. The model is deliberately not JSX — `MarkdownView` maps it to elements,
 * and the tests assert on this structure without needing a DOM.
 *
 * The parser is `@lezer/markdown`, the same engine `@codemirror/lang-markdown`
 * already ships for the edit view, so read mode adds no second markdown
 * implementation to the bundle. Output is static: one full parse per body,
 * nothing per keystroke (read mode has no keystrokes), no live editor
 * instance.
 *
 * Security: nothing here ever becomes `innerHTML`. Raw HTML in a body — a
 * `<script>`, a stray `<b>` — is emitted as literal *text* nodes, which React
 * escapes like any other string. There is no sanitizer because there is no
 * HTML path to sanitize.
 */

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'emphasis'; children: Inline[] }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'strike'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }
  /**
   * A node reference: a ULID, or the 8–10 character prefix people quote,
   * bare in prose or alone inside backticks. `id` is uppercased so it can be
   * looked up as written in frontmatter; `full` says whether it is a whole
   * ULID or a prefix; `code` says it came from a code span, so an unresolved
   * one can still be drawn as the code it was.
   */
  | { kind: 'node-ref'; id: string; text: string; full: boolean; code: boolean }
  | { kind: 'break' };

export interface ListItem {
  /** null for a plain bullet; true/false for a task item's box. */
  checked: boolean | null;
  blocks: Block[];
}

export interface TableRow {
  header: boolean;
  cells: Inline[][];
}

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type Block =
  | { kind: 'heading'; level: HeadingLevel; children: Inline[] }
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'list'; ordered: boolean; items: ListItem[] }
  | { kind: 'blockquote'; children: Block[] }
  | { kind: 'code-block'; text: string }
  | { kind: 'table'; rows: TableRow[] }
  | { kind: 'rule' };

/** Lezer's heading node names, by the level the reader typesets them at. */
const HEADING_LEVEL: Record<string, HeadingLevel> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
  SetextHeading1: 1,
  SetextHeading2: 2,
};

/** Syntax the reader never sees: delimiters, not content. */
const MARKS = new Set([
  'HeaderMark',
  'QuoteMark',
  'ListMark',
  'EmphasisMark',
  'CodeMark',
  'CodeInfo',
  'LinkMark',
  'LinkLabel',
  'LinkTitle',
  'TaskMarker',
  'TableDelimiter',
  'StrikethroughMark',
]);

/**
 * A reference as it appears in text: a whole ULID (26 chars of Crockford
 * base32, first char 0–7) or the prefix people quote — the CLI prints ten
 * characters, the panel eight — not embedded in a longer word. Bodies quote
 * ids in either case; node ids are stored uppercase, so the ref is uppercased
 * before it is used as one. A prefix is only a *candidate*: the view draws it
 * as a link when the graph resolves it and as plain text otherwise, so a
 * stray ten-character token never becomes a route to nowhere.
 */
const REF_CHARS = '[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{7,25}';
const REF = new RegExp(`(?<![0-9A-Za-z])${REF_CHARS}(?![0-9A-Za-z])`, 'g');
const WHOLE_REF = new RegExp(`^${REF_CHARS}$`);

function ref(text: string, code: boolean): Inline {
  return { kind: 'node-ref', id: text.toUpperCase(), text, full: text.length === 26, code };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
};

function decodeEntity(raw: string): string {
  const named = /^&([a-zA-Z]+);$/.exec(raw);
  if (named) return NAMED_ENTITIES[named[1]!] ?? raw;
  const numeric = /^&#(x?)([0-9a-fA-F]+);$/.exec(raw);
  if (!numeric) return raw;
  const code = Number.parseInt(numeric[2]!, numeric[1] ? 16 : 10);
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
}

/** Plain text, with any bare node references split out. */
function textRuns(text: string): Inline[] {
  const runs: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(REF)) {
    if (match.index > last) runs.push({ kind: 'text', text: text.slice(last, match.index) });
    runs.push(ref(match[0], false));
    last = match.index + match[0].length;
  }
  if (last < text.length) runs.push({ kind: 'text', text: text.slice(last) });
  return runs;
}

/** The source of a delimited span, marks stripped: `` `x` `` → `x`. */
function betweenMarks(src: string, node: SyntaxNode, mark: string): string {
  const marks: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === mark) marks.push(child);
  }
  if (marks.length < 2) return src.slice(node.from, node.to);
  return src.slice(marks[0]!.to, marks[marks.length - 1]!.from);
}

function linkHref(src: string, node: SyntaxNode): string {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'URL') return src.slice(child.from, child.to);
  }
  return '';
}

/** The delimiter's trailing space (`## `, `[ ] `) is syntax, not content. */
function trimEdges(runs: Inline[]): Inline[] {
  const out = [...runs];
  const first = out[0];
  if (first?.kind === 'text') {
    const text = first.text.replace(/^\s+/, '');
    if (text) out[0] = { kind: 'text', text };
    else out.shift();
  }
  const last = out[out.length - 1];
  if (last?.kind === 'text') {
    const text = last.text.replace(/\s+$/, '');
    if (text) out[out.length - 1] = { kind: 'text', text };
    else out.pop();
  }
  return out;
}

/**
 * Inline content of `node`: the text between its child nodes, plus the
 * children themselves. Marks vanish; raw HTML tags become their own source
 * text; everything unrecognized falls back to its source text — the safe
 * default, since text is inert.
 *
 * `insideLink` suppresses the URL child (it is the parent's href, not label
 * content) and keeps a link from nesting a link.
 */
function inlines(src: string, node: SyntaxNode, insideLink = false): Inline[] {
  const out: Inline[] = [];
  let pos = node.from;
  const pushText = (from: number, to: number) => {
    if (to > from) out.push(...textRuns(src.slice(from, to)));
  };
  for (let child = node.firstChild; child; child = child.nextSibling) {
    pushText(pos, child.from);
    pos = child.to;
    const name = child.name;
    if (MARKS.has(name)) continue;
    if (insideLink && (name === 'URL' || name === 'Link' || name === 'Image')) continue;
    if (name === 'Emphasis') out.push({ kind: 'emphasis', children: inlines(src, child, insideLink) });
    else if (name === 'StrongEmphasis')
      out.push({ kind: 'strong', children: inlines(src, child, insideLink) });
    else if (name === 'Strikethrough')
      out.push({ kind: 'strike', children: inlines(src, child, insideLink) });
    else if (name === 'InlineCode') {
      // A code span that is nothing but an id is how this repository's own
      // documents cite a node — `01M21RJYQP` — so it is a reference first.
      const text = betweenMarks(src, child, 'CodeMark');
      out.push(WHOLE_REF.test(text.trim()) ? ref(text.trim(), true) : { kind: 'code', text });
    }
    else if (name === 'Link' || name === 'Image')
      out.push({ kind: 'link', href: linkHref(src, child), children: inlines(src, child, true) });
    else if (name === 'URL') {
      const url = src.slice(child.from, child.to);
      out.push({ kind: 'link', href: url, children: [{ kind: 'text', text: url }] });
    } else if (name === 'Entity') out.push({ kind: 'text', text: decodeEntity(src.slice(child.from, child.to)) });
    else if (name === 'Escape') out.push({ kind: 'text', text: src.slice(child.from + 1, child.to) });
    else if (name === 'HardBreak') out.push({ kind: 'break' });
    // Raw HTML and anything unrecognized: its source, as inert text.
    else out.push({ kind: 'text', text: src.slice(child.from, child.to) });
  }
  pushText(pos, node.to);
  return out;
}

function listItem(src: string, node: SyntaxNode): ListItem {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'Task') continue;
    let checked = false;
    for (let mark = child.firstChild; mark; mark = mark.nextSibling) {
      if (mark.name === 'TaskMarker') checked = /[xX]/.test(src.slice(mark.from, mark.to));
    }
    return { checked, blocks: [{ kind: 'paragraph', children: trimEdges(inlines(src, child)) }] };
  }
  return { checked: null, blocks: blocks(src, node) };
}

function tableRows(src: string, node: SyntaxNode): TableRow[] {
  const rows: TableRow[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'TableHeader' && child.name !== 'TableRow') continue;
    const cells: Inline[][] = [];
    for (let cell = child.firstChild; cell; cell = cell.nextSibling) {
      if (cell.name === 'TableCell') cells.push(inlines(src, cell));
    }
    rows.push({ header: child.name === 'TableHeader', cells });
  }
  return rows;
}

function codeText(src: string, node: SyntaxNode): string {
  const parts: string[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'CodeText') parts.push(src.slice(child.from, child.to));
  }
  // An indented code block with no CodeText child would otherwise vanish.
  return parts.length > 0 ? parts.join('\n') : src.slice(node.from, node.to);
}

/** Block-level children of `node` (the document, a blockquote, a list item). */
function blocks(src: string, node: SyntaxNode): Block[] {
  const out: Block[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const name = child.name;
    if (MARKS.has(name)) continue;
    if (name in HEADING_LEVEL)
      out.push({ kind: 'heading', level: HEADING_LEVEL[name]!, children: trimEdges(inlines(src, child)) });
    else if (name === 'Paragraph') out.push({ kind: 'paragraph', children: inlines(src, child) });
    else if (name === 'BulletList' || name === 'OrderedList') {
      const items: ListItem[] = [];
      for (let item = child.firstChild; item; item = item.nextSibling) {
        if (item.name === 'ListItem') items.push(listItem(src, item));
      }
      out.push({ kind: 'list', ordered: name === 'OrderedList', items });
    } else if (name === 'Blockquote') out.push({ kind: 'blockquote', children: blocks(src, child) });
    else if (name === 'FencedCode' || name === 'CodeBlock')
      out.push({ kind: 'code-block', text: codeText(src, child) });
    else if (name === 'Table') out.push({ kind: 'table', rows: tableRows(src, child) });
    else if (name === 'HorizontalRule') out.push({ kind: 'rule' });
    else if (name === 'Task')
      // A task at block level only occurs inside a list item; handled there.
      out.push({ kind: 'paragraph', children: inlines(src, child) });
    // Raw HTML blocks, comments, link references, anything future: shown as
    // the literal text it is in the file, never interpreted.
    else out.push({ kind: 'paragraph', children: textRuns(src.slice(child.from, child.to)) });
  }
  return out;
}

const markdownParser = parser.configure([GFM]);

/** One full parse of a body into the read-mode document model. */
export function parseMarkdown(source: string): Block[] {
  return blocks(source, markdownParser.parse(source).topNode);
}

/** True when every item carries a box — the design's task-list treatment. */
export function isTaskList(items: ListItem[]): boolean {
  return items.length > 0 && items.every((item) => item.checked !== null);
}

export type HeadingBlock = Extract<Block, { kind: 'heading' }>;

/**
 * A heading and everything it owns: the blocks after it up to the next heading
 * of its own level or shallower. `MarkdownView` folds a section closed as one
 * unit, which is the whole reason the outline exists.
 */
export interface Section {
  kind: 'section';
  /**
   * Stable across edits elsewhere in the document: level, heading text, and
   * which repeat of that pair this is. Fold state is remembered by it, so
   * inserting a paragraph above does not forget which sections were shut —
   * renaming the heading does, which is the honest outcome.
   */
  key: string;
  heading: HeadingBlock;
  children: OutlineNode[];
}

export type OutlineNode = Block | Section;

/**
 * The flat model as a tree of sections. Blocks before the first heading stay
 * at the top level; a deeper heading nests under the nearest shallower one,
 * whatever levels were skipped in between (an `###` straight after a `#` is
 * that `#`'s child). Only document-level headings become sections — one inside
 * a blockquote or list item is just a heading there, because folding half a
 * quote makes no sense.
 */
export function sectionize(model: Block[]): OutlineNode[] {
  const root: OutlineNode[] = [];
  const open: Section[] = [];
  const seen = new Map<string, number>();
  for (const block of model) {
    if (block.kind === 'heading') {
      while (open.length > 0 && open[open.length - 1]!.heading.level >= block.level) open.pop();
      const name = `${block.level}:${plainText(block.children)}`;
      const nth = (seen.get(name) ?? 0) + 1;
      seen.set(name, nth);
      const section: Section = { kind: 'section', key: `${name}#${nth}`, heading: block, children: [] };
      (open.length > 0 ? open[open.length - 1]!.children : root).push(section);
      open.push(section);
    } else {
      (open.length > 0 ? open[open.length - 1]!.children : root).push(block);
    }
  }
  return root;
}

/** An inline run as the text a reader sees: marks gone, structure flattened. */
export function plainText(nodes: Inline[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
      case 'code':
      case 'node-ref':
        out += node.text;
        break;
      case 'break':
        out += ' ';
        break;
      default:
        out += plainText(node.children);
    }
  }
  return out;
}
