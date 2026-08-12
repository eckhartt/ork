import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useOrk } from '../data/connection.js';
import { nodesById, ROOT } from '../data/graph.js';
import { discardDraft, flushDraft, useStrandedDrafts, type StrandedDraft } from './drafts.js';

/**
 * App-level chrome for drafts that could not be saved.
 *
 * By the time a save fails the editor that produced the text is usually gone
 * — the panel was closed, or another node was selected — so the panel is the
 * wrong place to announce it: the badge would hang under whatever node is on
 * screen. This names the node the text belongs to and offers a way back to
 * it, where the text is visible and can be retried or discarded.
 *
 * When the node itself is gone from the graph that route does not exist: the
 * panel only renders for a node in the snapshot, so opening it would land on
 * an empty canvas and the row would sit in the shell forever with the text
 * unreachable behind it. Those rows carry the text and the discard themselves.
 */
export function UnsavedDrafts() {
  const stranded = useStrandedDrafts();
  const { snapshot } = useOrk();
  const navigate = useNavigate();
  const [copied, setCopied] = useState<string | null>(null);
  if (stranded.length === 0) return null;

  const byId = snapshot ? nodesById(snapshot) : null;
  // Only claims success when the clipboard took it; the text is on screen
  // below either way, so a refusal leaves the user something to select.
  const copy = (draft: StrandedDraft) => {
    void navigator.clipboard
      ?.writeText(draft.text)
      .then(() => setCopied(draft.nodeId))
      .catch(() => setCopied(null));
  };

  return (
    <div className="border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px]">
      {stranded.map((draft) => {
        const node = byId?.get(draft.nodeId) ?? null;
        return (
          <div key={draft.nodeId} className="py-0.5">
            <div className="flex items-center gap-2">
              <span style={{ color: 'var(--color-danger)' }}>unsaved edits</span>
              <span className="shrink-0 text-ink-200">
                {node?.fm.title ?? <span className="font-mono">{draft.nodeId}</span>}
              </span>
              <span className="truncate text-ink-400">{draft.error}</span>
              {node ? (
                <>
                  <button
                    className="ml-auto shrink-0 text-ink-400 underline decoration-ink-700 hover:text-ink-50"
                    onClick={() =>
                      void navigate({
                        to: '/n/$nodeId',
                        params: { nodeId: node.fm.parent ?? ROOT },
                        search: { sel: draft.nodeId },
                      })
                    }
                  >
                    open
                  </button>
                  {draft.state === 'error' && (
                    <button
                      className="shrink-0 text-ink-400 underline decoration-ink-700 hover:text-ink-50"
                      onClick={() => void flushDraft(draft.nodeId)}
                    >
                      retry
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    className="ml-auto shrink-0 text-ink-400 underline decoration-ink-700 hover:text-ink-50"
                    onClick={() => copy(draft)}
                  >
                    {copied === draft.nodeId ? 'copied' : 'copy text'}
                  </button>
                  <button
                    className="shrink-0 text-ink-400 underline decoration-ink-700 hover:text-ink-50"
                    onClick={() => discardDraft(draft.nodeId)}
                    title="Drop this text. There is no node left to save it to."
                  >
                    discard
                  </button>
                </>
              )}
            </div>
            {!node && (
              <div className="mt-0.5 text-ink-400">
                No node with this id is in the graph, so there is nowhere to open. The text is here:
                <pre className="mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap rounded border border-ink-800 bg-ink-900 px-2 py-1 font-mono text-ink-200 select-text">
                  {draft.text}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
