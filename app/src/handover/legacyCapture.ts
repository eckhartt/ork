import type { LegacyBuffer } from '../editor/drafts.js';
import type { RemoteGraphBridge } from '../remote/bridge.js';

/**
 * The old window's half of the stopped-service handover (specification
 * `01M44SZ5ZZ` §8): "Flush current in-memory drafts through the new
 * persistence interface before closing the old application; do not assume
 * copying its database captures them."
 *
 * A legacy window's drafts exist only in this page's memory. When the device
 * is prepared for a handover (`ork handover prepare-drafts`), the quit asks
 * the bridge — the CLI's `remote-graph bridge`, through the chassis — to
 * write every buffer still holding work to ClientPersistence, one durable
 * record per checkout and node, and waits for each write to answer. A buffer
 * is marked captured only on that answer; one that could not be written stays
 * unsaved, so the quit is refused exactly as it would be without a handover.
 *
 * Nothing here talks to the daemon or the network, and a device that was not
 * prepared — or whose bridge cannot say — quits exactly as before.
 */

export interface CaptureDeps {
  bridge: Pick<RemoteGraphBridge, 'handover' | 'captureDraft'>;
  buffers: () => LegacyBuffer[];
  /** The checkout a registration names in this window, or null. */
  checkoutOf: (registration: string) => string | null;
  markCaptured: (scope: string, nodeId: string, signature: string) => void;
  captureId: () => string;
}

export interface CaptureReport {
  prepared: boolean;
  captured: number;
  failed: Array<{ scope: string; nodeId: string; reason: string }>;
}

export async function captureLegacyDrafts(deps: CaptureDeps): Promise<CaptureReport> {
  // Nothing held in memory, nothing to ask: an ordinary quit spawns no bridge process.
  if (deps.buffers().length === 0) return { prepared: false, captured: 0, failed: [] };
  let prepared = false;
  try {
    prepared = (await deps.bridge.handover()).captureDrafts;
  } catch {
    // Not knowable: quit as before. Unsaved legacy text still blocks the quit by the old rules.
    return { prepared: false, captured: 0, failed: [] };
  }
  if (!prepared) return { prepared: false, captured: 0, failed: [] };
  const report: CaptureReport = { prepared: true, captured: 0, failed: [] };
  const captureId = deps.captureId();
  for (const buffer of deps.buffers()) {
    const checkout = deps.checkoutOf(buffer.scope);
    if (checkout === null) {
      report.failed.push({ scope: buffer.scope, nodeId: buffer.nodeId, reason: 'this window cannot name the checkout the draft belongs to' });
      continue;
    }
    try {
      await deps.bridge.captureDraft({
        checkout,
        registration: buffer.scope,
        nodeId: buffer.nodeId,
        text: buffer.text,
        base: buffer.base,
        recoveries: buffer.recoveries,
        status: buffer.status,
        captureId,
      });
      deps.markCaptured(buffer.scope, buffer.nodeId, buffer.signature);
      report.captured += 1;
    } catch (err) {
      report.failed.push({ scope: buffer.scope, nodeId: buffer.nodeId, reason: (err as Error).message });
    }
  }
  return report;
}
