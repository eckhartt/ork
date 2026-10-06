import { Fragment, useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode, type SyntheticEvent } from 'react';
import { readFolds, writeFolds } from './folds.js';
import { openableHref } from './linkSafety.js';
import {
  isTaskList,
  parseMarkdown,
  sectionize,
  type Block,
  type HeadingBlock,
  type HeadingLevel,
  type Inline,
  type ListItem,
  type OutlineNode,
} from './markdown.js';

/**
 * Read mode's body: the document model from `markdown.ts`, typeset for a
 * reader who is here all day (Charter 15/1.6 on a warm ink, a measure capped
 * at 68ch, six heading sizes each in its own bordered box, task boxes
 * that are body text rather than controls). Everything is ordinary React
 * elements over strings — no `dangerouslySetInnerHTML` anywhere in this file,
 * which is the property that keeps raw HTML in a body inert.
 *
 * Sections fold. Every document-level heading is the `<summary>` of a
 * `<details>` holding what the heading owns, so a reader can close the parts
 * of a long close-out they have already read. The summary is sticky: whatever
 * section is under the eye keeps its heading at the top of the pane. Folds
 * are remembered per node (`folds.ts`); alt-click folds or unfolds every
 * sibling at once.
 *
 * Static by design: the model is memoized per source string and there is no
 * per-keystroke work because read mode has no keystrokes. Long close-out
 * documents render as one flat element tree that WKWebView lays out once.
 */

/**
 * Every class the reader uses, in one place. Tune the look here; the element
 * functions below only pick keys. Values are Tailwind utilities over the ink
 * tokens in `styles.css`.
 */
const STYLE = {
  /**
   * The reading column: Charter at 15 (its x-height runs small, so it sits a
   * step above the sans it replaced). Antialiased because WebKit's default
   * smoothing sets light-on-dark text heavy and soft; hyphenated because a
   * 54-character measure is ragged without it.
   */
  root: 'max-w-[68ch] font-read text-[15px] leading-[1.6] text-ink-read antialiased hyphens-auto',
  empty: 'italic text-ink-600',

  paragraph: 'mb-3 [text-wrap:pretty]',
  strong: 'font-semibold text-ink-200',
  code: 'rounded bg-ink-850 px-[5px] py-px font-mono text-[12.5px] hyphens-none',
  /** Hover brightens the link without naming a colour the tokens do not have. */
  link: 'hover:[filter:brightness(1.2)]',
  /** A whole ULID the graph could not name: the id, in the link colour. */
  nodeRef: 'cursor-pointer font-mono text-[12.5px] hyphens-none hover:[filter:brightness(1.2)]',
  /**
   * A bare id the graph did name: the node's title in its type's colour, so a
   * sentence reads as a sentence. The id itself moves to the tooltip. Inline,
   * not inline-block, so a long title breaks across lines like the words
   * around it instead of dropping to the next line and leaving a hole.
   */
  nodeChip:
    'cursor-pointer rounded-[3px] bg-ink-900 px-[5px] py-px font-sans text-[13px] font-medium hyphens-none [box-decoration-break:clone] hover:[filter:brightness(1.2)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ink-600',
  nodeChipMark: 'mr-[3px] text-[11px] opacity-70',

  blockquote: 'mb-3 border-l-2 border-ink-700 py-0.5 pl-3.5 text-ink-400',
  /** Wraps rather than scrolls: a sideways scrollbar in a 416px pane is a wall. */
  codeBlock:
    'mb-3 whitespace-pre-wrap break-words rounded-md border border-ink-850 bg-ink-900 px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-ink-200 hyphens-none',
  rule: 'my-4 border-ink-850',

  list: 'mb-4 flex flex-col gap-[7px]',
  listOrdered: 'list-decimal pl-5',
  listBullet: 'list-disc pl-[18px]',
  listItem: '[text-wrap:pretty]',
  taskList: 'mb-4 flex list-none flex-col gap-2.5',
  taskItem: 'flex gap-[9px]',
  taskBox:
    'mt-[5px] flex h-[13px] w-[13px] flex-none items-center justify-center rounded-[3px] border text-[9px] leading-none text-ink-950',
  taskText: '[text-wrap:pretty]',

  tableWrap: 'mb-3.5 overflow-x-auto',
  table: 'w-full border-collapse',
  tableRow: 'border-b border-ink-850',
  tableKeyCell: 'py-1.5 pr-2 align-top text-ink-400',
  tableCell: 'py-1.5 align-top font-mono text-[12.5px] text-ink-200',

  /**
   * Headings. Each sits in its own box — full border, a raised fill — so
   * that when a summary is stuck at the top of the pane it reads as a bar
   * floating over the text rather than a line the text has crashed into.
   * Border, fill, size and ink all step down with the level; the text stays
   * on the ink scale because hue in this app means node type, not depth.
   * Bold rather than semibold: Charter has no 600. Levels 5–6 keep the
   * small-caps treatment, in the chrome's sans — tracked serif capitals at
   * 12px read as a different document.
   */
  headingBox: 'rounded-[4px] border px-2.5 py-[5px]',
  heading: {
    1: 'mb-3.5 border-ink-600 bg-ink-900 text-[19.5px] font-bold leading-[1.3] text-ink-50',
    2: 'mb-3 border-ink-700 bg-ink-900 text-[17px] font-bold leading-[1.3] text-ink-50',
    3: 'mb-2.5 border-ink-700 bg-ink-900 text-[15.5px] font-bold leading-[1.3] text-ink-200',
    4: 'mb-2.5 border-ink-800 bg-ink-900 text-[15px] font-bold leading-[1.3] text-ink-200',
    5: 'mb-2 border-ink-800 bg-ink-900 font-sans text-[12px] font-semibold uppercase leading-[1.3] tracking-[0.1em] text-ink-400',
    6: 'mb-2 border-ink-850 bg-ink-950 font-sans text-[11.5px] font-semibold uppercase leading-[1.3] tracking-[0.1em] text-ink-500',
  } satisfies Record<HeadingLevel, string>,
  /** Space above a heading, on whichever element wraps it. */
  headingGap: {
    1: 'mt-7 first:mt-0',
    2: 'mt-6 first:mt-0',
    3: 'mt-5 first:mt-0',
    4: 'mt-4 first:mt-0',
    5: 'mt-3.5 first:mt-0',
    6: 'mt-3.5 first:mt-0',
  } satisfies Record<HeadingLevel, string>,
  /** The heading text itself, inside whichever element carries the level style. */
  headingText: 'min-w-0 flex-1 text-balance hyphens-none',

  /**
   * A foldable section's `<summary>`. Sticky so the section under the eye
   * keeps its heading in view — nested summaries all stick at the top edge and
   * the innermost, being later in the tree, paints over the rest. The box is
   * opaque (`heading` gives it its fill), so what scrolls beneath is hidden.
   * The focus ring is for keyboard readers tabbing heading to heading; the
   * mouse never sees it.
   */
  summary:
    'group/summary sticky top-0 z-[1] flex cursor-pointer list-none items-start gap-2 outline-none focus-visible:ring-1 focus-visible:ring-ink-600 [&::-webkit-details-marker]:hidden',
  /**
   * How much a shut section hides. Shown only while it is shut. The outer box
   * is one heading line tall — sized in the heading's em, like the chevron —
   * so the small number centres on the same line the chevron does.
   */
  foldCount: 'hidden h-[1.3em] items-center [details:not([open])>summary>&]:flex',
  foldCountText: 'font-mono text-[11px] font-normal normal-case leading-none tracking-normal text-ink-600',
  /**
   * The fold mark. As tall as one line of its heading so it centres on the
   * first line whatever the size; points right when the section is shut and
   * turns down when it is open. Keyed off its own `<details>` directly — a
   * `group-open` variant would answer for any open ancestor, and an h2's
   * section lives inside its h1's.
   */
  chevron:
    'flex h-[1.3em] w-[10px] flex-none items-center justify-center text-ink-600 group-hover/summary:text-ink-400 [details[open]>summary>&]:rotate-90',
} as const;

const LINK_STYLE = { color: 'var(--color-type-feature)' } as const;

const HEADING_TAG = { 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4', 5: 'h5', 6: 'h6' } as const;

/** What the graph knows about a node a body mentions by id. */
export interface ResolvedNode {
  title: string;
  /** A CSS colour — the type's token, as the panel header would draw it. */
  color: string;
}

export interface MarkdownViewProps {
  source: string;
  /** A bare node id in the body was clicked. */
  onOpenNode?: (id: string) => void;
  /** Name a bare node id, or null when the graph has no such node. */
  resolveNode?: (id: string) => ResolvedNode | null;
  /** Where to remember which sections are folded. Omitted: nothing is remembered. */
  foldKey?: string;
}

interface Ctx {
  onOpenNode?: (id: string) => void;
  resolveNode?: (id: string) => ResolvedNode | null;
}

function InlineRun({ nodes, ctx }: { nodes: Inline[]; ctx: Ctx }) {
  return (
    <>
      {nodes.map((node, i) => (
        <Fragment key={i}>{inlineElement(node, ctx)}</Fragment>
      ))}
    </>
  );
}

function NodeRef({ node, ctx }: { node: Extract<Inline, { kind: 'node-ref' }>; ctx: Ctx }) {
  const target = ctx.resolveNode?.(node.id) ?? null;
  const open = () => ctx.onOpenNode?.(node.id);
  if (target !== null) {
    // A span, not a button: a button is inline-block and cannot wrap mid-title.
    return (
      <span
        role="button"
        tabIndex={0}
        className={STYLE.nodeChip}
        style={{ color: target.color }}
        title={node.text}
        onClick={open}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            open();
          }
        }}
      >
        <span aria-hidden className={STYLE.nodeChipMark}>
          ↗
        </span>
        {target.title}
      </span>
    );
  }
  // Unresolved. What it was: code stays code, a prefix stays a word — only a
  // whole ULID is unmistakably an id, and that one is offered as a link so a
  // click can at least say the node is not on the graph.
  if (node.code) return <code className={STYLE.code}>{node.text}</code>;
  if (!node.full) return node.text;
  return (
    <button type="button" className={STYLE.nodeRef} style={LINK_STYLE} title="open this node" onClick={open}>
      {node.text}
    </button>
  );
}

function inlineElement(node: Inline, ctx: Ctx): ReactNode {
  switch (node.kind) {
    case 'text':
      return node.text;
    case 'break':
      return <br />;
    case 'code':
      return <code className={STYLE.code}>{node.text}</code>;
    case 'emphasis':
      return (
        <em>
          <InlineRun nodes={node.children} ctx={ctx} />
        </em>
      );
    case 'strong':
      return (
        <strong className={STYLE.strong}>
          <InlineRun nodes={node.children} ctx={ctx} />
        </strong>
      );
    case 'strike':
      return (
        <s>
          <InlineRun nodes={node.children} ctx={ctx} />
        </s>
      );
    case 'link': {
      // Only a web or mail address is a link anything opens; any other
      // scheme or path from a body stays inert text (`linkSafety.ts`).
      const href = openableHref(node.href);
      if (href === null) {
        return (
          <span className={STYLE.link} title={`not opened from a node body: ${node.href}`}>
            <InlineRun nodes={node.children} ctx={ctx} />
          </span>
        );
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" className={STYLE.link} style={LINK_STYLE}>
          <InlineRun nodes={node.children} ctx={ctx} />
        </a>
      );
    }
    case 'node-ref':
      return <NodeRef node={node} ctx={ctx} />;
  }
}

function TaskItem({ item, ctx }: { item: ListItem; ctx: Ctx }) {
  const first = item.blocks[0];
  return (
    <li className={STYLE.taskItem}>
      {/* Body text, not a control: the box states a fact from the file. */}
      <span
        aria-hidden
        className={STYLE.taskBox}
        style={
          item.checked
            ? { background: 'var(--color-status-active)', borderColor: 'var(--color-status-active)' }
            : { borderColor: 'var(--color-ink-600)' }
        }
      >
        {item.checked ? '✓' : ''}
      </span>
      <span className={STYLE.taskText}>
        {first?.kind === 'paragraph' ? (
          <InlineRun nodes={first.children} ctx={ctx} />
        ) : (
          <BlockRun blocks={item.blocks} ctx={ctx} />
        )}
      </span>
    </li>
  );
}

function List({ ordered, items, ctx }: { ordered: boolean; items: ListItem[]; ctx: Ctx }) {
  if (isTaskList(items)) {
    return (
      <ul className={STYLE.taskList}>
        {items.map((item, i) => (
          <TaskItem key={i} item={item} ctx={ctx} />
        ))}
      </ul>
    );
  }
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag className={`${STYLE.list} ${ordered ? STYLE.listOrdered : STYLE.listBullet}`}>
      {items.map((item, i) =>
        item.checked !== null ? (
          <TaskItem key={i} item={item} ctx={ctx} />
        ) : (
          <li key={i} className={STYLE.listItem}>
            {item.blocks.length === 1 && item.blocks[0]!.kind === 'paragraph' ? (
              <InlineRun nodes={item.blocks[0]!.children} ctx={ctx} />
            ) : (
              <BlockRun blocks={item.blocks} ctx={ctx} />
            )}
          </li>
        ),
      )}
    </Tag>
  );
}

/** A heading on its own — inside a quote or a list item, where nothing folds. */
function Heading({ block, ctx }: { block: HeadingBlock; ctx: Ctx }) {
  const Tag = HEADING_TAG[block.level];
  return (
    <Tag
      className={`${STYLE.headingGap[block.level]} ${STYLE.headingBox} ${STYLE.heading[block.level]} ${STYLE.headingText}`}
    >
      <InlineRun nodes={block.children} ctx={ctx} />
    </Tag>
  );
}

function Chevron() {
  return (
    <span aria-hidden className={STYLE.chevron}>
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.5 2l3 3-3 3" />
      </svg>
    </span>
  );
}

interface Folding {
  folded: ReadonlySet<string>;
  /** Set `keys` open or shut. */
  set: (keys: readonly string[], open: boolean) => void;
}

/**
 * A document-level heading and what it owns, folded as one. `open` is driven
 * by the fold set: a click toggles the element natively, `onToggle` reports
 * the new state back, and React finds the attribute already where it wants
 * it. Alt-click sets every sibling to the state this one is about to take.
 */
function SectionView({
  section,
  siblings,
  folding,
  ctx,
}: {
  section: Extract<OutlineNode, { kind: 'section' }>;
  siblings: readonly string[];
  folding: Folding;
  ctx: Ctx;
}) {
  const { key, heading, children } = section;
  const Tag = HEADING_TAG[heading.level];
  const open = !folding.folded.has(key);
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const now = e.currentTarget.open;
    if (now !== open) folding.set([key], now);
  };
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if (!e.altKey) return;
    e.preventDefault();
    folding.set(siblings, !open);
  };
  return (
    <details open={open} onToggle={onToggle} className={STYLE.headingGap[heading.level]}>
      <summary
        className={`${STYLE.summary} ${STYLE.headingBox} ${STYLE.heading[heading.level]}`}
        onClick={onClick}
      >
        <Tag className={STYLE.headingText}>
          <InlineRun nodes={heading.children} ctx={ctx} />
        </Tag>
        <span aria-hidden className={STYLE.foldCount}>
          <span className={STYLE.foldCountText}>{children.length}</span>
        </span>
        <Chevron />
      </summary>
      <OutlineRun nodes={children} folding={folding} ctx={ctx} />
    </details>
  );
}

function blockElement(block: Block, ctx: Ctx): ReactNode {
  switch (block.kind) {
    case 'heading':
      return <Heading block={block} ctx={ctx} />;
    case 'paragraph':
      return (
        <p className={STYLE.paragraph}>
          <InlineRun nodes={block.children} ctx={ctx} />
        </p>
      );
    case 'list':
      return <List ordered={block.ordered} items={block.items} ctx={ctx} />;
    case 'blockquote':
      return (
        <blockquote className={STYLE.blockquote}>
          <BlockRun blocks={block.children} ctx={ctx} />
        </blockquote>
      );
    case 'code-block':
      return <pre className={STYLE.codeBlock}>{block.text}</pre>;
    case 'table':
      return (
        <div className={STYLE.tableWrap}>
          <table className={STYLE.table}>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i} className={i === block.rows.length - 1 ? '' : STYLE.tableRow}>
                  {row.cells.map((cell, j) => (
                    <td key={j} className={j === 0 || row.header ? STYLE.tableKeyCell : STYLE.tableCell}>
                      <InlineRun nodes={cell} ctx={ctx} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'rule':
      return <hr className={STYLE.rule} />;
  }
}

function BlockRun({ blocks, ctx }: { blocks: Block[]; ctx: Ctx }) {
  return (
    <>
      {blocks.map((block, i) => (
        <Fragment key={i}>{blockElement(block, ctx)}</Fragment>
      ))}
    </>
  );
}

function OutlineRun({ nodes, folding, ctx }: { nodes: OutlineNode[]; folding: Folding; ctx: Ctx }) {
  const siblings = useMemo(
    () => nodes.flatMap((node) => (node.kind === 'section' ? [node.key] : [])),
    [nodes],
  );
  return (
    <>
      {nodes.map((node, i) =>
        node.kind === 'section' ? (
          <SectionView key={node.key} section={node} siblings={siblings} folding={folding} ctx={ctx} />
        ) : (
          <Fragment key={i}>{blockElement(node, ctx)}</Fragment>
        ),
      )}
    </>
  );
}

export function MarkdownView({ source, onOpenNode, resolveNode, foldKey }: MarkdownViewProps) {
  const outline = useMemo(() => sectionize(parseMarkdown(source)), [source]);
  const ctx = useMemo<Ctx>(() => ({ onOpenNode, resolveNode }), [onOpenNode, resolveNode]);

  // Read once per mount: the panel keys this view by node id, so a new node is
  // a new mount and a new read. Written whenever the set changes.
  const storageKey = foldKey ?? null;
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => readFolds(storageKey));
  useEffect(() => {
    if (storageKey !== null) writeFolds(storageKey, folded);
  }, [storageKey, folded]);
  const set = useCallback((keys: readonly string[], open: boolean) => {
    setFolded((prev) => {
      const next = new Set(prev);
      for (const key of keys) {
        if (open) next.delete(key);
        else next.add(key);
      }
      return next.size === prev.size && [...next].every((k) => prev.has(k)) ? prev : next;
    });
  }, []);
  const folding = useMemo<Folding>(() => ({ folded, set }), [folded, set]);

  if (outline.length === 0) {
    return <p className={STYLE.empty}>empty</p>;
  }
  return (
    <div className={STYLE.root}>
      <OutlineRun nodes={outline} folding={folding} ctx={ctx} />
    </div>
  );
}
