import ELK, { type ELK as ElkApi, type ElkNode } from 'elkjs/lib/elk-api.js';
import ElkWorker from 'elkjs/lib/elk-worker.min.js?worker';
import { collectPositions } from './autoLayout.js';
import type { XY } from './geometry.js';

/**
 * Layout runs in ELK's own worker — the one elkjs ships — driven from here by
 * `elk-api`, which does nothing but pass messages. The spike was unambiguous
 * that the main thread has no frames to spare in WKWebView, and this keeps the
 * 1.5 MB engine out of the app bundle as well.
 *
 * The obvious-looking alternative, importing `elk.bundled.js` inside a worker
 * of our own, cannot work: `elk-worker.min.js` decides at load time that a
 * context with no `document` *is* the ELK worker, claims `self.onmessage` for
 * itself, and skips exporting the in-process worker class that `new ELK()`
 * then needs. Constructing it inside a worker throws, and the layout promise
 * never settles.
 */
let elk: ElkApi | null = null;

function ensureElk(): ElkApi {
  elk ??= new ELK({ workerFactory: () => new ElkWorker() });
  return elk;
}

export async function computeLayout(graph: ElkNode): Promise<Map<string, XY>> {
  const laid = await ensureElk().layout(graph);
  return new Map(Object.entries(collectPositions(laid as ElkNode)));
}
