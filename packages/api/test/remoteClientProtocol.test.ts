import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProtectedDatabase, SERVICE_MIGRATIONS, retain } from '@ork/core/managed-state';
import {
  RemoteClient,
  RemoteError,
  bodyVersion,
  canonicalBody,
  validateArgs,
  type GraphSummary,
  type OperationName,
  type Receipt,
  type RemoteFetch,
} from '@ork/core/remote';
import {
  Authorizer,
  AuthorizationGate,
  GraphRefusal,
  KeyStore,
  SERVED_OPERATIONS,
  serviceCapabilities,
  startHttpIngress,
  type AdministratorIdentity,
  type GraphService,
  type HttpIngress,
  type Principal,
} from '../src/index.js';

/**
 * Cross-client protocol fixture (ticket `01M44WRE3T`): the shared
 * RemoteClient against the **real** HTTP ingress — its routing, real named-key
 * authentication over the protected metadata, tier and availability checks,
 * delivery recheck, `serviceCapabilities`, and the `asRefusal`/
 * `refusalEnvelope` mapping — with a scripted GraphService behind it that
 * throws the authority's own `GraphRefusal`s and receipts. What the client
 * sees is exactly what a real service puts on the wire; it must neither
 * translate a conflict away nor turn a held outcome into a definite one.
 *
 * The client is configured with an `https://` origin, as production is; the
 * fixture supplies a test-only transport that carries each request to the
 * loopback listener. Production code has no such option.
 */

const SERVICE = 'svc_fixture_0123456789';
const GRAPH = '01K0000000000000000000000G';
const NODE = '01K0000000000000000000000N';
const CREATED = '01K0000000000000000000000C';
const GEN = 'gen-fixture-000001';
const REV1 = '1'.repeat(40);
const REV2 = '2'.repeat(40);
const ORIGIN = 'https://ork.fixture.test';
const ADMIN: AdministratorIdentity = { uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture' };

let box: string;
let db: ProtectedDatabase;
let keys: KeyStore;
let ingress: HttpIngress;
let rw: string;
let ro: string;
let revokeAtDelivery: string | null = null;
let body = 'first text';
const receipts = new Map<string, Receipt>();
const sentWrites: Array<{ name: string; operationId: string }> = [];
let holdNext = false;

const nodeView = () => ({
  fm: { id: NODE, type: 'feature', title: 'Fixture node', status: 'todo' },
  body: canonicalBody(body),
  bodyVersion: bodyVersion(body),
  versions: { title: 'object-v1:' + '0'.repeat(64) },
});

/** The authority's behaviour, as far as the client can observe it: receipts, replays, refusals. */
const graphs = {
  serves: (name: string) => (SERVED_OPERATIONS as readonly string[]).includes(name),
  async invoke(_principal: Principal, graphId: string, name: OperationName, input: unknown) {
    const args = validateArgs(name, input);
    if (name === 'resolve') return { graphId, generation: GEN, revision: receipts.size > 0 ? REV2 : REV1, result: { node: nodeView() } };
    const operationId = args.operationId as string;
    sentWrites.push({ name, operationId });
    const prior = receipts.get(operationId);
    if (prior !== undefined) return { graphId, generation: GEN, revision: prior.revision, receipt: prior, result: { nodeId: NODE, bodyVersion: bodyVersion(body) } };
    if (args.expectGeneration !== GEN) {
      throw new GraphRefusal('the authority generation has moved', 'ORK_STALE_GENERATION', { currentGeneration: GEN }, reject(operationId, 'ORK_STALE_GENERATION'), { generation: GEN });
    }
    if (holdNext) {
      holdNext = false;
      const held: Receipt = { operationId, graphId, generation: GEN, state: 'unknown', affectedIds: [], errorCode: 'ORK_RECOVERY_REQUIRED' };
      receipts.set(operationId, held);
      throw new GraphRefusal('the outcome of this operation is unknown', 'ORK_RECOVERY_REQUIRED', { reason: 'outcome-unknown' }, held, { generation: GEN });
    }
    if (name === 'setBody') {
      if (args.expectBodyVersion !== bodyVersion(body)) {
        throw new GraphRefusal(
          'the body has changed',
          'ORK_BODY_CONFLICT',
          { nodeId: NODE, body: canonicalBody(body), bodyVersion: bodyVersion(body), expectBodyVersion: args.expectBodyVersion },
          reject(operationId, 'ORK_BODY_CONFLICT'),
          { generation: GEN, revision: REV1 },
        );
      }
      body = args.body as string;
    }
    const committed: Receipt = { operationId, graphId, generation: GEN, state: 'committed', changed: true, affectedIds: [name === 'create' ? CREATED : NODE], revision: REV2 };
    receipts.set(operationId, committed);
    const node = name === 'create' ? { ...nodeView(), fm: { ...nodeView().fm, id: CREATED, title: args.title } } : nodeView();
    return { graphId, generation: GEN, revision: REV2, receipt: committed, result: { nodeId: node.fm.id, bodyVersion: node.bodyVersion, node } };
  },
  receipt(graphId: string, operationId: string) {
    const receipt = receipts.get(operationId);
    if (receipt === undefined) throw new GraphRefusal('no such operation', 'ORK_OPERATION_NOT_FOUND');
    return { graphId, result: { receipt } };
  },
};

function reject(operationId: string, code: string): Receipt {
  const receipt: Receipt = { operationId, graphId: GRAPH, generation: GEN, state: 'rejected', changed: false, affectedIds: [], revision: REV1, errorCode: code };
  receipts.set(operationId, receipt);
  return receipt;
}

/** The test transport: an `https://` request carried to the loopback listener, nothing else changed. */
const toLoopback: RemoteFetch = async (url, init) => {
  if (!url.startsWith(`${ORIGIN}/`)) throw new Error(`the fixture only carries ${ORIGIN}`);
  return fetch(`${ingress.url}${url.slice(ORIGIN.length)}`, init);
};

const client = (key: string, serviceId = SERVICE) => new RemoteClient({ origin: ORIGIN, serviceId, credential: async () => key, fetch: toLoopback });

const op = () => `op-${crypto.randomUUID()}`;

async function refusal(p: Promise<unknown>): Promise<RemoteError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(RemoteError);
    return err as RemoteError;
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-remote-protocol-'));
  mkdirSync(join(box, 'w'), { mode: 0o700 });
  db = ProtectedDatabase.create({ kind: 'service', path: join(box, 'service.db'), witnessDir: retain(join(box, 'w'), 'dir', 'witness'), migrations: SERVICE_MIGRATIONS });
  keys = new KeyStore(db);
  rw = keys.issue(ADMIN, { name: 'cli', tier: 'read-write' }).token;
  ro = keys.issue(ADMIN, { name: 'viewer', tier: 'read' }).token;
  const summary: GraphSummary = { graphId: GRAPH, displayName: 'owner/repo', availability: 'available' };
  const directory = { list: () => [summary], availability: (id: string) => (id === GRAPH ? { available: true } : null) };
  ingress = startHttpIngress({
    serviceId: SERVICE,
    authorizer: new Authorizer(keys, directory, new AuthorizationGate()),
    directory,
    capabilities: serviceCapabilities(SERVICE),
    graphs: graphs as unknown as GraphService,
    beforeRespond: () => {
      if (revokeAtDelivery !== null) {
        keys.revoke(ADMIN, { key: revokeAtDelivery });
        revokeAtDelivery = null;
      }
    },
  });
});

afterAll(async () => {
  await ingress?.stop();
  db?.close();
  await rm(box, { recursive: true, force: true });
});

describe('RemoteClient over the real HTTP ingress', () => {
  it('discovers the service it expects, and refuses one it does not before any graph request', async () => {
    const caps = await client(rw).capabilities();
    expect(caps.serviceId).toBe(SERVICE);
    expect(caps.operations).toEqual([...SERVED_OPERATIONS].sort());
    expect((await client(rw).listGraphs()).graphs).toEqual([{ graphId: GRAPH, displayName: 'owner/repo', availability: 'available' }]);
    const before = sentWrites.length;
    const err = await refusal(client(rw, 'svc_someone_else_000').write(GRAPH, 'setBody', { operationId: op(), expectGeneration: GEN, nodeId: NODE, body: 'x', expectBodyVersion: bodyVersion(body) }));
    expect([err.code, err.outcome]).toEqual(['ORK_SERVICE_MISMATCH', 'refused']);
    expect(sentWrites.length).toBe(before);
  });

  it('refuses an operation the real capabilities do not advertise without sending it', async () => {
    const err = await refusal(client(rw).write(GRAPH, 'setTitle', { operationId: op(), expectGeneration: GEN, nodeId: NODE, title: 'x', expectVersion: 'object-v1:' + '0'.repeat(64) }));
    expect([err.code, err.outcome]).toEqual(['ORK_CAPABILITY_UNSUPPORTED', 'refused']);
    // object-v1 is advertised (force-release compares it); only the unserved operation is missing.
    expect(err.details).toEqual(expect.objectContaining({ missing: { operations: ['setTitle'] } }));
    expect(sentWrites.some((w) => w.name === 'setTitle')).toBe(false);
  });

  it('a wrong key is the service’s own 401, refused on a read', async () => {
    // One character changed — always a different key, whatever the secret's last character was.
    const wrong = `${rw.slice(0, -1)}${rw.endsWith('A') ? 'B' : 'A'}`;
    expect(wrong).not.toBe(rw);
    const err = await refusal(client(wrong).resolve(GRAPH, 'fixture'));
    expect([err.code, err.status, err.outcome]).toEqual(['ORK_UNAUTHENTICATED', 401, 'refused']);
  });

  it('reads a node labelled with its generation and revision, then writes its body with a committed receipt', async () => {
    const c = client(rw);
    const read = await c.resolve(GRAPH, 'fixture');
    expect(read).toMatchObject({ graphId: GRAPH, generation: GEN, result: { node: { fm: { id: NODE }, bodyVersion: bodyVersion(body) } } });
    const id = op();
    const written = await c.write<{ node: { body: string } }>(GRAPH, 'setBody', { operationId: id, expectGeneration: read.generation, nodeId: NODE, body: 'second text', expectBodyVersion: read.result.node.bodyVersion });
    expect(written.receipt).toEqual({ operationId: id, graphId: GRAPH, generation: GEN, state: 'committed', changed: true, affectedIds: [NODE], revision: REV2 });
    expect(written.result.node.body).toBe('second text');
    // The identical request under the same ID is the same outcome, not a second write.
    const again = await c.write(GRAPH, 'setBody', { operationId: id, expectGeneration: GEN, nodeId: NODE, body: 'second text', expectBodyVersion: read.result.node.bodyVersion });
    expect(again.receipt).toEqual(written.receipt);
    expect((await c.operationStatus(GRAPH, id)).result.receipt).toEqual(written.receipt);
  });

  it('a body conflict arrives as ORK_BODY_CONFLICT with the current text and a rejected receipt', async () => {
    const id = op();
    const err = await refusal(client(rw).write(GRAPH, 'setBody', { operationId: id, expectGeneration: GEN, nodeId: NODE, body: 'mine', expectBodyVersion: bodyVersion('stale base') }));
    expect([err.code, err.status, err.outcome]).toEqual(['ORK_BODY_CONFLICT', 409, 'rejected']);
    expect(err.details).toMatchObject({ nodeId: NODE, body: canonicalBody(body), bodyVersion: bodyVersion(body), expectBodyVersion: bodyVersion('stale base') });
    expect(err.receipt).toMatchObject({ operationId: id, state: 'rejected', errorCode: 'ORK_BODY_CONFLICT' });
    expect([err.generation, err.revision]).toEqual([GEN, REV1]);
  });

  it('a stale generation is a rejected write naming the current generation', async () => {
    const err = await refusal(client(rw).write(GRAPH, 'create', { operationId: op(), expectGeneration: 'gen-from-before-restore', type: 'feature', title: 'x' }));
    expect([err.code, err.outcome, err.details.currentGeneration]).toEqual(['ORK_STALE_GENERATION', 'rejected', GEN]);
  });

  it('a held outcome stays unknown with its receipt; the receipt lookup agrees', async () => {
    holdNext = true;
    const id = op();
    const c = client(rw);
    const err = await refusal(c.write(GRAPH, 'create', { operationId: id, expectGeneration: GEN, type: 'feature', title: 'held' }));
    expect([err.code, err.status, err.outcome, err.operationId]).toEqual(['ORK_RECOVERY_REQUIRED', 503, 'unknown', id]);
    expect(err.receipt).toMatchObject({ operationId: id, state: 'unknown' });
    expect((await c.operationStatus(GRAPH, id)).result.receipt.state).toBe('unknown');
  });

  it('a key revoked while the write ran gets no answer, and the client calls that unknown', async () => {
    const victim = keys.issue(ADMIN, { name: 'doomed', tier: 'read-write' }).token;
    const c = client(victim);
    await c.capabilities();
    const id = op();
    revokeAtDelivery = 'doomed';
    const err = await refusal(c.write(GRAPH, 'create', { operationId: id, expectGeneration: GEN, type: 'feature', title: 'during revocation' }));
    expect([err.code, err.outcome, err.operationId]).toEqual(['ORK_UNAUTHENTICATED', 'unknown', id]);
    // The write did commit; a currently authorized reader can see so.
    expect((await client(rw).operationStatus(GRAPH, id)).result.receipt.state).toBe('committed');
  });

  it('a read-only key cannot write, and a missing receipt is reported as such', async () => {
    const id = op();
    const err = await refusal(client(ro).write(GRAPH, 'create', { operationId: id, expectGeneration: GEN, type: 'feature', title: 'x' }));
    expect([err.code, err.status]).toEqual(['ORK_SCOPE_DENIED', 403]);
    expect(sentWrites.some((w) => w.operationId === id)).toBe(false);
    expect((await refusal(client(ro).operationStatus(GRAPH, id))).code).toBe('ORK_OPERATION_NOT_FOUND');
  });

  it('an unknown graph is the service’s refusal, not a guess', async () => {
    const err = await refusal(client(rw).resolve('01K00000000000000000000ZZZ', 'x'));
    expect([err.code, err.status, err.outcome]).toEqual(['ORK_GRAPH_NOT_FOUND', 404, 'refused']);
  });
});
