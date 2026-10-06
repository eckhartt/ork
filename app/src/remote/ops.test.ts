import { describe, expect, it } from 'vitest';
import {
  archivedVersion,
  bindingKeyVersion,
  edgeMembershipVersion,
  metaKeyVersion,
  nodeVersions,
} from '@ork/core/remote';
import { bodyVersion, type GraphSnapshot, type NodeFrontmatter, type NodeSnapshot } from '@ork/core/types';
import { RemoteGraphBridge, RemoteGraphError } from './bridge.js';
import { remoteCall, type OpsContext, type WriteEvent } from './ops.js';

/**
 * The existing vocabulary over the shared operations (`01M44WRMWZ`): every
 * write names the versions of the node *on screen*, the generation on screen
 * and a fresh operation ID; nothing is reread to force a write through, and
 * nothing falls back.
 */

const REF = { profileId: 'htpc', serviceId: 'svc_0123456789abcdef', graphId: '01J0000000000000000000000A' };
const GEN = 'g'.repeat(64);
const A = '01J000000000000000000000AA';
const B = '01J000000000000000000000BB';

function node(id: string, fm: Partial<NodeFrontmatter> = {}): NodeSnapshot & { versions: ReturnType<typeof nodeVersions> } {
  const front = { id, type: 'feature', title: `title ${id}`, status: 'todo', ...fm } as NodeFrontmatter;
  return {
    fm: front,
    body: '',
    bodyVersion: bodyVersion(''),
    file: `nodes/${id}-x.md`,
    derived: { category: 'todo', archived: false, blocked: false, blockers: [], superseded: false, supersededBy: [], lastActivity: null },
    versions: nodeVersions(front),
  };
}

interface Sent {
  request: Record<string, unknown>;
}

function harness(snapshot: GraphSnapshot | null, answer: (request: Record<string, unknown>) => unknown = defaultAnswer) {
  const sent: Sent[] = [];
  const events: WriteEvent[] = [];
  let n = 0;
  const bridge = new RemoteGraphBridge(async (request) => {
    sent.push({ request });
    return answer(request);
  });
  const ctx: OpsContext = {
    ref: REF,
    bridge,
    checkout: '/work/plans',
    generation: () => (snapshot === null ? null : GEN),
    snapshot: () => snapshot,
    newOperationId: () => `op-${String((n += 1)).padStart(16, '0')}`,
    onWrite: (e) => events.push(e),
  };
  return { ctx, sent, events };
}

function defaultAnswer(request: Record<string, unknown>): unknown {
  if (request.op === 'write') {
    const args = request.args as Record<string, unknown>;
    return {
      result: { nodeId: args.nodeId, node: node(String(args.nodeId ?? 'NEW0000000000000000000000Z'), {}) },
      receipt: { operationId: args.operationId, graphId: REF.graphId, generation: GEN, state: 'committed', changed: true, affectedIds: [], revision: 'r'.repeat(40) },
      graphId: REF.graphId,
      generation: GEN,
      revision: 'r'.repeat(40),
    };
  }
  return { result: {}, graphId: REF.graphId, generation: GEN, revision: 'r'.repeat(40) };
}

const graph = (...nodes: NodeSnapshot[]): GraphSnapshot => ({ nodes, problems: [] });

describe('a field write names what the reader saw', () => {
  const a = node(A, { parent: B, edges: [{ type: 'blocks', to: B }], bindings: { pr: 7 }, meta: { hitl: 'yes' } });
  const shown = graph(a, node(B));

  it.each([
    ['setTitle', [A, 'New'], { title: 'New', expectVersion: a.versions.title }],
    ['setStatus', [A, 'active'], { status: 'active', expectVersion: a.versions.statusType }],
    ['setParent', [A, null], { parent: null, expectVersion: a.versions.parent }],
    ['retype', [A, 'bug'], { type: 'bug', expectVersion: a.versions.statusType, expectFrontmatterVersion: a.versions.frontmatter }],
    ['archive', [A], { expectVersion: archivedVersion(a.fm) }],
    ['restore', [A], { expectVersion: archivedVersion(a.fm) }],
    ['addEdge', [A, { type: 'relates', to: B }], { edgeType: 'relates', to: B, expectVersion: edgeMembershipVersion(a.fm, 'relates', B) }],
    ['removeEdge', [A, { type: 'blocks', to: B }], { edgeType: 'blocks', to: B, expectVersion: edgeMembershipVersion(a.fm, 'blocks', B) }],
    ['setBindings', [A, { pr: null, branch: 'x' }], { patch: { pr: null, branch: 'x' }, expectVersions: { pr: bindingKeyVersion(a.fm, 'pr'), branch: bindingKeyVersion(a.fm, 'branch') } }],
    ['setMeta', [A, { hitl: null, ticket: 'b' }], { patch: { hitl: null, ticket: 'b' }, expectVersions: { hitl: metaKeyVersion(a.fm, 'hitl'), ticket: metaKeyVersion(a.fm, 'ticket') } }],
    ['forceRelease', [A], { expectClaimVersion: a.versions.claim }],
  ] as const)('%s', async (op, args, expected) => {
    const { ctx, sent, events } = harness(shown);
    await remoteCall(ctx, op, [...args]);
    expect(sent).toHaveLength(1);
    const request = sent[0]!.request;
    expect(request).toMatchObject({ op: 'write', profileId: 'htpc', graphId: REF.graphId, name: op });
    expect(request.args).toEqual({ operationId: 'op-0000000000000001', expectGeneration: GEN, nodeId: A, ...expected });
    expect(events.map((e) => e.kind)).toEqual(['sent', 'committed']);
  });

  it('every write is a new operation ID; none is reused', async () => {
    const { ctx, sent } = harness(shown);
    await remoteCall(ctx, 'setTitle', [A, 'one']);
    await remoteCall(ctx, 'setTitle', [A, 'two']);
    const ids = sent.map((s) => (s.request.args as Record<string, unknown>).operationId);
    expect(new Set(ids).size).toBe(2);
  });

  it('a node not on screen is not written against blind, and nothing is read to fill the gap', async () => {
    const { ctx, sent } = harness(graph(node(B)));
    await expect(remoteCall(ctx, 'setTitle', [A, 'x'])).rejects.toMatchObject({ code: 'ORK_NOT_FOUND', outcome: 'refused' });
    expect(sent).toEqual([]);
  });

  it('before the graph has loaded, nothing is sent', async () => {
    const { ctx, sent } = harness(null);
    await expect(remoteCall(ctx, 'create', [{ type: 'feature', title: 't' }])).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    expect(sent).toEqual([]);
  });

  it('create sends only what was asked, stamped', async () => {
    const { ctx, sent } = harness(shown);
    const made = (await remoteCall(ctx, 'create', [{ type: 'feature', title: 'Child', parent: A }])) as NodeSnapshot;
    expect(sent[0]!.request.args).toEqual({ operationId: 'op-0000000000000001', expectGeneration: GEN, type: 'feature', title: 'Child', parent: A });
    expect(made.fm.id).toBeTruthy();
  });
});

describe('what this vocabulary will not do for a migrated graph', () => {
  it('a bare body save refuses: text goes through the durable draft saver', async () => {
    const { ctx, sent } = harness(graph(node(A)));
    await expect(remoteCall(ctx, 'setBody', [A, 'x', bodyVersion('')])).rejects.toMatchObject({ code: 'ORK_BAD_REQUEST' });
    expect(sent).toEqual([]);
  });

  it('an unknown op refuses and names that nothing local started', async () => {
    const { ctx } = harness(graph(node(A)));
    await expect(remoteCall(ctx, 'tethers' as never, [])).rejects.toThrow(/no local service was started/);
  });
});

describe('outcomes stay what the service said', () => {
  it('a lost answer is unknown under the ID the page chose, and the event says so', async () => {
    const { ctx, events } = harness(graph(node(A)), (request) => {
      if (request.op === 'write') throw { code: 'ORK_REMOTE_BRIDGE', message: 'no answer within 120 s; the outcome is unknown' };
      return defaultAnswer(request);
    });
    const err = (await remoteCall(ctx, 'setTitle', [A, 'x']).catch((e) => e)) as RemoteGraphError;
    expect(err).toBeInstanceOf(RemoteGraphError);
    expect(err.outcome).toBe('unknown');
    expect(err.operationId).toBe('op-0000000000000001');
    expect(events.at(-1)).toMatchObject({ kind: 'failed', operationId: 'op-0000000000000001' });
  });

  it("a conflict keeps the service's code, details and outcome", async () => {
    const { ctx } = harness(graph(node(A)), (request) => {
      if (request.op === 'write') {
        throw { code: 'ORK_OBJECT_CONFLICT', message: 'moved', outcome: 'rejected', operationId: 'op-0000000000000001', details: { field: 'title' } };
      }
      return defaultAnswer(request);
    });
    await expect(remoteCall(ctx, 'setTitle', [A, 'x'])).rejects.toMatchObject({ code: 'ORK_OBJECT_CONFLICT', outcome: 'rejected', details: { field: 'title' } });
  });

  it('info is the configuration with no server path; the checkout is the only local fact', async () => {
    const { ctx } = harness(graph(node(A)), () => ({ result: { config: { edgeTypes: ['relates'], types: {} } }, graphId: REF.graphId, generation: GEN, revision: 'r'.repeat(40) }));
    expect(await remoteCall(ctx, 'info', [])).toEqual({ repoRoot: '/work/plans', dataDir: '', branch: 'orchestrator', config: { edgeTypes: ['relates'], types: {} } });
  });
});
