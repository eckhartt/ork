/**
 * The service connection is gone, and the way back without a terminal.
 *
 * It hangs in the graph chrome rather than replacing it: the snapshot on screen
 * is still the last one the service sent, and a dropped socket is not a reason
 * to take it away from the person reading it. Nothing here navigates — the
 * graph stays put under the banner until the connection comes back or the owner
 * goes somewhere themselves.
 *
 * There is one button and it is Reconnect. There used to be two: a "Relaunch
 * daemon" that asked the chassis to respawn this window's own daemon, and a
 * Reconnect for a service somebody had stopped on purpose. The first went with
 * the per-window daemon (specification `01M21RJYQP`, decision 2) — an
 * unexplained drop is retried automatically, on the ladder, and there is
 * nothing for a button to add to that; an *explained* one is suppressed until
 * the user asks, and asking is this. So Reconnect is both the ordinary "try now
 * rather than in five seconds" and the one thing that clears a suppression.
 */

/** The banner, drawn. Split from the ask the way `LaunchFrame` is split from
 *  the gate: what it looks like in every state can be pinned without a
 *  connection, and without a click. */
export function OfflineNotice({
  error,
  onReconnect = null,
  stopped = null,
}: {
  error: string | null;
  /** Explicit Reconnect, from the connection. Only this clears a suppression. */
  onReconnect?: (() => void) | null;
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
        {stopped === null ? 'service offline' : 'service stopped'}
      </span>
      {/* The connection's own reason where it has one. A socket that simply
          dropped gives none, and what the reader needs then is what the graph
          under this line still is. */}
      <span className="truncate text-ink-400">
        {stopped ?? error ?? 'the connection dropped — this is the last graph it sent'}
      </span>
      {onReconnect && (
        <button
          type="button"
          onClick={onReconnect}
          title={
            stopped === null
              ? 'Try the ork service again now, rather than waiting for the next attempt.'
              : 'Reconnect to the ork service. Nothing restarts it until you ask.'
          }
          className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
        >
          Reconnect
        </button>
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
  onReconnect?: (() => void) | null;
}) {
  return <OfflineNotice error={error} stopped={stopped} onReconnect={onReconnect} />;
}
