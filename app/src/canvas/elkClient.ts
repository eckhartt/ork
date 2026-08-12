import type { ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { ElkRequest, ElkResult } from './elk.worker.js';
import type { XY } from './geometry.js';

/**
 * One worker for the app, created on first use. Requests carry a sequence
 * number because a graph broadcast can land mid-layout and start another.
 */
let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, (result: ElkResult) => void>();

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('./elk.worker.ts', import.meta.url), { type: 'module' });
  created.onmessage = (event: MessageEvent<ElkResult>) => {
    const settle = pending.get(event.data.seq);
    if (!settle) return;
    pending.delete(event.data.seq);
    settle(event.data);
  };
  worker = created;
  return created;
}

export function computeLayout(graph: ElkNode): Promise<Map<string, XY>> {
  return new Promise((resolve, reject) => {
    let instance: Worker;
    try {
      instance = ensureWorker();
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    seq += 1;
    const request: ElkRequest = { seq, graph };
    pending.set(seq, (result) => {
      if (result.error) reject(new Error(result.error));
      else resolve(new Map(Object.entries(result.positions ?? {})));
    });
    instance.postMessage(request);
  });
}
