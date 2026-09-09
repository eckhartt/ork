import { useState } from 'react';

/**
 * The daemon is gone, and the way back without a terminal.
 *
 * It hangs in the graph chrome rather than replacing it: the snapshot on
 * screen is still the last one the daemon sent, and a dropped socket is not a
 * reason to take it away from the person reading it. Nothing here navigates —
 * the graph stays put under the banner until the relaunch lands or the owner
 * goes somewhere themselves.
 *
 * The relaunch is the chassis's `relaunch_daemon`, which respawns the current
 * repo and reloads this document once the new daemon says hello; a relaunch
 * that fails settles the launch state as `failed`, which is the welcome page
 * with the failure in its error zone. So neither outcome is drawn here: this
 * banner only ever gets as far as asking.
 */

/** What a refused relaunch says. A Tauri command rejects with whatever its
 *  Rust side returned — a plain string here, not an Error — and the chassis's
 *  own words are the only ones that know why. */
export function refusalText(err: unknown): string {
  if (typeof err === 'string') return err;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : 'the relaunch was refused';
}

/** Dynamic import for the reason connection.tsx's is: `@tauri-apps/api` may be
 *  loaded only behind the `__TAURI_INTERNALS__` guard. */
async function relaunchDaemon(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('relaunch_daemon');
}

/** The banner, drawn. Split from the ask the way `LaunchFrame` is split from
 *  the gate: what it looks like in every state can be pinned without a
 *  chassis, and without a click. */
export function OfflineNotice({
  error,
  onRelaunch = null,
  pending = false,
  refusal = null,
  stopped = null,
}: {
  error: string | null;
  /** The ask, or null where there is no chassis to ask. */
  onRelaunch?: (() => void) | null;
  pending?: boolean;
  refusal?: string | null;
  /**
   * The service was stopped on purpose — or its marker could not be read — so
   * this window has stopped trying and says so. The wording is the marker's,
   * from `suppressionNotice`; nothing about it is decided here.
   */
  stopped?: string | null;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px]">
      <span className="shrink-0" style={{ color: 'var(--color-danger)' }}>
        {stopped === null ? 'daemon offline' : 'service stopped'}
      </span>
      {/* The connection's own reason where it has one. A socket that simply
          dropped gives none, and what the reader needs then is what the graph
          under this line still is. */}
      <span className="truncate text-ink-400">
        {stopped ?? error ?? 'the connection dropped — this is the last graph it sent'}
      </span>
      {onRelaunch && (
        <>
          {refusal && (
            <span className="truncate" style={{ color: 'var(--color-danger)' }}>
              {refusal}
            </span>
          )}
          <button
            type="button"
            disabled={pending}
            onClick={onRelaunch}
            title={
              stopped === null
                ? 'Start the daemon for this repo again. The window reloads when it comes up.'
                : 'Reconnect to the ork service. Nothing restarts it until you ask.'
            }
            className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50 disabled:opacity-40"
          >
            {stopped === null ? 'Relaunch daemon' : 'Reconnect'}
          </button>
        </>
      )}
    </div>
  );
}

export function OfflineBanner({
  error,
  stopped = null,
  onReconnect = null,
}: {
  error: string | null;
  /** Why this window stopped retrying, where it did. */
  stopped?: string | null;
  /** Explicit Reconnect, from the connection. Only this clears a suppression. */
  onReconnect?: (() => void) | null;
}) {
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // Browser dev has no chassis and no daemon of its own to respawn — same
  // probe as connection.tsx, because it is the same question.
  const chassis = '__TAURI_INTERNALS__' in window;

  const relaunch = () => {
    // A suppressed window is a different ask: the service was stopped on
    // purpose, so the button is Reconnect and it clears the suppression before
    // anything reconnects. That is the whole of "only Reconnect clears their
    // suppression" (specification `01M21RJYQP`, decision 2) — nothing else in
    // this window may.
    if (stopped !== null && onReconnect !== null) {
      setRefusal(null);
      onReconnect();
      return;
    }
    // Disabled from the click rather than from the launch state: an open in
    // flight is the one thing `relaunch_daemon` refuses, and the states that
    // end one — a hello, or a failure — both replace this document. Nothing
    // re-enables the button on the way out, and nothing needs to.
    setPending(true);
    setRefusal(null);
    void relaunchDaemon().catch((err: unknown) => {
      setPending(false);
      setRefusal(refusalText(err));
    });
  };

  return (
    <OfflineNotice
      error={error}
      stopped={stopped}
      // A suppressed window offers Reconnect even with no chassis to relaunch
      // through, because Reconnect is the connection's own action.
      onRelaunch={chassis || stopped !== null ? relaunch : null}
      pending={pending}
      refusal={refusal}
    />
  );
}
