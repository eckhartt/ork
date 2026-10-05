import {
  readGraphRef,
  type ClientPersistence,
} from '@ork/core/client-persistence';

/**
 * The desktop chassis's native bridge to ClientPersistence (`01M44WRCFC`).
 *
 * The chassis cannot load the store itself — it is Rust, and the store is
 * this TypeScript, which is the one implementation of the format, the lock
 * and the validators — so each webview request runs as one
 * `ork device-state bridge` process: one JSON request on stdin, one JSON
 * line on stdout, exit 0 or 1. No daemon is involved at any point.
 *
 * The operations are an explicit allowlist. The webview names one of four
 * store operations and its arguments; it never names a command line, a path
 * or a home — the home is the one the chassis process itself runs under.
 */

export const DEVICE_BRIDGE_OPS = ['readState', 'patchState', 'readView', 'writeView'] as const;
export type DeviceBridgeOp = (typeof DEVICE_BRIDGE_OPS)[number];

export type DeviceBridgeAnswer =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

const refuse = (code: string, message: string): DeviceBridgeAnswer => ({ ok: false, error: { code, message } });

/** Answer one request against `store`. Total: every failure is an answer, never a throw. */
export function answerBridgeRequest(store: ClientPersistence, text: string): DeviceBridgeAnswer {
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    return refuse('ORK_BAD_REQUEST', 'the bridge request is not JSON');
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return refuse('ORK_BAD_REQUEST', 'the bridge request is not an object');
  }
  const { op, ...args } = request as Record<string, unknown>;
  if (typeof op !== 'string' || !(DEVICE_BRIDGE_OPS as readonly string[]).includes(op)) {
    return refuse('ORK_BAD_REQUEST', `'${String(op)}' is not a device-state bridge operation`);
  }
  const allowed: Record<DeviceBridgeOp, string[]> = {
    readState: [],
    patchState: ['patch'],
    readView: ['ref'],
    writeView: ['ref', 'patch'],
  };
  for (const key of Object.keys(args)) {
    if (!allowed[op as DeviceBridgeOp].includes(key)) {
      return refuse('ORK_BAD_REQUEST', `'${key}' is not an argument of ${op}`);
    }
  }
  const ref = () => {
    const checked = readGraphRef(args.ref);
    if ('error' in checked) throw Object.assign(new Error(checked.error), { code: 'ORK_DEVICE_STATE_BAD_PATCH' });
    return checked;
  };
  try {
    switch (op as DeviceBridgeOp) {
      case 'readState': {
        const read = store.readState();
        if (!read.ok) return refuse(read.code, read.reason);
        return { ok: true, result: read.state };
      }
      case 'patchState':
        return { ok: true, result: store.patchState(args.patch) };
      case 'readView': {
        const read = store.readView(ref());
        return { ok: true, result: { view: read.view, refusal: read.refusal, revision: read.revision } };
      }
      case 'writeView': {
        const written = store.writeView(ref(), args.patch);
        return { ok: true, result: { view: written.view, refusal: written.refusal, revision: written.revision } };
      }
    }
  } catch (err) {
    return refuse((err as { code?: string }).code ?? 'ORK_ERROR', (err as Error).message);
  }
}
