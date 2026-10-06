import { useEffect, useRef, useSyncExternalStore } from 'react';
import { hasChassis, listenForThisWindow } from '../data/chassis.js';
import { useOrk } from '../data/connection.js';
import { draftScopes, flushAllDrafts, forgetDrafts, legacyBuffers, markCaptured, unsavedIn } from '../editor/drafts.js';
import { captureLegacyDrafts } from '../handover/legacyCapture.js';
import { RemoteGraphBridge } from '../remote/bridge.js';
import { chassisRemoteNative } from '../remote/native.js';
import { flushArrangement } from './arrangement.js';
import { discardPendingSaves, saveState } from './saves.js';
import {
  clearQuitBlocked,
  discardForQuit,
  flushForQuit,
  noteQuitBlocked,
  noteQuitFlushing,
  quitState,
  subscribeQuit,
  type QuitState,
} from './quit.js';

/**
 * The quit that was refused, and the two ways out of it.
 *
 * macOS deallocates the WKWebView on window close and on Cmd-Q without ever
 * dispatching `beforeunload` or `pagehide`, so the page gets no teardown hook of
 * its own. The chassis holds the window instead: it asks here, this saves
 * everything over ordinary RPC — the window is still alive, so it can wait for
 * the daemon to acknowledge — and reports back whether the window may go.
 *
 * When it may not, this is what the reader sees. "Any failure or unresolved
 * conflicting copy keeps the window open with Retry or explicit Quit and
 * discard unsaved changes" (specification `01M21RJYQP`, decision 7): both of
 * those are buttons here, and the difference between them is stated plainly,
 * because one of them destroys text.
 *
 * Mounted inside the connection and above everything else, because the ask
 * arrives whatever page is up — the welcome screen included, where there is
 * nothing to save and the answer is immediate.
 */

/** The chassis's flush ask, as the page reads it: which ask this is. */
type Ask = number;

/** What the page reports back. The chassis's `window::FlushReport`. */
type Report = 'flushed' | 'blocked';

/**
 * The banner as a picture — no chassis, no stores — so what it offers can be
 * pinned by rendering it.
 */
export function QuitNotice({
  state,
  nameOf,
  onRetry,
  onDiscard,
}: {
  state: QuitState;
  /** What to call a repository, or null for one this window cannot name. */
  nameOf: (registration: string | null) => string | null;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  if (state.blockers.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex justify-center p-3">
      <div className="pointer-events-auto max-w-xl rounded border border-ink-700 bg-ink-850 px-3 py-2 text-[11px] shadow-lg">
        <div className="flex items-center gap-2">
          <span className="shrink-0" style={{ color: 'var(--color-danger)' }}>
            not quitting
          </span>
          <span className="text-ink-200">
            {state.blockers.length === 1
              ? 'Something is not saved, so the window stayed open.'
              : `${state.blockers.length} things are not saved, so the window stayed open.`}
          </span>
        </div>
        <ul className="mt-1 space-y-0.5">
          {state.blockers.map((blocker) => {
            const name = nameOf(blocker.registration);
            return (
              <li key={blocker.registration ?? 'arrangement'} className="text-ink-400">
                <span className="text-ink-200">{name ?? 'this window'}</span> — {blocker.reason}
              </li>
            );
          })}
        </ul>
        <div className="mt-1.5 flex items-center gap-2">
          <button
            type="button"
            onClick={onRetry}
            disabled={state.flushing}
            title="Save it all again, and quit if it lands this time."
            className="rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50 disabled:text-ink-500"
          >
            {state.flushing ? 'saving…' : 'Retry'}
          </button>
          <button
            type="button"
            onClick={onDiscard}
            title="Quit anyway. The text listed above is dropped; everything already saved stays saved."
            className="rounded border border-ink-700 px-1.5 py-0.5 hover:text-ink-50"
            style={{ color: 'var(--color-danger)' }}
          >
            Quit and discard
          </button>
        </div>
      </div>
    </div>
  );
}

/** Every store this window's quit reaches, bound once. */
function windowSteps(disconnect: () => Promise<void>, checkoutOf: (registration: string) => string | null) {
  return {
    flushDrafts: async () => {
      await flushAllDrafts();
      // A prepared handover: whatever is still only in this page's memory goes to this device, durably.
      if (hasChassis()) {
        await captureLegacyDrafts({
          bridge: new RemoteGraphBridge(chassisRemoteNative().request),
          buffers: legacyBuffers,
          checkoutOf,
          markCaptured,
          captureId: () => globalThis.crypto.randomUUID(),
        });
      }
    },
    scopes: () => draftScopes(),
    unsavedIn,
    flushView: () => flushArrangement(),
    viewError: () => saveState().error,
    disconnect,
  };
}

/**
 * The responder and the banner, wired.
 *
 * The listener is registered once per window lifetime and answers every ask,
 * including the ones a Retry raises: a Retry goes back through the chassis
 * rather than finishing a quit the chassis already stood down from, so there is
 * one path through this and it is the one Cmd-Q takes.
 */
export function QuitFlush(): React.ReactElement | null {
  const state = useSyncExternalStore(subscribeQuit, quitState, quitState);
  const { rpcOn, repos } = useOrk();
  // The checkout behind each open registration, read at quit time rather than captured at mount.
  const checkouts = useRef(new Map<string, string>());
  checkouts.current = new Map(repos.open.flatMap((entry) => (entry.registration === null ? [] : [[entry.registration, entry.path] as const])));

  useEffect(() => {
    if (!hasChassis()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void (async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      // Scoped to this window: an ask names one window, and a page answering
      // somebody else's would report saves for a window it is not part of.
      const stop = await listenForThisWindow<Ask>('ork:flush-drafts', (generation) => {
        noteQuitFlushing();
        void flushForQuit(
          windowSteps(
            async () => {
              await rpcOn(null, 'session.close');
            },
            (registration) => checkouts.current.get(registration) ?? null,
          ),
        ).then((verdict) => {
          if (verdict.ok) clearQuitBlocked();
          else noteQuitBlocked(verdict.blockers);
          const report: Report = verdict.ok ? 'flushed' : 'blocked';
          // Reported either way. A page that withheld the answer would spend
          // the chassis's whole grace period and then be asked about natively,
          // which is the question this page can answer better itself.
          void invoke('drafts_flushed', { generation, report }).catch(() => {});
        });
      });
      if (disposed) stop();
      else unlisten = stop;
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [rpcOn]);

  const named = new Map(
    repos.open.flatMap((entry) =>
      entry.registration === null ? [] : [[entry.registration, entry.name] as const],
    ),
  );
  return (
    <QuitNotice
      state={state}
      nameOf={(registration) => (registration === null ? null : (named.get(registration) ?? null))}
      onRetry={() => {
        noteQuitFlushing();
        void import('@tauri-apps/api/core').then(({ invoke }) => invoke('quit_window'));
      }}
      onDiscard={() => {
        discardForQuit({ scopes: draftScopes, forgetDrafts, discardPendingSaves });
        clearQuitBlocked();
        void import('@tauri-apps/api/core').then(({ invoke }) => invoke('quit_discarding'));
      }}
    />
  );
}
