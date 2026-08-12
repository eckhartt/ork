import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';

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
  positions?: Record<string, { x: number; y: number }>;
  error?: string;
}

/** Positions come back relative to the parent — already the storage model. */
function collect(node: ElkNode, into: Record<string, { x: number; y: number }>): void {
  for (const child of node.children ?? []) {
    into[child.id] = { x: Math.round(child.x ?? 0), y: Math.round(child.y ?? 0) };
    collect(child, into);
  }
}

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ElkRequest>) => void) | null;
  postMessage: (message: ElkResult) => void;
};

ctx.onmessage = (event) => {
  const { seq, graph } = event.data;
  elk
    .layout(graph)
    .then((laid) => {
      const positions: Record<string, { x: number; y: number }> = {};
      collect(laid, positions);
      ctx.postMessage({ seq, positions });
    })
    .catch((err: unknown) => {
      ctx.postMessage({ seq, error: err instanceof Error ? err.message : String(err) });
    });
};
