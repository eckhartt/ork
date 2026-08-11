import { useEffect, useState } from 'react';
import type { NodeSnapshot, NodeStatus } from '@ork/core';
import { useOrk } from '../data/connection.js';
import { BodyEditor, type SaveState } from '../editor/BodyEditor.js';

const STATUSES: NodeStatus[] = ['idea', 'active', 'done', 'archived'];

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
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.fm.title);

  useEffect(() => {
    setActionError(null);
    setEditingTitle(false);
    setTitleDraft(node.fm.title);
  }, [node.fm.id, node.fm.title]);

  const rule = info?.config.types[node.fm.type];
  const frozen = !!rule?.freezeAtDone && node.fm.status === 'done';
  const machineAuthored = rule?.humanAuthored === false;
  const readOnly = frozen || machineAuthored;

  const act = (op: Parameters<typeof rpc>[0], args: unknown[]) => {
    setActionError(null);
    rpc(op, args).catch((err: Error) => setActionError(err.message));
  };

  return (
    <aside className="flex w-[26rem] flex-col border-l border-ink-800 bg-ink-900">
      <div className="flex items-start gap-2 border-b border-ink-800 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-ink-400">
            <span>{node.fm.type}</span>
            <select
              value={node.fm.status}
              onChange={(e) => act('setStatus', [node.fm.id, e.target.value])}
              className="rounded border border-ink-700 bg-ink-850 px-1 py-0.5 text-[10px] text-ink-200"
            >
              {STATUSES.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>
            {node.derived.blocked && <span style={{ color: 'var(--color-danger)' }}>⛔ blocked</span>}
            {node.derived.superseded && <span>↯ superseded</span>}
            {saveState !== 'clean' && (
              <span className="ml-auto normal-case text-ink-400">
                {saveState === 'dirty' ? '· unsaved' : saveState === 'saving' ? '· saving…' : saveState === 'saved' ? '· saved' : '· save failed'}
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
          Done decisions are frozen. Changing your mind is a new decision with a supersedes edge.
        </div>
      )}
      {machineAuthored && (
        <div className="border-b border-ink-800 bg-ink-850 px-3 py-1.5 text-[11px] text-ink-400">
          Session records are app-generated and read-only.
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
          // The key is load-bearing: it remounts the editor per node, so the
          // unmount flush saves the old node's text to the old node. Without
          // it, React reuses the instance and the flush pairs the old text
          // with the new node's onSave, overwriting the new node's body.
          key={node.fm.id}
          nodeId={node.fm.id}
          body={node.body}
          readOnly={readOnly}
          onSave={(body) => rpc('setBody', [node.fm.id, body]).then(() => {})}
          onState={setSaveState}
        />
      </div>

      {node.fm.status !== 'archived' && (
        <div className="border-t border-ink-800 px-3 py-1.5">
          <button
            onClick={() => act('archive', [node.fm.id])}
            className="text-[11px] text-ink-400 hover:text-ink-50"
            title="There is no delete; archive is the only removal."
          >
            archive node
          </button>
        </div>
      )}
    </aside>
  );
}
