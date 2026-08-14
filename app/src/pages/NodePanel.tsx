import { useEffect, useState } from 'react';
import type { NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { isFrozen, statusOptionsFor } from '../data/taxonomy.js';
import { BodyEditor } from '../editor/BodyEditor.js';
import { discardDraft, flushDraft, useDraftStatus, type SaveState } from '../editor/drafts.js';

const SAVE_BADGE: Record<SaveState, string | null> = {
  clean: null,
  dirty: '· unsaved',
  saving: '· saving…',
  saved: '· saved',
  error: '· save failed',
  held: '· unsaved · not saveable',
};

/**
 * Detail pane. The body is a real editor; frontmatter renders as chrome and
 * is mutated only through the API — raw YAML is never offered for editing.
 */
export function NodePanel({
  node,
  onClose,
  onOpen,
}: {
  node: NodeSnapshot;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const { rpc, info } = useOrk();
  // Keyed by node id, so the badge always describes the node in the header —
  // a save reported by an editor this panel has already switched away from
  // updates that node's status, not this one's.
  const draft = useDraftStatus(node.fm.id);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.fm.title);

  useEffect(() => {
    setActionError(null);
    setEditingTitle(false);
    setTitleDraft(node.fm.title);
  }, [node.fm.id, node.fm.title]);

  const config = info?.config ?? null;
  const rule = config?.types[node.fm.type];
  // Both from the live config, never from a status word written here: which
  // names this type offers, and whether it has stopped at one of them.
  const statuses = statusOptionsFor(node, config);
  const frozen = isFrozen(node, config);
  const machineAuthored = rule?.humanAuthored === false;
  const readOnly = frozen || machineAuthored;
  const archived = node.derived.archived;

  const act = (op: Parameters<typeof rpc>[0], args: unknown[]) => {
    setActionError(null);
    rpc(op, args).catch((err: Error) => setActionError(err.message));
  };

  // Sized by the page's split region, not by itself: the panel fills whatever
  // the divider says is the right-hand region. The divider is also the
  // boundary line, so there is no border-l here to double it.
  return (
    <aside className="flex min-w-0 flex-1 flex-col bg-ink-900">
      <div className="flex items-start gap-2 border-b border-ink-800 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-ink-400">
            <span>{node.fm.type}</span>
            {/* Exactly this type's declared names, in the order config lists
                them. Disabled rather than hidden on a frozen node: the store
                refuses the write, and a picker that silently did nothing would
                be a worse way to learn that than one that says it is shut. */}
            <select
              value={node.fm.status}
              disabled={readOnly}
              onChange={(e) => act('setStatus', [node.fm.id, e.target.value])}
              className="rounded border border-ink-700 bg-ink-850 px-1 py-0.5 text-[10px] text-ink-200 disabled:opacity-50"
              title={
                readOnly ? 'this node refuses edits' : `status — the ${node.fm.type} vocabulary`
              }
            >
              {statuses.map((status) => (
                <option key={status.name} value={status.name}>
                  {status.declared ? status.name : `${status.name} (not declared)`}
                </option>
              ))}
            </select>
            {archived && <span title="archived — restore to bring it back">📦 archived</span>}
            {node.derived.blocked && <span style={{ color: 'var(--color-danger)' }}>⛔ blocked</span>}
            {node.derived.superseded && <span>↯ superseded</span>}
            {SAVE_BADGE[draft.state] && (
              <span
                className="ml-auto normal-case"
                style={{
                  color:
                    draft.state === 'error' || draft.state === 'held'
                      ? 'var(--color-danger)'
                      : 'var(--color-ink-400)',
                }}
              >
                {SAVE_BADGE[draft.state]}
              </span>
            )}
          </div>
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
              className="mt-0.5 w-full rounded border border-ink-700 bg-ink-850 px-1.5 py-0.5 text-sm text-ink-50"
            />
          ) : (
            <div
              className={`text-sm text-ink-50 ${readOnly ? '' : 'cursor-text hover:bg-ink-850'} rounded px-0.5 -mx-0.5`}
              onClick={() => !readOnly && setEditingTitle(true)}
              title={readOnly ? undefined : 'click to rename'}
            >
              {node.fm.title}
            </div>
          )}
        </div>
        <button onClick={onClose} className="rounded px-1.5 text-ink-400 hover:bg-ink-800">
          ✕
        </button>
      </div>

      {frozen && (
        <div className="border-b border-ink-800 bg-ink-850 px-3 py-1.5 text-[11px] text-ink-400">
          {/* The type and the word this repo actually uses, because the rule
              fires at any terminal category now: a `moot` decision is as shut
              as a `ruled` one, and a banner naming neither would be describing
              a vocabulary that no longer exists. */}
          This {node.fm.type} is {node.fm.status} and frozen. Changing your mind is a new node
          with a supersedes edge.
        </div>
      )}
      {machineAuthored && (
        <div className="border-b border-ink-800 bg-ink-850 px-3 py-1.5 text-[11px] text-ink-400">
          Session records are app-generated and read-only.
        </div>
      )}
      {(draft.state === 'error' || draft.state === 'held') && (
        <div className="border-b border-ink-800 px-3 py-1.5 text-[11px]">
          <div style={{ color: 'var(--color-danger)' }}>
            {draft.state === 'held'
              ? 'These edits can no longer be saved to this node.'
              : 'The last save of this body was rejected.'}
          </div>
          <div className="mt-0.5 text-ink-400">{draft.error}</div>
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
            <button
              onClick={() => discardDraft(node.fm.id)}
              className={`${draft.state === 'error' ? '' : 'ml-auto '}underline decoration-ink-700 hover:text-ink-50`}
              title="Drop the unsaved text and show the node body again."
            >
              discard
            </button>
          </div>
        </div>
      )}
      {actionError && (
        <div className="border-b border-ink-800 px-3 py-1.5 text-[11px]" style={{ color: 'var(--color-danger)' }}>
          {actionError}
        </div>
      )}

      <dl className="space-y-1 border-b border-ink-800 px-3 py-2 text-xs text-ink-200">
        <div className="flex gap-2">
          <dt className="w-14 shrink-0 text-ink-400">id</dt>
          <dd className="truncate font-mono text-[11px]">{node.fm.id}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-14 shrink-0 text-ink-400">file</dt>
          <dd className="truncate font-mono text-[11px]">{node.file}</dd>
        </div>
        {Object.entries(node.fm.bindings ?? {}).map(([key, value]) => (
          <div key={key} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">{key}</dt>
            <dd>{String(value)}</dd>
          </div>
        ))}
        {(node.fm.edges ?? []).map((edge) => (
          <div key={`${edge.type}:${edge.to}`} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">{edge.type}</dt>
            <dd>
              <button
                className="font-mono text-[11px] underline decoration-ink-700 hover:text-ink-50"
                onClick={() => onOpen(edge.to)}
              >
                {edge.to.slice(0, 10).toLowerCase()}…
              </button>
            </dd>
          </div>
        ))}
        {Object.entries(node.fm.meta ?? {}).map(([key, value]) => (
          <div key={key} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">meta.{key}</dt>
            <dd>{JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>

      <div className="min-h-0 flex-1">
        <BodyEditor
          // Load-bearing: remounting per node keeps each node's doc and undo
          // history to itself. Unsaved text is keyed by node id in the draft
          // store now, so a save can no longer pair node A's text with node
          // B's id — but that is defence in depth, not a reason to drop this.
          key={node.fm.id}
          nodeId={node.fm.id}
          body={node.body}
          readOnly={readOnly}
        />
      </div>

      {/* One control, both directions, keyed on the flag rather than on a
          status word — archiving stopped being a verdict about the work and
          became a question about whether you want to see it. Offered on a
          frozen node too: the archived flag is the one edit a frozen node
          still accepts, in both directions, and the status beside it is
          untouched either way. */}
      <div className="border-t border-ink-800 px-3 py-1.5">
        {archived ? (
          <button
            onClick={() => act('restore', [node.fm.id])}
            className="text-[11px] text-ink-400 hover:text-ink-50"
            title="Bring it back into view. Its status is whatever it already was."
          >
            restore node
          </button>
        ) : (
          <button
            onClick={() => act('archive', [node.fm.id])}
            className="text-[11px] text-ink-400 hover:text-ink-50"
            title="There is no delete; archive puts it away without changing what happened to it."
          >
            archive node
          </button>
        )}
      </div>
    </aside>
  );
}
