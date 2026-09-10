import { useSyncExternalStore } from 'react';
import { retrySaves, saveState, subscribeSaves, type SaveState } from './saves.js';

/**
 * The arrangement could not be saved, and the way to try again.
 *
 * "Show a visible state-save error on failed persistence, retain pending state
 * in memory, and offer Retry" (specification `01M21RJYQP`, decision 6). All
 * three of those are here: the line is the visible error, the pending payload
 * is still in `saves.ts` and Retry sends it.
 *
 * A line in the chrome rather than a dialog, deliberately. What failed is a
 * viewport, a divider or a tab list; the graph on screen is unaffected and the
 * reader can go on working. What they must not be allowed to believe is that
 * it was stored — so it says so, and it stays until it lands.
 *
 * There is no automatic retry behind it. A loop against a service that is down
 * spends a battery to tell the reader nothing, and every save that is still
 * waiting goes out on the next successful one anyway.
 */

export function SaveNotice({
  state,
  onRetry = null,
}: {
  state: SaveState;
  onRetry?: (() => void) | null;
}) {
  if (state.error === null) return null;
  return (
    <div className="flex items-center gap-2 border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px]">
      <span className="shrink-0" style={{ color: 'var(--color-danger)' }}>
        arrangement not saved
      </span>
      <span className="truncate text-ink-400">{state.error}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          title="Send this window’s unsaved tabs, panes and preferences again."
          className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
        >
          Retry
        </button>
      )}
    </div>
  );
}

/** The banner, wired to the module-scope queue every save goes through. */
export function SaveBanner() {
  const state = useSyncExternalStore(subscribeSaves, saveState, saveState);
  return <SaveNotice state={state} onRetry={() => void retrySaves()} />;
}
