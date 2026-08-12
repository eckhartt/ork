import { useNavigate } from '@tanstack/react-router';
import { useOrk } from '../data/connection.js';
import { nodesById, ROOT } from '../data/graph.js';
import { flushDraft, useStrandedDrafts } from './drafts.js';

/**
 * App-level chrome for drafts that could not be saved.
 *
 * By the time a save fails the editor that produced the text is usually gone
 * — the panel was closed, or another node was selected — so the panel is the
 * wrong place to announce it: the badge would hang under whatever node is on
 * screen. This names the node the text belongs to and offers a way back to
 * it. Discarding is deliberately not offered here; that lives in the panel,
 * where the user can see the text they would be throwing away.
 */
export function UnsavedDrafts() {
  const stranded = useStrandedDrafts();
  const { snapshot } = useOrk();
  const navigate = useNavigate();
  if (stranded.length === 0) return null;

  const byId = snapshot ? nodesById(snapshot) : null;
  return (
    <div className="border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px]">
      {stranded.map((draft) => {
        const node = byId?.get(draft.nodeId) ?? null;
        return (
          <div key={draft.nodeId} className="flex items-center gap-2 py-0.5">
            <span style={{ color: 'var(--color-danger)' }}>unsaved edits</span>
            <span className="shrink-0 text-ink-200">{node?.fm.title ?? draft.nodeId}</span>
            <span className="truncate text-ink-400">{draft.error}</span>
            <button
              className="ml-auto shrink-0 underline decoration-ink-700 text-ink-400 hover:text-ink-50"
              onClick={() =>
                void navigate({
                  to: '/n/$nodeId',
                  params: { nodeId: node?.fm.parent ?? ROOT },
                  search: { sel: draft.nodeId },
                })
              }
            >
              open
            </button>
            {draft.state === 'error' && (
              <button
                className="shrink-0 underline decoration-ink-700 text-ink-400 hover:text-ink-50"
                onClick={() => void flushDraft(draft.nodeId)}
              >
                retry
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
