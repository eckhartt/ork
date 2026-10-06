import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useOrk } from '../data/connection.js';
import { nodesById, ROOT } from '../data/graph.js';
import {
  discardDraft,
  discardRecovery,
  flushDraft,
  reconcileRemoteDraft,
  useStrandedDrafts,
  type StrandedDraft,
} from './drafts.js';

/**
 * App-level chrome for text that is not on disk and will not get there on its
 * own.
 *
 * By the time a save fails the editor that produced the text is usually gone
 * — the panel was closed, another node was selected, another repository is on
 * screen — so the panel is the wrong place to announce it: the badge would
 * hang under whatever node is showing. This names the node the text belongs
 * to and offers a way back to it.
 *
 * Two shapes of row, and the difference is what the reader can do about them:
 *
 *   * a **draft** row is text the app is still willing to save. It failed, the
 *     text is still in the editor, and Retry means something.
 *   * a **recovery** row is text reconciliation displaced (`01M21W87H9`): the
 *     node shows somebody else's edit now, the editor shows *that*, and the
 *     text that lost lives only here. It is shown in full for the same reason
 *     a deleted node's draft is — there is nowhere else to read it — and it
 *     goes away only when the reader says so.
 *
 * Copy and Discard are on every row. "Copy leaves recovery text available;
 * Discard explicitly removes it" (specification `01M21RJYQP`, decision 5), so
 * copying is never a resolution: the row stays until it is discarded, and an
 * unresolved row keeps its repository, and this window, from closing.
 */

/** What one row can be asked to do. Everything is injected so this renders. */
export interface DraftRowActions {
  /** Navigate to the node the text belongs to, where there is one. */
  onOpen: (draft: StrandedDraft) => void;
  /** Send it again — draft rows only, and only where waiting could help. */
  onRetry: (draft: StrandedDraft) => void;
  /** Put it on the clipboard. Never removes it. */
  onCopy: (draft: StrandedDraft) => void;
  /** The explicit removal, and the only thing that drops the text. */
  onDiscard: (draft: StrandedDraft) => void;
}

const Action = ({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title?: string;
  children: string;
}) => (
  <button
    type="button"
    title={title}
    className="shrink-0 text-ink-400 underline decoration-ink-700 hover:text-ink-50"
    onClick={onClick}
  >
    {children}
  </button>
);

/**
 * The banner as a picture of a list — no connection, no draft store, no router
 * — so what it offers for each kind of row can be pinned by rendering it.
 */
export function DraftsBannerView({
  rows,
  titleOf,
  copiedKey,
  actions,
}: {
  rows: readonly StrandedDraft[];
  /** The node's title, or null when it is not in the graph on screen. */
  titleOf: (draft: StrandedDraft) => string | null;
  /** The row whose text is on the clipboard, so Copy can say it worked. */
  copiedKey: string | null;
  actions: DraftRowActions;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px]">
      {rows.map((draft) => {
        const title = titleOf(draft);
        const recovery = draft.kind === 'recovery';
        // The text is shown here when it is not on screen anywhere else: a
        // recovery copy never is, and a draft for a node that has left the
        // graph has no panel to open.
        const showText = recovery || title === null;
        return (
          <div key={draft.key} className="py-0.5">
            <div className="flex items-center gap-2">
              <span style={{ color: recovery ? 'var(--color-warning)' : 'var(--color-danger)' }}>
                {recovery ? 'recovered text' : 'unsaved edits'}
              </span>
              <span className="shrink-0 text-ink-200">
                {title ?? <span className="font-mono">{draft.nodeId}</span>}
              </span>
              <span className="truncate text-ink-400">{draft.error}</span>
              <span className="ml-auto flex shrink-0 items-center gap-2">
                {title !== null && <Action onClick={() => actions.onOpen(draft)}>open</Action>}
                {!recovery && (draft.state === 'error' || draft.state === 'unknown') && (
                  <Action onClick={() => actions.onRetry(draft)}>{draft.state === 'unknown' ? 'check' : 'retry'}</Action>
                )}
                <Action
                  onClick={() => actions.onCopy(draft)}
                  title="Put this text on the clipboard. It stays here either way."
                >
                  {copiedKey === draft.key ? 'copied' : 'copy text'}
                </Action>
                <Action
                  onClick={() => actions.onDiscard(draft)}
                  title={
                    recovery
                      ? 'Drop this text. The node keeps the edit that replaced it.'
                      : 'Drop this text. There is nothing left to save it to.'
                  }
                >
                  discard
                </Action>
              </span>
            </div>
            {showText && (
              <div className="mt-0.5 text-ink-400">
                {recovery
                  ? 'The node shows the other edit now. This is what you wrote:'
                  : 'No node with this id is in the graph, so there is nowhere to open. The text is here:'}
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

/**
 * The banner, wired: the rows from the draft store, the graph on screen for
 * titles, and the router for the way back to the node.
 */
export function UnsavedDrafts() {
  const stranded = useStrandedDrafts();
  const { snapshot } = useOrk();
  const navigate = useNavigate();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const byId = snapshot ? nodesById(snapshot) : null;
  return (
    <DraftsBannerView
      rows={stranded}
      titleOf={(draft) => byId?.get(draft.nodeId)?.fm.title ?? null}
      copiedKey={copiedKey}
      actions={{
        onOpen: (draft) => {
          const node = byId?.get(draft.nodeId);
          if (!node) return;
          void navigate({
            to: '/n/$nodeId',
            params: { nodeId: node.fm.parent ?? ROOT },
            search: { sel: draft.nodeId },
          });
        },
        // Through the registration the text was typed in, never the selected
        // one: a retry that followed the selection would send one repository's
        // text to another repository's node of the same id.
        // An uncertain save is settled by its receipt, never resent under a new ID.
        onRetry: (draft) =>
          void (draft.state === 'unknown' ? reconcileRemoteDraft(draft.nodeId, draft.scope) : flushDraft(draft.nodeId, draft.scope)),
        // Only claims success when the clipboard took it; the text is still
        // here either way, which is the whole point of Copy resolving nothing.
        onCopy: (draft) => {
          void navigator.clipboard
            ?.writeText(draft.text)
            .then(() => setCopiedKey(draft.key))
            .catch(() => setCopiedKey(null));
        },
        // This row's copy and no other: a node displaced twice holds two.
        onDiscard: (draft) =>
          draft.kind === 'recovery'
            ? discardRecovery(draft.nodeId, draft.scope, draft.recoveryId ?? undefined)
            : discardDraft(draft.nodeId, draft.scope),
      }}
    />
  );
}
