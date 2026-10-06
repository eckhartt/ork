import { describe, expect, it } from 'vitest';
import { RemoteGraphBridge, RemoteGraphError, classify } from './bridge.js';

/**
 * The page's classification of a native rejection (`01M44WRMWZ`): the CLI's
 * own outcome is kept; a bridge that failed after a write may have gone out is
 * `unknown` under the operation ID the page chose — never "not applied".
 */

describe('classify', () => {
  it("keeps the CLI's classification, receipt and identities", () => {
    const e = classify(
      { code: 'ORK_BODY_CONFLICT', message: 'moved', outcome: 'rejected', operationId: 'op-0000000000000009', details: { body: 'x' }, receipt: { state: 'rejected' }, generation: 'g', revision: 'r' },
      { operationId: 'op-0000000000000009' },
    );
    expect(e).toMatchObject({ code: 'ORK_BODY_CONFLICT', outcome: 'rejected', operationId: 'op-0000000000000009', details: { body: 'x' }, generation: 'g', revision: 'r' });
    expect(e.receipt).toEqual({ state: 'rejected' });
  });

  it('a bridge failure during a write is unknown under the page’s operation ID', () => {
    const e = classify({ code: 'ORK_REMOTE_BRIDGE', message: 'no answer within 120 s' }, { operationId: 'op-0000000000000001' });
    expect(e).toMatchObject({ outcome: 'unknown', operationId: 'op-0000000000000001' });
  });

  it('a request that never ran is refused, even for a write', () => {
    expect(classify({ code: 'ORK_NO_BUN', message: 'no bun' }, { operationId: 'op-0000000000000001' }).outcome).toBe('refused');
    expect(classify({ code: 'ORK_BAD_REQUEST', message: 'bad' }, { operationId: 'op-0000000000000001' }).outcome).toBe('refused');
  });

  it('a read failure is refused; a thrown Error keeps its words', () => {
    expect(classify({ code: 'ORK_UNAVAILABLE', message: 'down' }, null).outcome).toBe('refused');
    const e = classify(new Error('ipc broke'), { operationId: 'op-0000000000000002' });
    expect(e).toMatchObject({ code: 'ORK_UNKNOWN_OUTCOME', outcome: 'unknown', operationId: 'op-0000000000000002' });
    expect(e.message).toMatch(/ipc broke/);
  });
});

describe('the bridge requests', () => {
  it('name an operation and identities, never a key, a path to a store or a command line', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const bridge = new RemoteGraphBridge(async (r) => {
      seen.push(r);
      return r.op === 'mode' ? { mode: 'direct' } : {};
    });
    const ref = { profileId: 'htpc', serviceId: 'svc_0123456789abcdef', graphId: '01J00000000000000000000001' };
    expect(await bridge.mode()).toBe('direct');
    await bridge.read(ref, 'snapshot');
    await bridge.write(ref, 'setTitle', { operationId: 'op-0000000000000001', expectGeneration: 'g', nodeId: 'N', title: 't', expectVersion: 'v' });
    await bridge.draft(ref, 'N', 'edit', { text: 'x', expectedRevision: 3 });
    expect(seen).toEqual([
      { op: 'mode' },
      { op: 'read', profileId: 'htpc', graphId: ref.graphId, name: 'snapshot', args: {} },
      { op: 'write', profileId: 'htpc', graphId: ref.graphId, name: 'setTitle', args: { operationId: 'op-0000000000000001', expectGeneration: 'g', nodeId: 'N', title: 't', expectVersion: 'v' } },
      { op: 'draft', profileId: 'htpc', key: { serviceId: ref.serviceId, graphId: ref.graphId, nodeId: 'N' }, action: 'edit', text: 'x', expectedRevision: 3 },
    ]);
  });

  it('an unknown mode refuses rather than guessing legacy', async () => {
    const bridge = new RemoteGraphBridge(async () => ({ mode: 'sideways' }));
    await expect(bridge.mode()).rejects.toBeInstanceOf(RemoteGraphError);
  });
});
