/**
 * The intentional-stop marker, as the page reads it.
 *
 * Before the page reconnects to a service that went away, it asks the chassis
 * what happened to it — and the chassis asks the native service host, which
 * reads the home's diagnostics with no SQLite, no Git and no live daemon
 * (specification `01M21RJYQP`, decision 2). If the stop was intentional, or if
 * the marker cannot be read at all, the page stops retrying and waits for an
 * explicit Reconnect. Only Reconnect clears that.
 *
 * Why a durable number rather than an event: the notification can be lost —
 * the socket is dropping, which is how the page learned anything was wrong —
 * so "did somebody stop this on purpose?" has to be answerable from a value
 * that outlives both the service and the message.
 */

/** What the chassis answers with. Mirrors `ServiceMarker` in `main.rs`. */
export interface ServiceMarker {
  /** Could the diagnostics be read at all? False suppresses on its own. */
  readable: boolean;
  /** What the host observed: `ready`, `draining`, `stopped`, `unknown`, … */
  state: string;
  home: string;
  /** The intentional-stop sequence, where one has ever been recorded. */
  sequence: number | null;
  kind: string | null;
  reason: string | null;
  /** Is automatic restart refused until an explicit Reconnect? */
  suppressed: boolean;
  /** Why it could not be read, where it could not. */
  note: string | null;
}

/** Whether there is a chassis to ask. Browser dev has none. */
const hasChassis = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * Ask the chassis. Null where there is no chassis, or where the ask itself
 * failed — a browser dev page has no service to be suppressed about, and
 * nothing here may turn an IPC error into a refusal to reconnect.
 */
export async function readServiceMarker(): Promise<ServiceMarker | null> {
  if (!hasChassis()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<ServiceMarker>('service_marker');
  } catch {
    return null;
  }
}

/** Explicit Reconnect: clear the suppression and adopt the current sequence. */
export async function reconnectService(): Promise<ServiceMarker | null> {
  if (!hasChassis()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<ServiceMarker>('service_reconnect');
  } catch {
    return null;
  }
}

/**
 * What to tell the reader, given a marker that suppressed the retry. Pure, so
 * every wording is pinned by a test without a chassis.
 */
export function suppressionNotice(marker: ServiceMarker): string {
  if (!marker.readable) {
    return (
      "the ork service's diagnostics could not be read, so this window will not restart it " +
      `on its own${marker.note === null ? '' : ` (${marker.note})`} — Reconnect to try anyway`
    );
  }
  if (marker.kind === 'startup-failure') {
    return (
      `the ork service could not finish starting${marker.reason === null ? '' : `: ${marker.reason}`}` +
      ' — it will not be restarted automatically'
    );
  }
  const how = marker.kind === 'force' ? 'force-stopped' : 'stopped';
  return `the ork service was ${how} on purpose (intentional stop #${marker.sequence ?? '?'}) — it stays stopped until you reconnect`;
}
