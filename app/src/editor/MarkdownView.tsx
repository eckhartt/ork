import { Fragment, useMemo, type ReactNode } from 'react';
import { isTaskList, parseMarkdown, type Block, type Inline, type ListItem } from './markdown.js';

/**
 * Read mode's body: the document model from `markdown.ts`, typeset to the
 * node-pane design (13.5/1.68 base, one heading treatment, task boxes that are
 * body text rather than controls). Everything is ordinary React elements over
 * strings — no `dangerouslySetInnerHTML` anywhere in this file, which is the
 * property that keeps raw HTML in a body inert.
 *
 * Static by design: the model is memoized per source string and there is no
 * per-keystroke work because read mode has no keystrokes. Long close-out
 * documents render as one flat element tree that WKWebView lays out once.
 */

const LINK_STYLE = { color: 'var(--color-type-feature)' } as const;
/** Hover brightens the link without naming a colour the tokens do not have. */
const LINK_CLASS = 'hover:[filter:brightness(1.2)]';

export interface MarkdownViewProps {
  source: string;
  /** A bare node id in the body was clicked. */
  onOpenNode?: (id: string) => void;
}

function InlineRun({ nodes, onOpenNode }: { nodes: Inline[]; onOpenNode?: (id: string) => void }) {
  return (
    <>
      {nodes.map((node, i) => (
        <Fragment key={i}>{inlineElement(node, onOpenNode)}</Fragment>
      ))}
    </>
  );
}

function inlineElement(node: Inline, onOpenNode?: (id: string) => void): ReactNode {
  switch (node.kind) {
    case 'text':
      return node.text;
    case 'break':
      return <br />;
    case 'code':
      return <code className="rounded bg-ink-850 px-[5px] py-px font-mono text-[12px]">{node.text}</code>;
    case 'emphasis':
      return (
        <em>
          <InlineRun nodes={node.children} onOpenNode={onOpenNode} />
        </em>
      );
    case 'strong':
      return (
        <strong className="font-semibold">
          <InlineRun nodes={node.children} onOpenNode={onOpenNode} />
        </strong>
      );
    case 'strike':
      return (
        <s>
          <InlineRun nodes={node.children} onOpenNode={onOpenNode} />
        </s>
      );
    case 'link':
      return (
        <a
          href={node.href}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK_CLASS}
          style={LINK_STYLE}
        >
          <InlineRun nodes={node.children} onOpenNode={onOpenNode} />
        </a>
      );
    case 'node-ref':
      return (
        <button
          type="button"
          className={`cursor-pointer font-mono text-[12px] ${LINK_CLASS}`}
          style={LINK_STYLE}
          title="open this node"
          onClick={() => onOpenNode?.(node.id)}
        >
          {node.text}
        </button>
      );
  }
}

function TaskItem({ item, onOpenNode }: { item: ListItem; onOpenNode?: (id: string) => void }) {
  const first = item.blocks[0];
  return (
    <li className="flex gap-[9px]">
      {/* Body text, not a control: the box states a fact from the file. */}
      <span
        aria-hidden
        className="mt-1 flex h-[13px] w-[13px] flex-none items-center justify-center rounded-[3px] border text-[9px] leading-none text-ink-950"
        style={
          item.checked
            ? { background: 'var(--color-status-active)', borderColor: 'var(--color-status-active)' }
            : { borderColor: 'var(--color-ink-600)' }
        }
      >
        {item.checked ? '✓' : ''}
      </span>
      <span className="[text-wrap:pretty]">
        {first?.kind === 'paragraph' ? (
          <InlineRun nodes={first.children} onOpenNode={onOpenNode} />
        ) : (
          <BlockRun blocks={item.blocks} onOpenNode={onOpenNode} />
        )}
      </span>
    </li>
  );
}

function List({
  ordered,
  items,
  onOpenNode,
}: {
  ordered: boolean;
  items: ListItem[];
  onOpenNode?: (id: string) => void;
}) {
  if (isTaskList(items)) {
    return (
      <ul className="mb-4 flex list-none flex-col gap-2.5">
        {items.map((item, i) => (
          <TaskItem key={i} item={item} onOpenNode={onOpenNode} />
        ))}
      </ul>
    );
  }
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag
      className={`mb-4 flex flex-col gap-[7px] ${ordered ? 'list-decimal pl-5' : 'list-disc pl-[18px]'}`}
    >
      {items.map((item, i) =>
        item.checked !== null ? (
          <TaskItem key={i} item={item} onOpenNode={onOpenNode} />
        ) : (
          <li key={i} className="[text-wrap:pretty]">
            {item.blocks.length === 1 && item.blocks[0]!.kind === 'paragraph' ? (
              <InlineRun nodes={item.blocks[0]!.children} onOpenNode={onOpenNode} />
            ) : (
              <BlockRun blocks={item.blocks} onOpenNode={onOpenNode} />
            )}
          </li>
        ),
      )}
    </Tag>
  );
}

function blockElement(block: Block, onOpenNode?: (id: string) => void): ReactNode {
  switch (block.kind) {
    case 'heading':
      return (
        <div className="mb-2 mt-4 text-[12px] font-semibold uppercase tracking-[0.1em] text-ink-400 first:mt-0">
          <InlineRun nodes={block.children} onOpenNode={onOpenNode} />
        </div>
      );
    case 'paragraph':
      return (
        <p className="mb-3 [text-wrap:pretty]">
          <InlineRun nodes={block.children} onOpenNode={onOpenNode} />
        </p>
      );
    case 'list':
      return <List ordered={block.ordered} items={block.items} onOpenNode={onOpenNode} />;
    case 'blockquote':
      return (
        <blockquote className="mb-3 border-l-2 border-ink-700 py-0.5 pl-3.5 text-ink-400">
          <BlockRun blocks={block.children} onOpenNode={onOpenNode} />
        </blockquote>
      );
    case 'code-block':
      return (
        <pre className="mb-3 overflow-x-auto rounded-md border border-ink-850 bg-ink-900 px-3.5 py-3 font-mono text-[12px] leading-[1.6] text-ink-200">
          {block.text}
        </pre>
      );
    case 'table':
      return (
        <div className="mb-3.5 overflow-x-auto">
          <table className="w-full border-collapse">
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i} className={i === block.rows.length - 1 ? '' : 'border-b border-ink-850'}>
                  {row.cells.map((cell, j) => (
                    <td
                      key={j}
                      className={
                        j === 0 || row.header
                          ? 'py-1.5 pr-2 align-top text-ink-400'
                          : 'py-1.5 align-top font-mono text-[12px] text-ink-200'
                      }
                    >
                      <InlineRun nodes={cell} onOpenNode={onOpenNode} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'rule':
      return <hr className="my-4 border-ink-850" />;
  }
}

function BlockRun({ blocks, onOpenNode }: { blocks: Block[]; onOpenNode?: (id: string) => void }) {
  return (
    <>
      {blocks.map((block, i) => (
        <Fragment key={i}>{blockElement(block, onOpenNode)}</Fragment>
      ))}
    </>
  );
}

export function MarkdownView({ source, onOpenNode }: MarkdownViewProps) {
  const model = useMemo(() => parseMarkdown(source), [source]);
  if (model.length === 0) {
    return <p className="italic text-ink-600">empty</p>;
  }
  return (
    <div className="text-[13.5px] leading-[1.68] text-ink-200">
      <BlockRun blocks={model} onOpenNode={onOpenNode} />
    </div>
  );
}
