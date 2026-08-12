import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { collectPositions } from './autoLayout.js';
import type { XY } from './geometry.js';

/**
 * Layout runs here and nowhere else: ELK on a graph this size is tens of
 * milliseconds of straight-line work, and the spike was unambiguous that the
 * main thread has no frames to spare in WKWebView.
 */
const elk = new ELK();

export interface ElkRequest {
  seq: number;
  graph: ElkNode;
}

export interface ElkResult {
  seq: number;
  positions?: Record<string, XY>;
  error?: string;
}

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ElkRequest>) => void) | null;
  postMessage: (message: ElkResult) => void;
};

ctx.onmessage = (event) => {
  const { seq, graph } = event.data;
  elk
    .layout(graph)
    .then((laid) => ctx.postMessage({ seq, positions: collectPositions(laid) }))
    .catch((err: unknown) => {
      ctx.postMessage({ seq, error: err instanceof Error ? err.message : String(err) });
    });
};
