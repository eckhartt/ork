import type { PublicationFacts, RemoteGraphEntry, TrackedOperation } from './plane.js';
import type { StreamStatus } from './stream.js';

/**
 * What the remote status strip says, as pure functions of the plane's state
 * (`01M44WRMWZ`), so the words are pinned without a window: stale cache and
 * unavailable are never worded as current, an uncertain write is named by its
 * operation ID, and accepted, published and recoverable stay three facts.
 */

export const short = (rev: unknown): string => (typeof rev === 'string' ? rev.slice(0, 10) : 'none');

/** Publication states that mean the history is not, or not yet, on GitHub. */
export const PUBLICATION_TROUBLE = new Set(['blocked', 'paused', 'retrying', 'unavailable', 'unknown']);

export function availabilityLine(entry: RemoteGraphEntry, connection: StreamStatus | undefined): {
  text: string;
  tone: 'quiet' | 'danger';
} {
  switch (entry.availability) {
    case 'live':
      return { text: `live · revision ${short(entry.revision)}`, tone: 'quiet' };
    case 'loading':
      return connection?.state === 'offline'
        ? { text: `not loaded — ${connection.reason}`, tone: 'danger' }
        : { text: 'loading from the service…', tone: 'quiet' };
    case 'stale':
      return {
        text: `stale cache (revision ${short(entry.revision)}) — ${entry.reason ?? 'the connection dropped'}`,
        tone: 'danger',
      };
    case 'closed':
      return { text: `unavailable — ${entry.reason ?? 'the service ended this graph’s updates'}${entry.code ? ` (${entry.code})` : ''}`, tone: 'danger' };
  }
}

export function operationLine(op: TrackedOperation): string {
  const what = `${op.operation} ${op.operationId.slice(0, 8)}…`;
  switch (op.state) {
    case 'pending':
      return `${what} pending`;
    case 'unknown':
      return `${what} outcome unknown${op.message ? ` — ${op.message}` : ''}`;
    case 'rejected':
      return `${what} not applied${op.code ? ` (${op.code})` : ''}`;
    case 'committed':
      return `${what} accepted${op.receipt?.revision ? ` at ${short(op.receipt.revision)}` : ''}`;
  }
}

export function publicationLine(facts: PublicationFacts | undefined): { text: string; tone: 'quiet' | 'danger' } {
  if (facts === undefined) return { text: 'publication status not read yet', tone: 'quiet' };
  if (facts.error !== null) return { text: `publication status unavailable — ${facts.error}`, tone: 'danger' };
  const p = facts.publication;
  const r = facts.recovery;
  const pState = typeof p.state === 'string' ? p.state : 'unknown';
  const rState = typeof r.state === 'string' ? r.state : 'unknown';
  const why = typeof p.reason === 'string' ? ` (${p.reason})` : '';
  const stale = facts.refreshError === null ? '' : ` — last known; not refreshed: ${facts.refreshError}`;
  return {
    text:
      `accepted ${short(facts.acceptedRevision)} · published ${short(p.publishedRevision)} ${pState}${why}` +
      ` · recoverable ${rState}${stale}`,
    tone: PUBLICATION_TROUBLE.has(pState) || facts.refreshError !== null ? 'danger' : 'quiet',
  };
}
