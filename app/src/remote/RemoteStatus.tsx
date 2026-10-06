import { useOrk } from '../data/connection.js';
import { useRemotePlane } from '../data/remotePlane.js';
import { selectedRepo } from '../repos/repos.js';
import type { PublicationFacts, RemoteGraphEntry, RemotePlane, TrackedOperation } from './plane.js';
import { availabilityLine, operationLine, publicationLine } from './statusText.js';
import type { StreamStatus } from './stream.js';

export { availabilityLine, operationLine, publicationLine } from './statusText.js';

/**
 * What a direct window says about the migrated graph on screen (`01M44WRMWZ`;
 * specification `01M44SZ5ZZ` §8: "Save surfaces distinguish stale cache, local
 * draft, pending/unknown submission, accepted revision, conflict/recovery text
 * and unsynced/failed publication").
 *
 * One strip under the header, in the existing chrome rather than a new screen.
 * It names, separately:
 *
 * - whether the graph shown is the service's current picture, a **stale
 *   cache** (the chain broke or the connection is down — still shown, never
 *   presented as current), or **unavailable** (access lost, suspended);
 * - every write still **pending** or **unknown**, under its operation ID, with
 *   a Check that asks for its receipt — never a resend;
 * - **publication**: accepted, published and recoverable are three different
 *   facts, reported as the service reports them. They are read with the
 *   read-only `publicationStatus` operation (owner ruling D3) on every new
 *   revision, every 30 seconds while live, and on Refresh; any reader may use
 *   it and it changes nothing. Publish now is the separate write that asks
 *   the service to catch up.
 *
 * Draft states (saved on this device, accepted, conflict, recovery copies)
 * are on the node's own save surface and in the unsaved-drafts banner.
 */

function Tone({ tone, children }: { tone: 'quiet' | 'danger'; children: React.ReactNode }) {
  return (
    <span className="truncate" style={tone === 'danger' ? { color: 'var(--color-danger)' } : undefined}>
      {children}
    </span>
  );
}

export function RemoteStatusStrip({
  entry,
  connection,
  operations,
  publication,
  plane,
}: {
  entry: RemoteGraphEntry;
  connection: StreamStatus | undefined;
  operations: TrackedOperation[];
  publication: PublicationFacts | undefined;
  plane: Pick<RemotePlane, 'reconnect' | 'checkOperation' | 'dismissOperation' | 'requestPublication' | 'refreshPublication'>;
}) {
  const line = availabilityLine(entry, connection);
  const pub = publicationLine(publication);
  const mine = operations.filter((op) => op.key === entry.key && op.state !== 'committed');
  return (
    <div className="flex flex-col gap-0.5 border-b border-ink-800 bg-ink-850 px-3 py-1 text-[11px] text-ink-400" data-remote-status={entry.availability}>
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-ink-200">{entry.name}</span>
        <Tone tone={line.tone}>{line.text}</Tone>
        {(entry.availability === 'stale' || entry.availability === 'closed' || connection?.state === 'offline') && (
          <button
            type="button"
            onClick={() => plane.reconnect()}
            className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
            title="Take a new connection and fresh snapshots now. Nothing local is started."
          >
            Reconnect
          </button>
        )}
      </div>
      {mine.map((op) => (
        <div key={op.operationId} className="flex items-center gap-2" data-operation={op.state}>
          <Tone tone={op.state === 'pending' ? 'quiet' : 'danger'}>{operationLine(op)}</Tone>
          {(op.state === 'unknown' || op.state === 'pending') && (
            <button
              type="button"
              onClick={() => void plane.checkOperation(op.operationId)}
              className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
              title={`Ask the service for the receipt of operation ${op.operationId}. It is never resent under a new ID.`}
            >
              Check
            </button>
          )}
          {op.state === 'rejected' && (
            <button
              type="button"
              onClick={() => plane.dismissOperation(op.operationId)}
              className="ml-auto shrink-0 underline decoration-ink-700 hover:text-ink-50"
            >
              Dismiss
            </button>
          )}
        </div>
      ))}
      <div className="flex items-center gap-2" data-publication={publication === undefined ? 'unchecked' : 'reported'}>
        <Tone tone={pub.tone}>{pub.text}</Tone>
        <button
          type="button"
          onClick={() => void plane.refreshPublication(entry.key)}
          className="ml-auto shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
          title="Read the publication status again. A read only: it requests nothing and changes nothing; read-only keys may use it."
        >
          Refresh
        </button>
        <button
          type="button"
          onClick={() => void plane.requestPublication(entry.key)}
          className="shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50"
          title="Ask the service to publish accepted history now (a durable catch-up request — never a pull, rebase or push from here)."
        >
          Publish now
        </button>
      </div>
    </div>
  );
}

/** The strip for the selected graph of a direct window; nothing in a legacy one. */
export function RemoteStatus() {
  const { direct, repos } = useOrk();
  const { plane } = useRemotePlane();
  if (!direct || plane === null) return null;
  const key = selectedRepo(repos)?.registration ?? null;
  const entry = key === null ? undefined : plane.entry(key);
  if (entry === undefined) return null;
  const connection = plane.connections().find((c) => c.profileId === entry.ref.profileId)?.status;
  return (
    <RemoteStatusStrip
      entry={entry}
      connection={connection}
      operations={plane.operations()}
      publication={plane.publication(entry.key)}
      plane={plane}
    />
  );
}
