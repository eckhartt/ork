import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeSnapshot } from '@ork/core/types';
import { copyText } from '../data/clipboard.js';
import { useOrk } from '../data/connection.js';
import { isAppAuthored, isFrozen, statusOptionsFor } from '../data/taxonomy.js';
import { typeColor } from '../canvas/palette.js';
import type { NodeMenuAction } from '../canvas/nodeMenu.js';
import type { NodeMenuHost } from '../canvas/useNodeMenu.js';
import { ConfirmBody, CreateBody, NodeMenuBody } from '../canvas/Prompts.js';
import { MaximizeButton } from '../canvas/MaximizeButton.js';
import type { Maximized } from '../canvas/maximize.js';
import { BodyEditor } from '../editor/BodyEditor.js';
import { DiagramView } from '../editor/DiagramView.js';
import { MarkdownView, type ResolvedNode } from '../editor/MarkdownView.js';
import { foldsKey } from '../editor/folds.js';
import { RelationshipsSection } from './RelationshipsSection.js';
import { relationships } from './relationships.js';
import {
  discardDraft,
  draftSeed,
  flushDraft,
  holdDraft,
  rebaseRemoteDraft,
  reconcilable,
  reconcileRemoteDraft,
  observeBody,
  resumeDraft,
  useDraftStatus,
} from '../editor/drafts.js';
import {
  COPY_RESET_MS,
  ENTRY_MODE,
  flushForExit,
  metaRows,
  relationCount,
  relationCountLabel,
  resolveMode,
  saveLabel,
  truncateId,
  type PaneMode,
  type PaneSnapshot,
} from './paneState.js';

const TONE_COLOR = {
  quiet: 'var(--color-ink-700)',
  active: 'var(--color-ink-400)',
  danger: 'var(--color-danger)',
} as const;

/**
 * The detail pane: a reading surface first, an editor second.
 *
 * Read mode renders the body as static markdown; the segmented Read/Edit
 * switch mounts the raw-source editor on demand. Frontmatter renders as
 * chrome and is mutated only through the API — raw YAML is never offered for
 * editing, and status is the only frontmatter editable here at all.
 *
 * The draft buffer lives in the draft store, never in this view: every exit
 * from edit mode — toggle, node switch, pane close — flushes through the
 * existing save path (`flushForExit` decides, always against the node being
 * left), and the editor's own unmount flush stays underneath as the second
 * line of defence.
 */
export function NodePanel({
  node,
  menu,
  onClose,
  onOpen,
  maximized,
  onToggleMaximize,
}: {
  node: NodeSnapshot;
  /**
   * THE node menu, the same object the canvas has. The kebab used to hold two
   * hand-written items of its own; it holds none now. What is below is the
   * dropdown that stands under the button, and the two questions this surface
   * asks in it — a create form, an archive confirmation — and nothing else.
   */
  menu: NodeMenuHost;
  onClose: () => void;
  onOpen: (id: string) => void;
  /**
   * Which pane has the workspace — the whole state rather than a boolean, so
   * the header's button can read it back.
   *
   * Maximizing never remounts this panel: every exit from edit mode flushes
   * the draft, and an unmount is one of them, so a maximize that tore the pane
   * down and rebuilt it would turn a change of framing into a save. The page
   * restyles the region instead.
   */
  maximized: Maximized;
  onToggleMaximize: () => void;
}) {
  const { rpc, info, snapshot } = useOrk();
  // Keyed by node id, so the footer always describes the node in the header —
  // a save reported by an editor this panel has already switched away from
  // updates that node's status, not this one's.
  const draft = useDraftStatus(node.fm.id);
  const [requestedMode, setRequestedMode] = useState<PaneMode>(ENTRY_MODE);
  // Per pane, not per node: survives node switches, resets when the pane
  // closes (this component unmounts with it).
  const [metaExpanded, setMetaExpanded] = useState(false);
  /** What the kebab's dropdown is showing. The menu, or a question about it. */
  const [kebab, setKebab] = useState<'closed' | 'menu' | 'confirm-archive' | 'create'>('closed');
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.fm.title);

  const config = info?.config ?? null;
  // Both from the live config, never from a status word written here: which
  // names this type offers, and whether it has stopped at one of them.
  const statuses = statusOptionsFor(node, config);
  const frozen = isFrozen(node, config);
  const machineAuthored = isAppAuthored(node, config);
  const readOnly = frozen || machineAuthored;
  const archived = node.derived.archived;
  const mode = resolveMode(requestedMode, readOnly);

  /** What an exit event should flush — always the state being left. */
  const paneRef = useRef<PaneSnapshot>({ nodeId: node.fm.id, mode, readOnly });
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const kebabRef = useRef<HTMLDivElement>(null);

  // Node switch: flush the node this pane is leaving (decided against *its*
  // mode and writability, before paneRef catches up below), then reset the
  // per-node chrome. Edit mode never survives a switch.
  useEffect(() => {
    const prev = paneRef.current;
    if (prev.nodeId !== node.fm.id) {
      const flush = flushForExit(prev, { kind: 'switch', nodeId: node.fm.id });
      if (flush) void flushDraft(flush);
      setRequestedMode(ENTRY_MODE);
    }
    setCopied(false);
    setActionError(null);
    setEditingTitle(false);
    setTitleDraft(node.fm.title);
    setKebab('closed');
  }, [node.fm.id, node.fm.title]);

  // Declared after the switch effect on purpose: it must see the previous
  // snapshot before this one overwrites it.
  useEffect(() => {
    paneRef.current = { nodeId: node.fm.id, mode, readOnly };
  });

  // Pane close: the third exit, same flush.
  useEffect(
    () => () => {
      const flush = flushForExit(paneRef.current, { kind: 'close' });
      if (flush) void flushDraft(flush);
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  // A node that turns read-only mid-edit must not have its pending text
  // pushed into the freeze: hold the draft, resume if it reopens. This lived
  // on the always-mounted editor before; the editor only mounts in edit mode
  // now, so the always-mounted panel carries it.
  useEffect(() => {
    if (readOnly) {
      holdDraft(node.fm.id, 'the node became read-only before this edit could be saved');
    } else {
      resumeDraft(node.fm.id);
    }
  }, [node.fm.id, readOnly]);

  // The kebab menu closes on outside click, Escape, and action selection. The
  // Escape is consumed — see `PromptShell`: an open menu owns the key, and the
  // page's maximize restore refuses a keystroke that has been answered.
  useEffect(() => {
    if (kebab === 'closed') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setKebab('closed');
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!kebabRef.current?.contains(event.target as Node)) setKebab('closed');
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [kebab]);

  const reading = mode === 'read';
  // What read mode typesets: the graph's body unless the draft store holds
  // something newer (an unsaved draft, or a save the broadcast has not caught
  // up with — `observeBody` is the arbiter, exactly as for the editor).
  const readSource = useMemo(
    () =>
      reading
        ? (observeBody(node.fm.id, node.body, node.bodyVersion) ??
          draftSeed(node.fm.id, node.body))
        : '',
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draft.state and
    // draft.revision re-run this when a flush lands or a draft is discarded.
    [reading, node.fm.id, node.body, node.bodyVersion, draft.state, draft.revision],
  );

  const rows = useMemo(() => metaRows(node), [node]);

  // Backlinks need a pass over every node's edges, so it runs against the
  // snapshot object rather than on every render — the connection replaces that
  // object wholesale on each broadcast, which is exactly the cadence this
  // section should be recomputed at.
  const relations = useMemo(
    () => (snapshot ? relationships(node.fm.id, snapshot) : []),
    [snapshot, node.fm.id],
  );
  // An id in the body reads as its node's title, in its type's colour. Whole
  // ids hit a map; the 8–10 character prefixes documents quote scan once and
  // are remembered, so a close-out that cites forty rulings scans forty times,
  // not forty times per render.
  const resolveNode = useMemo(() => {
    const nodes = snapshot?.nodes ?? [];
    const byId = new Map(nodes.map((n) => [n.fm.id, n]));
    const byPrefix = new Map<string, NodeSnapshot | null>();
    return (ref: string): ResolvedNode | null => {
      let target = byId.get(ref) ?? null;
      if (target === null && ref.length < 26) {
        if (!byPrefix.has(ref)) byPrefix.set(ref, nodes.find((n) => n.fm.id.startsWith(ref)) ?? null);
        target = byPrefix.get(ref) ?? null;
      }
      return target ? { title: target.fm.title, color: typeColor(target.fm.type) } : null;
    };
  }, [snapshot]);

  const act = (op: Parameters<typeof rpc>[0], args: unknown[]) => {
    setActionError(null);
    rpc(op, args).catch((err: Error) => setActionError(err.message));
  };

  /**
   * A picked node-menu item, on this mount.
   *
   * The two that need a second question get it in this dropdown — a create
   * form, an archive confirmation — and the canvas's popover asks the very
   * same two in its own. Everything else goes straight to the host, which is
   * the only thing in the app that performs a menu action. A refusal keeps the
   * menu where it is and puts the reason in the panel's error line.
   */
  const pick = async (action: NodeMenuAction) => {
    setActionError(null);
    if (action.kind === 'create-inside') {
      setKebab('create');
      return;
    }
    // Straight through once the question has been answered; the confirmation
    // itself calls back in here with the same action.
    if (action.kind === 'archive' && kebab !== 'confirm-archive') {
      setKebab('confirm-archive');
      return;
    }
    const error = await menu.run(node.fm.id, action);
    setActionError(error);
    if (!error) setKebab('closed');
  };

  const switchMode = (next: PaneMode) => {
    if (readOnly || next === mode) return;
    // Leaving edit flushes through the existing save path before the editor
    // view is destroyed; the buffer is already in the draft store either way.
    const flush = flushForExit(paneRef.current, { kind: 'toggle', mode: next });
    if (flush) void flushDraft(flush);
    setRequestedMode(next);
  };

  const copyId = () => {
    void copyText(node.fm.id).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), COPY_RESET_MS);
    });
  };

  const color = typeColor(node.fm.type);
  const footer = saveLabel(draft.state, mode, readOnly);

  // Sized by the page's split region, not by itself: the panel fills whatever
  // the divider says is the right-hand region. The divider is also the
  // boundary line, so there is no border-l here to double it.
  return (
    <aside className="flex min-w-0 flex-1 flex-col bg-ink-950">
      {/* Header: every control 22px tall, radius 5px, one balanced row. */}
      <div className="flex items-center gap-2.5 border-b border-ink-850 px-3 py-2.5">
        <span
          className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.1em]"
          style={{ color }}
        >
          <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
          {node.fm.type}
        </span>
        {readOnly ? (
          // No mode switch at all: read mode is a frozen node's whole pane.
          <span
            className="ml-auto font-mono text-[10px] uppercase tracking-[0.08em] text-ink-600"
            title={
              machineAuthored
                ? 'app-generated record — read-only'
                : `this ${node.fm.type} is ${node.fm.status} and frozen — changing your mind is a new node with a supersedes edge`
            }
          >
            frozen
          </span>
        ) : (
          <div className="ml-auto flex h-[22px] items-center rounded-[5px] border border-ink-800 bg-ink-900 p-[2px]">
            {(['read', 'edit'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => switchMode(m)}
                aria-pressed={mode === m}
                className={`flex h-full items-center rounded-[3px] px-[9px] text-[11px] ${
                  mode === m ? 'bg-ink-800 text-ink-50' : 'text-ink-500 hover:text-ink-200'
                }`}
              >
                {m === 'read' ? 'Read' : 'Edit'}
              </button>
            ))}
          </div>
        )}
        {/* Borderless, like the kebab and close beside it: this header's
            controls are ink on the pane, not outlined buttons. OUTSIDE the
            kebab's wrapper, though — it is a control about the pane rather
            than about the node, and a click on it has to read as the outside
            click that dismisses an open menu. */}
        <MaximizeButton
          pane="panel"
          maximized={maximized}
          onToggle={onToggleMaximize}
          bordered={false}
        />
        <div ref={kebabRef} className="relative flex items-center gap-0.5">
          <button
            type="button"
            aria-label="node actions"
            onClick={() => setKebab((open) => (open === 'closed' ? 'menu' : 'closed'))}
            className="flex h-[22px] w-[22px] flex-col items-center justify-center gap-[2.5px] rounded-[5px] hover:bg-ink-800"
          >
            <span aria-hidden className="h-[3px] w-[3px] rounded-full bg-ink-400" />
            <span aria-hidden className="h-[3px] w-[3px] rounded-full bg-ink-400" />
            <span aria-hidden className="h-[3px] w-[3px] rounded-full bg-ink-400" />
          </button>
          <button
            type="button"
            aria-label="close panel"
            onClick={onClose}
            className="flex h-[22px] w-[22px] items-center justify-center rounded-[5px] text-[13px] text-ink-500 hover:bg-ink-800 hover:text-ink-50"
          >
            ✕
          </button>
          {kebab !== 'closed' && (
            /* The same 240px box, the same border and ink as the canvas's
               popover — different placement is the only thing this mount is
               allowed to decide. */
            <div className="absolute right-0 top-full z-20 mt-1 w-60 rounded-md border border-ink-700 bg-ink-900 p-2 text-xs shadow-lg">
              {kebab === 'confirm-archive' ? (
                <ConfirmBody
                  question={`Archive “${node.fm.title}”?`}
                  note="There is no delete; archive puts it away without changing what happened to it."
                  confirmLabel="archive"
                  onCancel={() => setKebab('menu')}
                  onConfirm={() => void pick({ kind: 'archive' })}
                />
              ) : kebab === 'create' ? (
                <CreateBody
                  types={menu.createTypes}
                  bornAt={menu.bornAt}
                  onCancel={() => setKebab('menu')}
                  onSubmit={(draft) => {
                    void menu.create(node.fm.id, draft).then((error) => {
                      setActionError(error);
                      if (!error) setKebab('closed');
                    });
                  }}
                />
              ) : (
                <NodeMenuBody
                  items={menu.itemsFor(node.fm.id)}
                  onPick={(action) => void pick(action)}
                  presenceId={node.fm.id}
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Title and meta: fixed, in both modes. */}
      <div className={`flex flex-col px-5.5 pb-3.5 pt-5 ${metaExpanded ? 'gap-3' : 'gap-2.5'}`}>
        {editingTitle && !readOnly ? (
          <input
            autoFocus
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => setEditingTitle(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && titleDraft.trim()) {
                act('setTitle', [node.fm.id, titleDraft.trim()]);
                setEditingTitle(false);
              }
              if (e.key === 'Escape') setEditingTitle(false);
            }}
            className="-mx-0.5 rounded border border-ink-700 bg-ink-850 px-0.5 text-[20px] font-semibold leading-[1.28] tracking-[-0.01em] text-ink-50"
          />
        ) : (
          <h1
            className={`text-[20px] font-semibold leading-[1.28] tracking-[-0.01em] text-ink-50 [text-wrap:pretty] ${
              readOnly ? '' : '-mx-0.5 cursor-text rounded px-0.5 hover:bg-ink-900'
            }`}
            onClick={() => !readOnly && setEditingTitle(true)}
            title={readOnly ? undefined : 'click to rename'}
          >
            {node.fm.title}
          </h1>
        )}

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 font-mono text-[11px] text-ink-500">
          {/* Status: the only editable frontmatter in the pane. Exactly this
              type's declared names, in the order config lists them. Muted and
              caretless on a frozen node — the store refuses the write. */}
          <span className="relative inline-flex">
            <select
              value={node.fm.status}
              disabled={readOnly}
              onChange={(e) => act('setStatus', [node.fm.id, e.target.value])}
              title={
                readOnly ? 'this node refuses edits' : `status — the ${node.fm.type} vocabulary`
              }
              className={`h-[22px] appearance-none rounded-[5px] border font-mono text-[11.5px] ${
                readOnly
                  ? 'border-ink-800 bg-ink-900 px-2 text-ink-400'
                  : 'cursor-pointer border-ink-700 bg-ink-850 pl-2 pr-5 text-ink-50 hover:bg-ink-800'
              }`}
            >
              {statuses.map((status) => (
                <option key={status.name} value={status.name}>
                  {status.declared ? status.name : `${status.name} (not declared)`}
                </option>
              ))}
            </select>
            {!readOnly && (
              <span
                aria-hidden
                className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[8px] leading-none text-ink-500"
              >
                ▾
              </span>
            )}
          </span>
          <span aria-hidden className="text-ink-700">
            ·
          </span>
          <button
            type="button"
            onClick={copyId}
            title={`copy ${node.fm.id}`}
            className="inline-flex cursor-pointer items-center gap-[5px] border-b border-dotted border-ink-600 text-ink-400 hover:text-ink-200"
          >
            {copied ? 'copied' : truncateId(node.fm.id)}
            <span aria-hidden className="text-[10px]">
              ⧉
            </span>
          </button>
          <span aria-hidden className="text-ink-700">
            ·
          </span>
          <span>{relationCountLabel(relationCount(node))}</span>
          {archived && (
            <>
              <span aria-hidden className="text-ink-700">
                ·
              </span>
              <span
                style={{ color: 'var(--color-status-archived)' }}
                title="archived — restore from the ⋮ menu"
              >
                archived
              </span>
            </>
          )}
          <span aria-hidden className="text-ink-700">
            ·
          </span>
          <button
            type="button"
            onClick={() => setMetaExpanded((open) => !open)}
            className={`cursor-pointer border-b border-dotted ${
              metaExpanded ? 'border-ink-400 text-ink-200' : 'border-ink-600 hover:text-ink-200'
            }`}
          >
            details {metaExpanded ? '▴' : '▾'}
          </button>
        </div>

        {/* Expanded on demand, instantly — WKWebView gets no free height
            animation. Everything in the grid is read-only. */}
        {metaExpanded && (
          <div className="grid grid-cols-[64px_1fr] items-baseline gap-x-3.5 gap-y-2.5 rounded-md border border-ink-850 bg-ink-900 px-3.5 py-3">
            {rows.map((row, i) => (
              <Fragment key={`${row.key}:${i}`}>
                <span className="text-[11px] uppercase tracking-[0.06em] text-ink-600">
                  {row.key}
                </span>
                <span className="break-all font-mono text-[12px] leading-[1.5] text-ink-200">
                  {row.values.map((value, j) => (
                    <Fragment key={j}>
                      {j > 0 && ' '}
                      {value.nodeRef ? (
                        <button
                          type="button"
                          onClick={() => onOpen(value.nodeRef!)}
                          title="open this node"
                          className="cursor-pointer hover:[filter:brightness(1.2)]"
                          style={{ color: 'var(--color-type-feature)' }}
                        >
                          {value.text}
                        </button>
                      ) : (
                        value.text
                      )}
                    </Fragment>
                  ))}
                </span>
              </Fragment>
            ))}
          </div>
        )}
      </div>

      {(draft.state === 'error' || draft.state === 'held' || draft.state === 'unknown') && (
        <div className="border-b border-t border-ink-850 px-5.5 py-1.5 text-[11px]" data-draft-state={draft.state}>
          <div style={{ color: 'var(--color-danger)' }}>
            {draft.state === 'unknown'
              ? 'Nobody can yet say whether the last save of this body landed.'
              : draft.state === 'held'
                ? 'These edits can no longer be saved to this node.'
                : 'The last save of this body was rejected.'}
          </div>
          <div className="mt-0.5 text-ink-400">{draft.error}</div>
          {draft.detail && <div className="mt-0.5 font-mono text-ink-600">{draft.detail}</div>}
          {/* A migrated graph's held draft: the reader chooses, and nothing is lost either way. */}
          {reconcilable(draft.hold) && (
            <div className="mt-1 flex items-center gap-3 text-ink-400">
              <button
                onClick={() => void rebaseRemoteDraft(node.fm.id, 'theirs')}
                className="underline decoration-ink-700 hover:text-ink-50"
                title="Show the current text from the service; your text is kept as a recovery copy until you discard it."
              >
                use current text (keep mine as a copy)
              </button>
              <button
                onClick={() => void rebaseRemoteDraft(node.fm.id, 'mine')}
                className="underline decoration-ink-700 hover:text-ink-50"
                title="Send your text over the current text, as a new save against it."
              >
                keep mine (send over current)
              </button>
            </div>
          )}
          <div className="mt-1 flex items-center gap-3 text-ink-400">
            <span>The text below is the unsaved version — copy what you need.</span>
            {draft.state === 'error' && (
              <button
                onClick={() => void flushDraft(node.fm.id)}
                className="ml-auto underline decoration-ink-700 hover:text-ink-50"
              >
                retry
              </button>
            )}
            {(draft.state === 'unknown' || (draft.state === 'held' && draft.hold !== undefined && draft.hold !== null)) && (
              <button
                onClick={() => void reconcileRemoteDraft(node.fm.id)}
                className="ml-auto underline decoration-ink-700 hover:text-ink-50"
                title="Ask for the original save's receipt and compare with the current body. Nothing is resent under a new ID."
              >
                check
              </button>
            )}
            <button
              onClick={() => discardDraft(node.fm.id)}
              className={`${draft.state === 'held' && (draft.hold === undefined || draft.hold === null) ? 'ml-auto ' : ''}underline decoration-ink-700 hover:text-ink-50`}
              title="Drop the unsaved text and show the node body again."
            >
              discard
            </button>
          </div>
        </div>
      )}
      {actionError && (
        <div
          className="border-t border-ink-850 px-5.5 py-1.5 text-[11px]"
          style={{ color: 'var(--color-danger)' }}
        >
          {actionError}
        </div>
      )}

      {/* The one region that scrolls. */}
      {reading ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-5.5 pb-6 pt-0.5">
          {/* A diagram body is an HTML document, not markdown: it renders in
              DiagramView's sandboxed iframe instead of being parsed. Edit mode
              is untouched — either way the body is plain text to the editor. */}
          {node.fm.type === 'diagram' ? (
            <DiagramView source={readSource} />
          ) : (
            // Keyed per node so a section folded in one node is not folded at
            // the same position in the next node opened.
            <MarkdownView
              key={node.fm.id}
              source={readSource}
              onOpenNode={onOpen}
              resolveNode={resolveNode}
              foldKey={foldsKey(node.fm.id)}
            />
          )}
          {/* Under the body, inside the one region that scrolls: the body is
              what the reader came for and the relations are the appendix — and
              a long list of backlinks must scroll with it rather than eat the
              pane's height. Read mode only; edit mode is the raw source and
              nothing else. */}
          <RelationshipsSection groups={relations} onOpen={onOpen} />
        </div>
      ) : (
        <div className="mx-3.5 mb-3.5 min-h-0 flex-1 overflow-hidden rounded-md border border-ink-800 bg-ink-900">
          <BodyEditor
            // Load-bearing: remounting per node keeps each node's doc and undo
            // history to itself. Unsaved text is keyed by node id in the draft
            // store now, so a save can no longer pair node A's text with node
            // B's id — but that is defence in depth, not a reason to drop this.
            key={node.fm.id}
            nodeId={node.fm.id}
            body={node.body}
            bodyVersion={node.bodyVersion}
            readOnly={false}
            autoFocus
          />
        </div>
      )}

      <div className="flex items-center justify-between border-t border-ink-850 px-5.5 py-2.75">
        <span />
        <span className="font-mono text-[10px]" style={{ color: TONE_COLOR[footer.tone] }}>
          {footer.text}
        </span>
      </div>
    </aside>
  );
}
