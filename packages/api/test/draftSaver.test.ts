import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import {
  DraftSaver,
  makeBase,
  openClientPersistence,
  openDraftStore,
  type DraftKey,
} from '@ork/core/client-persistence';
import { initializeManagedService, ProtectedDatabase, SERVICE_MIGRATIONS, retain } from '@ork/core/managed-state';
import {
  RemoteClient,
  bodyVersion,
  canonicalBody,
  validateArgs,
  type GraphSummary,
  type OperationName,
  type Receipt,
  type RemoteFetch,
} from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import {
  Authorizer,
  AuthorizationGate,
  GraphRefusal,
  KeyStore,
  serviceCapabilities,
  startApiService,
  startHttpIngress,
  type AdministratorIdentity,
  type ApiService,
  type GraphService,
  type HttpIngress,
  type IssuedKey,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The reusable draft saver (`01M44WRFQP`) against the service's real wire.
 *
 * Part one runs everywhere: the shared RemoteClient and the file-backed
 * draft store against the **real** HTTP ingress — real named-key
 * authentication over protected metadata, availability and suspension, and
 * the real refusal/receipt envelopes — with a scripted graph behind it. The
 * saver must see conflicts, stale generations, suspension, revocation and
 * lost replies exactly as the service puts them on the wire, and must keep
 * the text through all of them.
 *
 * Part two is the real managed service — protected SQLite, the native
 * supervised runner and Git — and is gated, like the other real-service
 * suites, on Linux with `ORK_MANAGED_TEST_GIT` and a built service host.
 */

const SERVICE = 'svc_fixture_0123456789';
const GRAPH = '01K0000000000000000000000G';
const NODE = '01K0000000000000000000000N';
const GEN = 'gen-fixture-000001';
const ORIGIN = 'https://ork.fixture.test';
const ADMIN: AdministratorIdentity = { uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture' };

let box: string;
let db: ProtectedDatabase;
let keys: KeyStore;
let ingress: HttpIngress;

const graph = {
  body: 'first text',
  generation: GEN,
  revision: 1,
  suspended: false,
  receipts: new Map<string, Receipt>(),
  writes: [] as Array<{ operationId: string; args: Record<string, unknown> }>,
};

const rev = () => graph.revision.toString(16).padStart(40, '0');

const graphs = {
  serves: (name: string) => ['capabilities', 'listGraphs', 'operationStatus', 'resolve', 'body', 'create', 'setBody'].includes(name),
  async invoke(_principal: unknown, graphId: string, name: OperationName, input: unknown) {
    const args = validateArgs(name, input);
    const at = { graphId, generation: graph.generation, revision: rev() };
    if (name === 'body') {
      if (args.nodeId !== NODE) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND', {}, undefined, { generation: graph.generation });
      return { ...at, result: { nodeId: NODE, body: canonicalBody(graph.body), bodyVersion: bodyVersion(graph.body), versions: {} } };
    }
    if (name !== 'setBody') throw new GraphRefusal('unsupported here', 'ORK_CAPABILITY_UNSUPPORTED');
    const operationId = args.operationId as string;
    graph.writes.push({ operationId, args });
    const prior = graph.receipts.get(operationId);
    if (prior !== undefined) return { ...at, receipt: prior, result: { nodeId: NODE, bodyVersion: bodyVersion(graph.body) } };
    const reject = (code: 'ORK_STALE_GENERATION' | 'ORK_BODY_CONFLICT', details: Record<string, unknown>): never => {
      const receipt: Receipt = { operationId, graphId, generation: graph.generation, state: 'rejected', changed: false, affectedIds: [], revision: rev(), errorCode: code };
      graph.receipts.set(operationId, receipt);
      throw new GraphRefusal(code, code, details, receipt, { generation: graph.generation, revision: rev() });
    };
    if (args.expectGeneration !== graph.generation) reject('ORK_STALE_GENERATION', { currentGeneration: graph.generation });
    if (args.expectBodyVersion !== bodyVersion(graph.body)) {
      reject('ORK_BODY_CONFLICT', { nodeId: NODE, body: canonicalBody(graph.body), bodyVersion: bodyVersion(graph.body), expectBodyVersion: args.expectBodyVersion });
    }
    graph.body = canonicalBody(args.body as string);
    graph.revision += 1;
    const receipt: Receipt = { operationId, graphId, generation: graph.generation, state: 'committed', changed: true, affectedIds: [NODE], revision: rev() };
    graph.receipts.set(operationId, receipt);
    return { ...at, revision: rev(), receipt, result: { nodeId: NODE, bodyVersion: bodyVersion(graph.body) } };
  },
  receipt(graphId: string, operationId: string) {
    const receipt = graph.receipts.get(operationId);
    if (receipt === undefined) throw new GraphRefusal('no such operation', 'ORK_OPERATION_NOT_FOUND');
    return { graphId, result: { receipt } };
  },
};

/** The loopback carrier, with switches: unreachable, or deliver and then lose the reply. */
const wire = { offline: false, loseNextReply: false };
const carry =
  (target: () => string): RemoteFetch =>
  async (url, init) => {
    const origin = ORIGIN;
    if (!url.startsWith(`${origin}/`)) throw new Error(`the fixture only carries ${origin}`);
    if (wire.offline) throw new TypeError('fetch failed: connect ECONNREFUSED (fixture)');
    const response = await fetch(`${target()}${url.slice(origin.length)}`, init);
    if (init.method === 'POST' && wire.loseNextReply) {
      wire.loseNextReply = false;
      await response.text();
      throw new TypeError('fetch failed: socket hang up (fixture)');
    }
    return response;
  };

const KEY: DraftKey = { serviceId: SERVICE, graphId: GRAPH, nodeId: NODE };
let deviceRoot: string;
let n = 0;

function saverWith(token: string): DraftSaver {
  const client = new RemoteClient({ origin: ORIGIN, serviceId: SERVICE, credential: async () => token, fetch: carry(() => ingress.url) });
  return new DraftSaver({ store: openDraftStore(openClientPersistence(deviceRoot)), transport: client, key: KEY });
}

async function based(saver: DraftSaver): Promise<void> {
  saver.recordBase(makeBase(graph.generation, graph.body));
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-draft-saver-'));
  mkdirSync(join(box, 'w'), { mode: 0o700 });
  db = ProtectedDatabase.create({ kind: 'service', path: join(box, 'service.db'), witnessDir: retain(join(box, 'w'), 'dir', 'witness'), migrations: SERVICE_MIGRATIONS });
  keys = new KeyStore(db);
  const summary = (): GraphSummary =>
    graph.suspended ? { graphId: GRAPH, displayName: 'owner/repo', availability: 'unavailable', reason: 'suspended' } : { graphId: GRAPH, displayName: 'owner/repo', availability: 'available' };
  const directory = {
    list: () => [summary()],
    availability: (id: string) => (id !== GRAPH ? null : graph.suspended ? { available: false, reason: 'suspended' } : { available: true }),
  };
  ingress = startHttpIngress({
    serviceId: SERVICE,
    authorizer: new Authorizer(keys, directory, new AuthorizationGate()),
    directory,
    capabilities: serviceCapabilities(SERVICE),
    graphs: graphs as unknown as GraphService,
  });
});

afterAll(async () => {
  await ingress?.stop();
  db?.close();
  await rm(box, { recursive: true, force: true });
});

beforeEach(() => {
  deviceRoot = join(box, `device-${(n += 1)}`);
  Object.assign(graph, { body: 'first text', generation: GEN, revision: 1, suspended: false, receipts: new Map(), writes: [] });
  Object.assign(wire, { offline: false, loseNextReply: false });
});

describe('the draft saver over the real HTTP ingress', () => {
  it('local while unreachable, accepted once connected — one write, under the recorded base', async () => {
    const token = keys.issue(ADMIN, { name: `w${n}`, tier: 'read-write' }).token;
    const saver = saverWith(token);
    await based(saver);
    wire.offline = true;
    saver.edit('typed offline', saver.view().revision);
    expect(await saver.submit()).toMatchObject({ outcome: 'local', reason: 'offline' });
    expect(await saver.reconcile()).toMatchObject({ outcome: 'local', reason: 'offline' });
    expect(graph.writes).toEqual([]);
    wire.offline = false;
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'accepted', receipt: { state: 'committed', changed: true } });
    expect(graph.writes).toHaveLength(1);
    expect(graph.writes[0]!.args).toMatchObject({ expectGeneration: GEN, expectBodyVersion: bodyVersion('first text'), body: 'typed offline' });
    expect(saver.view().status).toBe('accepted');
  });

  it('a lost reply is unknown; reconnect settles it by its original receipt with no second write', async () => {
    const saver = saverWith(keys.issue(ADMIN, { name: `w${n}`, tier: 'read-write' }).token);
    await based(saver);
    saver.edit('committed in the dark', saver.view().revision);
    wire.loseNextReply = true;
    const lost = await saver.submit();
    expect(lost.outcome).toBe('unknown');
    expect(graph.body).toBe('committed in the dark');
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(graph.writes).toHaveLength(1);
    expect(saver.view().record).toMatchObject({ inFlight: null, pending: null, acceptedLocalRevision: 1 });
  });

  it("the service's conflict keeps the text as recovery beside the current body", async () => {
    const saver = saverWith(keys.issue(ADMIN, { name: `w${n}`, tier: 'read-write' }).token);
    await based(saver);
    saver.edit('mine', saver.view().revision);
    graph.body = 'theirs';
    const outcome = await saver.submit();
    expect(outcome).toMatchObject({ outcome: 'conflict', hold: { code: 'ORK_BODY_CONFLICT', current: { body: 'theirs', bodyVersion: bodyVersion('theirs'), generation: GEN } } });
    const record = saver.view().record!;
    expect(record.pending?.text).toBe('mine');
    expect(record.recoveries).toMatchObject([{ reason: 'conflict', text: 'mine', displacedBy: { bodyVersion: bodyVersion('theirs') } }]);
  });

  it('a stale generation on the wire holds the draft; nothing is restamped', async () => {
    const saver = saverWith(keys.issue(ADMIN, { name: `w${n}`, tier: 'read-write' }).token);
    await based(saver);
    saver.edit('before the restore', saver.view().revision);
    graph.generation = 'gen-fixture-000002';
    const outcome = await saver.submit();
    expect(outcome).toMatchObject({ outcome: 'held', hold: { reason: 'generation-changed', code: 'ORK_STALE_GENERATION', current: { generation: 'gen-fixture-000002' } } });
    expect(saver.view().record!.base.generation).toBe(GEN);
    expect(saver.view().record!.pending?.text).toBe('before the restore');
  });

  it('suspension and revocation hold the draft with its text; a fresh key reconnects and sends', async () => {
    const issued = keys.issue(ADMIN, { name: `w${n}`, tier: 'read-write' });
    const saver = saverWith(issued.token);
    await based(saver);
    saver.edit('kept through it all', saver.view().revision);
    graph.suspended = true;
    expect(await saver.reconcile()).toMatchObject({ outcome: 'held', hold: { reason: 'suspended', code: 'ORK_GRAPH_SUSPENDED' } });
    graph.suspended = false;
    keys.revoke(ADMIN, { key: issued.credentialId });
    expect(await saver.reconcile()).toMatchObject({ outcome: 'held', hold: { reason: 'access', code: 'ORK_UNAUTHENTICATED' } });
    expect(graph.writes).toEqual([]);
    expect(saver.view().record!.pending?.text).toBe('kept through it all');

    const renewed = saverWith(keys.issue(ADMIN, { name: `w${n}b`, tier: 'read-write' }).token);
    expect(await renewed.reconcile()).toMatchObject({ outcome: 'accepted' });
    expect(graph.body).toBe('kept through it all');
  });

  it('a read-only key cannot save: the draft is kept, never shown as accepted', async () => {
    const saver = saverWith(keys.issue(ADMIN, { name: `r${n}`, tier: 'read' }).token);
    await based(saver);
    saver.edit('no write permission', saver.view().revision);
    const outcome = await saver.submit();
    expect(['held', 'unknown']).toContain(outcome.outcome);
    expect(graph.writes).toEqual([]);
    expect(saver.view().record!.pending?.text).toBe('no write permission');
    expect(saver.view().status).not.toBe('accepted');
  });
});

// ── the real managed service ──────────────────────────────────────────

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;

describe.skipIf(!READY)('the draft saver against the real managed service and native Git', () => {
  let service: ApiService | null = null;
  afterAll(async () => {
    await service?.stop().catch(() => {});
  });

  it('offline local, reconnect accepted, lost reply settled by receipt, conflict held — one commit per accepted save', async () => {
    const base = join(box, 'real');
    const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
    for (const dir of [base, roots.home, roots.hostState]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    initializeManagedService(roots);
    const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0 });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
    const graphId = reg.registration.graphId;
    const writer = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    const other = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'other', tier: 'read-write' })) as IssuedKey;
    const serviceId = service.capabilities.serviceId;
    const clientFor = (token: string) => new RemoteClient({ origin: ORIGIN, serviceId, credential: async () => token, fetch: carry(() => service!.http.url) });
    const commits = () => Number(execFileSync(GIT!, ['rev-list', '--count', 'refs/heads/orchestrator'], { cwd: join(roots.home, 'graphs', graphId, 'repo'), encoding: 'utf8' }).trim());

    const created = await clientFor(writer.token).write<{ nodeId: string }>(graphId, 'create', {
      operationId: crypto.randomUUID(),
      expectGeneration: act.generation,
      type: 'feature',
      title: 'Draft target',
      body: 'first text',
    });
    const nodeId = created.result.nodeId;
    const key: DraftKey = { serviceId, graphId, nodeId };
    const saver = new DraftSaver({ store: openDraftStore(openClientPersistence(join(base, 'device'))), transport: clientFor(writer.token), key });
    const read = await clientFor(writer.token).body(graphId, nodeId);
    saver.recordBase(makeBase(read.generation!, read.result.body, read.result.bodyVersion));

    // Offline: saved on the device, nothing reaches the service.
    const before = commits();
    wire.offline = true;
    saver.edit('typed offline', saver.view().revision);
    expect(await saver.submit()).toMatchObject({ outcome: 'local', reason: 'offline' });
    wire.offline = false;
    expect(commits()).toBe(before);
    expect(await saver.reconcile()).toMatchObject({ outcome: 'accepted', receipt: { state: 'committed' } });
    expect(commits()).toBe(before + 1);

    // A lost reply commits once and is settled by its receipt; nothing is resent.
    saver.edit('lost reply text', saver.view().revision);
    wire.loseNextReply = true;
    expect((await saver.submit()).outcome).toBe('unknown');
    expect(commits()).toBe(before + 2);
    expect(await saver.reconcile()).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(commits()).toBe(before + 2);
    expect(saver.view().status).toBe('accepted');

    // Somebody else edits; the draft's next save is a conflict that keeps its text.
    const current = await clientFor(other.token).body(graphId, nodeId);
    await clientFor(other.token).write(graphId, 'setBody', { operationId: crypto.randomUUID(), expectGeneration: current.generation, nodeId, body: 'their edit', expectBodyVersion: current.result.bodyVersion });
    saver.edit('my next edit', saver.view().revision);
    expect(await saver.submit()).toMatchObject({ outcome: 'conflict', hold: { current: { body: 'their edit' } } });
    expect(commits()).toBe(before + 3);
    expect(saver.view().record!.pending?.text).toBe('my next edit');
  }, 120_000);
});
