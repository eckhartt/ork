import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, bodyVersion, parseOperationMarker, serviceHostPath, type OrkNode, type ServerMutationOutcome } from '@ork/core';
import { initializeManagedService, type TransactionFaults } from '@ork/core/managed-state';
import { parseCapabilities, parseEnvelope, requestDigest, validateArgs, type Receipt } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  GateControl,
  GraphRefusal,
  startApiService,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type AuthorityFaults,
  type IssuedKey,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Create and conditionally edit a graph through HTTP with receipts (ticket
 * `01M44WQSFZ`, specification `01M44SZ5ZZ` §3–§6).
 *
 * Real things throughout: managed homes with protected SQLite metadata and
 * witness, the native supervised runner and Git >= 2.42, a registered and
 * activated disposable format-4 graph (the GitHub App is the in-memory
 * `FakeGitHub`), real named keys administered over the private socket, and a
 * real loopback HTTP listener spoken to over raw TCP. Races at the
 * authorization gate are staged by explicit holds (`GateControl`); lane and
 * finalization faults are explicit one-shot switches — never sleeps.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

let box: string;
let n = 0;
const running: ApiService[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-http-edits-'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Roots {
  home: string;
  hostState: string;
}

function makeRoots(): Roots {
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

/** One-shot switches the tests flip: a metadata transaction fault and lane faults. */
interface Switches {
  /** Throw once from the next protected transaction, before its witness: nothing commits. */
  failNextTransaction: boolean;
  beforeMutation: ((operationId: string) => void | Promise<void>) | null;
  outcome: ((operationId: string, o: ServerMutationOutcome<OrkNode>) => ServerMutationOutcome<OrkNode>) | null;
}

function switched(): { switches: Switches; faults: TransactionFaults; authorityFaults: AuthorityFaults } {
  const switches: Switches = { failNextTransaction: false, beforeMutation: null, outcome: null };
  return {
    switches,
    faults: {
      beforeWitness: () => {
        if (switches.failNextTransaction) {
          switches.failNextTransaction = false;
          throw new Error('fixture: the finalization transaction fails before its witness');
        }
      },
    },
    authorityFaults: {
      beforeMutation: async (id) => switches.beforeMutation?.(id),
      outcome: (id, o) => (switches.outcome === null ? o : switches.outcome(id, o)),
    },
  };
}

interface Fixture {
  roots: Roots;
  service: ApiService;
  gh: FakeGitHub;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  other: IssuedKey;
  control: GateControl;
  switches: Switches;
  faults: TransactionFaults;
  authorityFaults: AuthorityFaults;
}

async function start(roots: Roots, gh: FakeGitHub, extra: Partial<ApiServiceOptions> = {}): Promise<ApiService> {
  const { service, diagnosis } = await startApiService({
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    ...extra,
  });
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  return service!;
}

async function stop(service: ApiService): Promise<void> {
  await service.stop();
  running.splice(running.indexOf(service), 1);
}

const admin = (roots: Roots, command: AdminCommand, args: Record<string, unknown> = {}) =>
  adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);

/** A fresh service with one registered, activated disposable graph and three keys. */
async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const roots = makeRoots();
  initializeManagedService(roots);
  const control = new GateControl();
  const { switches, faults, authorityFaults } = switched();
  const service = await start(roots, gh, { gateHooks: control.hooks, faults, authorityFaults });
  const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const other = (await admin(roots, 'keys.issue', { name: 'other-writer', tier: 'read-write' })) as IssuedKey;
  return { roots, service, gh, graphId: reg.registration.graphId, generation: act.generation, writer, reader, other, control, switches, faults, authorityFaults };
}

interface Reply {
  status: number;
  json: any;
}

/** One HTTP/1.1 request over raw TCP. `sent` fires once the request is written; `abandon` drops the connection then. */
function http(
  service: ApiService,
  path: string,
  token: string,
  opts: { method?: string; body?: unknown; abandon?: boolean; sent?: (socket: Socket) => void } = {},
): Promise<Reply> {
  const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  const method = opts.method ?? (body === undefined ? 'GET' : 'POST');
  return new Promise((done, fail) => {
    const socket = connect(service.http.port, '127.0.0.1');
    const lines = [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${service.http.port}`, 'Connection: close', `Authorization: Bearer ${token}`];
    if (body !== undefined) lines.push('Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`);
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body ?? ''}`);
      opts.sent?.(socket);
      if (opts.abandon) {
        socket.destroy();
        done({ status: 0, json: null });
      }
    });
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', (err) => (opts.abandon || socket.destroyed ? done({ status: 0, json: null }) : fail(err)));
    socket.on('close', () => {
      if (opts.abandon) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text === '') return done({ status: 0, json: null });
      const [head = '', ...rest] = text.split('\r\n\r\n');
      let payload = rest.join('\r\n\r\n');
      if (/transfer-encoding: chunked/i.test(head)) {
        let out = '';
        for (;;) {
          const nl = payload.indexOf('\r\n');
          const size = parseInt(payload.slice(0, nl), 16);
          if (!size) break;
          out += payload.slice(nl + 2, nl + 2 + size);
          payload = payload.slice(nl + 2 + size + 2);
        }
        payload = out;
      }
      done({ status: Number(head.split(' ')[1]), json: JSON.parse(payload) });
    });
  });
}

const op = (f: Fixture, name: string) => `/v1/graphs/${f.graphId}/operations/${name}`;
const receiptPath = (f: Fixture, id: string) => `/v1/graphs/${f.graphId}/operations/${id}`;
const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: Fixture): string => join(f.roots.home, 'graphs', f.graphId, 'repo');
const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
const worktreeOf = (f: Fixture): string => f.service.managed.graph(f.graphId).worktree;

/** Every envelope this service sends must parse strictly. */
function strict(reply: Reply): any {
  parseEnvelope(reply.json, 'strict');
  return reply.json;
}

function journal(f: Fixture, id: string): Record<string, any> | null {
  return f.service.managed.metadata.read((db) =>
    db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, id),
  ) as Record<string, any> | null;
}

function state(f: Fixture) {
  return f.service.managed.metadata.read((db) => ({
    accepted: (db.query('select accepted_head as h from graph_enrollment where graph_id = ?').get(f.graphId) as { h: string }).h,
    target: (db.query('select target_revision as t from graph_publication where graph_id = ?').get(f.graphId) as { t: string } | null)?.t ?? null,
    needed: Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number | bigint }).needed),
    audits: (db.query("select action, outcome, actor_id, credential_id, error_code, detail from audit_event where action like 'graph.%' and action not in ('graph.reserve', 'graph.register', 'graph.activate', 'graph.suspend') order by position").all() as any[]),
  }));
}

async function create(f: Fixture, extra: Record<string, unknown> = {}, token = f.writer.token): Promise<{ reply: Reply; operationId: string }> {
  const operationId = randomUUID();
  const reply = await http(f.service, op(f, 'create'), token, {
    body: { expectGeneration: f.generation, operationId, type: 'feature', title: 'A plan', body: 'first draft', ...extra },
  });
  return { reply, operationId };
}

async function readBody(f: Fixture, nodeId: string, token = f.reader.token): Promise<Reply> {
  return http(f.service, op(f, 'body'), token, { body: { nodeId } });
}

function setBodyRequest(f: Fixture, nodeId: string, body: string, expectBodyVersion: string, operationId = randomUUID()) {
  return { expectGeneration: f.generation, operationId, nodeId, body, expectBodyVersion };
}

describe.skipIf(!READY)('reads answer one committed revision', () => {
  it('discovery, resolve and body carry service, graph, generation, revision and bodyVersion; no paths or partial files', async () => {
    const f = await fixture();
    const caps = parseCapabilities(strict(await http(f.service, '/v1/capabilities', f.reader.token)).result);
    expect(caps).toMatchObject({ receipts: true, preconditions: ['body-v1', 'object-v1'] });
    expect(caps.operations).toEqual(['activityLog', 'addEdge', 'addTypes', 'adoptSeedTypes', 'archive', 'backlinks', 'body', 'capabilities', 'claim', 'claimInfo', 'closeout', 'create', 'export', 'forceRelease', 'frontier', 'info', 'list', 'listGraphs', 'nodeHistory', 'operationStatus', 'publicationStatus', 'readAsset', 'readLayout', 'readPrompt', 'release', 'removeEdge', 'resolve', 'restore', 'retype', 'search', 'setBindings', 'setBody', 'setMeta', 'setParent', 'setStatus', 'setTitle', 'snapshot', 'sync', 'writeLayout']);
    expect(strict(await http(f.service, '/v1/graphs', f.reader.token)).result.graphs).toEqual([
      { graphId: f.graphId, displayName: 'acme/plans', availability: 'available' },
    ]);

    const { reply } = await create(f, { title: 'Ship the edit lane', body: 'line one  \r\nline two\n\n' });
    const created = strict(reply);
    expect(reply.status).toBe(200);
    const nodeId = created.result.nodeId as string;

    const body = strict(await readBody(f, nodeId));
    expect(body).toMatchObject({
      ok: true,
      contractVersion: 1,
      serviceId: f.service.managed.serviceId,
      graphId: f.graphId,
      generation: f.generation,
      revision: headOf(f),
      result: { nodeId, body: 'line one  \nline two', bodyVersion: bodyVersion('line one  \nline two') },
    });
    expect(body.result.versions.title).toMatch(/^object-v1:/);

    const resolved = strict(await http(f.service, op(f, 'resolve'), f.reader.token, { body: { ref: nodeId.slice(0, 12) } }));
    expect(resolved).toMatchObject({ revision: headOf(f), result: { node: { fm: { id: nodeId, title: 'Ship the edit lane' }, bodyVersion: body.result.bodyVersion } } });
    expect(strict(await http(f.service, op(f, 'resolve'), f.reader.token, { body: { ref: 'edit-lane' } })).result.node.fm.id).toBe(nodeId);
    // No host path anywhere in what a client receives.
    for (const reply of [body, resolved, created]) {
      expect(JSON.stringify(reply)).not.toContain(f.roots.home);
      expect(JSON.stringify(reply)).not.toContain(f.roots.hostState);
      expect(JSON.stringify(reply)).not.toContain('"file"');
    }

    // A read naming a stale generation refuses with the current one.
    const stale = strict(await http(f.service, op(f, 'body'), f.reader.token, { body: { nodeId, expectGeneration: 'f'.repeat(64) } }));
    expect([stale.error.code, stale.error.details.currentGeneration]).toEqual(['ORK_STALE_GENERATION', f.generation]);

    // While a write is mid-lane, a partially written file in the worktree is never read:
    // reads answer the last committed snapshot and its revision.
    const before = headOf(f);
    let release!: () => void;
    let reached!: () => void;
    const atMutation = new Promise<void>((r) => (reached = r));
    f.switches.beforeMutation = () => {
      reached();
      return new Promise<void>((r) => (release = r));
    };
    const pending = create(f, { title: 'Second plan' });
    await atMutation;
    const partial = join(worktreeOf(f), 'nodes', `${nodeId}-partial.md`);
    writeFileSync(partial, '---\nid: ' + nodeId + '\ntitle: half wri');
    const during = strict(await readBody(f, nodeId));
    expect([during.revision, during.result.bodyVersion]).toEqual([before, body.result.bodyVersion]);
    expect(strict(await http(f.service, op(f, 'resolve'), f.reader.token, { body: { ref: 'second-plan' } })).error.code).toBe('ORK_NOT_FOUND');
    rmSync(partial);
    f.switches.beforeMutation = null;
    release();
    const second = strict((await pending).reply);
    expect(second.revision).not.toBe(before);
    expect(strict(await readBody(f, second.result.nodeId)).revision).toBe(second.revision);

    // Suspended content is not served: no body, no receipt.
    await f.service.suspendGraph(f.graphId);
    for (const reply of [await readBody(f, nodeId), await http(f.service, receiptPath(f, randomUUID()), f.reader.token)]) {
      expect([reply.status, strict(reply).error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
      expect(JSON.stringify(reply.json)).not.toContain('line one');
    }
  });
});

describe.skipIf(!READY)('writes need generation and a stable operation ID; preconditions are checked in the lane', () => {
  it('missing preconditions refuse before any reservation or mutation', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);
    const version = bodyVersion('first draft');
    const cases: Array<[string, Record<string, unknown>, number, string]> = [
      ['create', { operationId: randomUUID(), type: 'feature', title: 'no generation' }, 428, 'ORK_PRECONDITION_REQUIRED'],
      ['create', { expectGeneration: f.generation, type: 'feature', title: 'no operation ID' }, 400, 'ORK_VALIDATION'],
      ['setBody', { expectGeneration: f.generation, operationId: randomUUID(), nodeId, body: 'x' }, 428, 'ORK_PRECONDITION_REQUIRED'],
      ['setBody', { operationId: randomUUID(), nodeId, body: 'x', expectBodyVersion: version }, 428, 'ORK_PRECONDITION_REQUIRED'],
      ['setBody', { expectGeneration: f.generation, operationId: 'short', nodeId, body: 'x', expectBodyVersion: version }, 400, 'ORK_VALIDATION'],
      ['setBody', { expectGeneration: f.generation, operationId: randomUUID(), nodeId, body: 'x', expectBodyVersion: version, extra: 1 }, 400, 'ORK_BAD_REQUEST'],
    ];
    for (const [name, body, status, code] of cases) {
      const reply = await http(f.service, op(f, name), f.writer.token, { body });
      expect([reply.status, strict(reply).error.code], JSON.stringify(body)).toEqual([status, code]);
      expect(reply.json.receipt).toBeUndefined();
      if (typeof body.operationId === 'string' && body.operationId.length >= 16) {
        expect(journal(f, body.operationId)).toBeNull();
      }
    }
    expect(headOf(f)).toBe(head);
  });

  it('a stale generation or bodyVersion is a rejected receipt with the current state, and no commit', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);
    const count = commitCount(f);

    const conflict = setBodyRequest(f, nodeId, 'my edit', bodyVersion('not what is there'));
    const refused = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: conflict }));
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'ORK_BODY_CONFLICT',
        details: { nodeId, body: 'first draft', bodyVersion: bodyVersion('first draft'), expectBodyVersion: bodyVersion('not what is there') },
      },
      receipt: { operationId: conflict.operationId, state: 'rejected', changed: false, errorCode: 'ORK_BODY_CONFLICT', revision: head },
    });

    // A new authority generation: the old one refuses, with the current value, whatever the body.
    const generation = f.service.managed.renewGeneration(f.graphId);
    const stale = setBodyRequest(f, nodeId, 'my edit', bodyVersion('first draft'));
    const old = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: stale }));
    expect(old).toMatchObject({ error: { code: 'ORK_STALE_GENERATION', details: { currentGeneration: generation } }, generation });
    // Refused before anything was reserved: no receipt, no tombstone claiming the ID — it may be the retry of an
    // operation a former authority accepted (01M44WRRXV).
    expect(old.receipt).toBeUndefined();
    expect(() => f.service.graphs.authority(f.graphId).receipt(stale.operationId)).toThrow(expect.objectContaining({ code: 'ORK_OPERATION_NOT_FOUND' }));
    expect([headOf(f), commitCount(f)]).toEqual([head, count]);
  });

  it('a create reserves its node ID durably before it can commit, and the commit carries it', async () => {
    const f = await fixture();
    const operationId = randomUUID();
    const held = f.control.hold('commit', 'queued', operationId);
    const pending = http(f.service, op(f, 'create'), f.writer.token, {
      body: { expectGeneration: f.generation, operationId, type: 'feature', title: 'Reserved first' },
    });
    await held.reached;
    const row = journal(f, operationId)!;
    expect(row).toMatchObject({ phase: 'reserved', starting_revision: null, actor_id: f.writer.actorId, credential_id: f.writer.credentialId });
    expect(row.reserved_node_id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(row.request_digest).toBe(
      requestDigest(f.graphId, 'create', { expectGeneration: f.generation, operationId, type: 'feature', title: 'Reserved first' }),
    );
    held.release();
    const done = strict(await pending);
    expect(done.result.nodeId).toBe(row.reserved_node_id);
    const marker = parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', 'refs/heads/orchestrator'))!;
    expect(marker).toMatchObject({ operationId, operation: 'create', actorId: f.writer.actorId, generation: f.generation, reservedIds: [row.reserved_node_id] });
    expect(marker.requestDigest).toBe(row.request_digest);
  });

  it('competing body writes against one version: the lane admits one, the other conflicts', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const count = commitCount(f);
    const version = bodyVersion('first draft');
    const [a, b] = await Promise.all([
      http(f.service, op(f, 'setBody'), f.writer.token, { body: setBodyRequest(f, nodeId, 'from A', version) }),
      http(f.service, op(f, 'setBody'), f.other.token, { body: setBodyRequest(f, nodeId, 'from B', version) }),
    ]);
    const outcomes = [strict(a), strict(b)].map((r) => (r.ok ? 'committed' : r.error.code)).sort();
    expect(outcomes).toEqual(['ORK_BODY_CONFLICT', 'committed']);
    expect(commitCount(f)).toBe(count + 1);
  });
});

describe.skipIf(!READY)('same actor, digest and ID is the same operation', () => {
  it('a retry returns the existing outcome; a changed payload or another actor refuses; rotation keeps the actor', async () => {
    const f = await fixture();
    const request = { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title: 'Exactly once' };
    const first = strict(await http(f.service, op(f, 'create'), f.writer.token, { body: request }));
    const count = commitCount(f);
    const again = strict(await http(f.service, op(f, 'create'), f.writer.token, { body: request }));
    expect(again.receipt).toEqual(first.receipt);
    expect(again.result).toMatchObject({ nodeId: first.result.nodeId });
    // Key/default order and spelled-out defaults do not change the digest.
    const reordered = { title: request.title, type: request.type, operationId: request.operationId, expectGeneration: request.expectGeneration };
    expect(strict(await http(f.service, op(f, 'create'), f.writer.token, { body: reordered })).receipt).toEqual(first.receipt);

    const changed = await http(f.service, op(f, 'create'), f.writer.token, { body: { ...request, title: 'Something else' } });
    expect([changed.status, strict(changed).error.code]).toEqual([409, 'ORK_OPERATION_ID_REUSED']);
    const otherActor = await http(f.service, op(f, 'create'), f.other.token, { body: request });
    expect([otherActor.status, strict(otherActor).error.code]).toEqual([409, 'ORK_OPERATION_ID_REUSED']);
    expect(otherActor.json.receipt).toBeUndefined();
    expect(commitCount(f)).toBe(count);

    // Rotation: a new key for the same actor gets the existing outcome; the old key is refused.
    const rotated = (await admin(f.roots, 'keys.rotate', { key: 'writer' })) as IssuedKey;
    expect(rotated.actorId).toBe(f.writer.actorId);
    expect(strict(await http(f.service, op(f, 'create'), rotated.token, { body: request })).receipt).toEqual(first.receipt);
    expect((await http(f.service, op(f, 'create'), f.writer.token, { body: request })).status).toBe(401);

    // Any currently authorized reader inspects the receipt — without becoming its actor.
    for (const token of [f.reader.token, f.other.token, rotated.token]) {
      const lookup = strict(await http(f.service, receiptPath(f, request.operationId), token));
      expect(lookup.result.receipt).toEqual(first.receipt);
    }
    expect((await http(f.service, op(f, 'create'), f.reader.token, { body: request })).status).toBe(403);

    // Under a later generation the old ID still answers its original receipt, never a new mutation.
    f.service.managed.renewGeneration(f.graphId);
    expect(strict(await http(f.service, op(f, 'create'), rotated.token, { body: request })).receipt).toEqual(first.receipt);
    expect(commitCount(f)).toBe(count);

    const missing = await http(f.service, receiptPath(f, randomUUID()), f.reader.token);
    expect([missing.status, strict(missing).error.code]).toEqual([404, 'ORK_OPERATION_NOT_FOUND']);
  });
});

describe.skipIf(!READY)('the committing transition rechecks everything under the final gate', () => {
  it('captures the then-current starting revision, behind earlier queued writes', async () => {
    const f = await fixture();
    const a = strict((await create(f)).reply).result.nodeId as string;
    const b = strict((await create(f, { title: 'Other node' })).reply).result.nodeId as string;
    const first = setBodyRequest(f, a, 'edit a', bodyVersion('first draft'));
    const second = setBodyRequest(f, b, 'edit b', bodyVersion('first draft'));
    const held = f.control.hold('commit', 'transitioned', first.operationId);
    const p1 = http(f.service, op(f, 'setBody'), f.writer.token, { body: first });
    await held.reached;
    const p2 = http(f.service, op(f, 'setBody'), f.other.token, { body: second });
    // Wait for the condition — the second write reserved and queued behind the first — not for time.
    for (let i = 0; i < 10_000 && journal(f, second.operationId) === null; i += 1) await new Promise((r) => setImmediate(r));
    expect(journal(f, second.operationId)!.phase).toBe('reserved');
    held.release();
    const [r1, r2] = [strict(await p1), strict(await p2)];
    expect(journal(f, first.operationId)!.starting_revision).toBe(git(repoOf(f), 'rev-parse', `${r1.receipt.revision}^`));
    expect(journal(f, second.operationId)!.starting_revision).toBe(r1.receipt.revision);
    expect(git(repoOf(f), 'rev-parse', `${r2.receipt.revision}^`)).toBe(r1.receipt.revision);
  });

  it('revoke before the transition rejects with no graph write; revoke after lets only the checked write finish', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);

    // Revocation enters the gate first: the write's final recheck refuses it.
    const early = setBodyRequest(f, nodeId, 'too late', bodyVersion('first draft'));
    const queued = f.control.hold('commit', 'queued', early.operationId);
    const refused = http(f.service, op(f, 'setBody'), f.writer.token, { body: early });
    await queued.reached;
    await admin(f.roots, 'keys.revoke', { key: 'writer' });
    queued.release();
    const answer = await refused;
    expect([answer.status, strict(answer).error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(headOf(f)).toBe(head);
    expect(strict(await http(f.service, receiptPath(f, early.operationId), f.reader.token)).result.receipt).toMatchObject({
      state: 'rejected',
      changed: false,
      errorCode: 'ORK_UNAUTHENTICATED',
    });

    // The transition enters first: the revocation waits for the gate, the write commits and is audited,
    // but its answer is delivered only under current access.
    const late = setBodyRequest(f, nodeId, 'checked in time', bodyVersion('first draft'));
    const transitioned = f.control.hold('commit', 'transitioned', late.operationId);
    const committing = http(f.service, op(f, 'setBody'), f.other.token, { body: late });
    await transitioned.reached;
    expect(journal(f, late.operationId)).toMatchObject({ phase: 'committing', starting_revision: head, committing_credential_id: f.other.credentialId });
    const revokeQueued = f.control.hold('revoke', 'queued');
    const revocation = admin(f.roots, 'keys.revoke', { key: 'other-writer' });
    await revokeQueued.reached;
    revokeQueued.release();
    await new Promise((r) => setImmediate(r));
    const queuedBehind = setBodyRequest(f, nodeId, 'queued behind the revocation', bodyVersion('first draft'));
    const behind = http(f.service, op(f, 'setBody'), f.other.token, { body: queuedBehind });
    transitioned.release();
    const delivered = await committing;
    expect([delivered.status, strict(delivered).error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    await revocation;
    expect((await behind).status).toBe(401);
    const entered = f.control.log.filter((e) => e.point === 'entered').map((e) => `${e.kind}:${e.label}`);
    expect(entered.indexOf(`commit:${late.operationId}`)).toBeLessThan(entered.lastIndexOf('revoke:revoke'));
    const receipt = strict(await http(f.service, receiptPath(f, late.operationId), f.reader.token)).result.receipt as Receipt;
    expect(receipt).toMatchObject({ state: 'committed', changed: true, revision: headOf(f) });
    expect(strict(await readBody(f, nodeId)).result.body).toBe('checked in time');
    const audit = state(f).audits.filter((a) => JSON.parse(a.detail).operationId === late.operationId);
    expect(audit).toEqual([expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: f.other.actorId, credential_id: f.other.credentialId })]);
  });

  it('narrowed tier, suspension or a new generation while queued each reject at the final check', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);
    const attempt = async (token: string, act: () => Promise<unknown>) => {
      const request = setBodyRequest(f, nodeId, 'never written', bodyVersion('first draft'), randomUUID());
      request.expectGeneration = f.service.managed.generation(f.graphId);
      const held = f.control.hold('commit', 'queued', request.operationId);
      const reply = http(f.service, op(f, 'setBody'), token, { body: request });
      await held.reached;
      await act();
      held.release();
      await reply;
      return f.service.graphs.authority(f.graphId).receipt(request.operationId);
    };
    const narrowed = await attempt(f.writer.token, () => admin(f.roots, 'keys.rotate', { key: 'writer', tier: 'read' }));
    expect(narrowed).toMatchObject({ state: 'rejected', errorCode: 'ORK_UNAUTHENTICATED' });
    const regenerated = await attempt(f.other.token, async () => f.service.managed.renewGeneration(f.graphId));
    expect(regenerated).toMatchObject({ state: 'rejected', errorCode: 'ORK_STALE_GENERATION' });
    const suspended = await attempt(f.other.token, () => f.service.suspendGraph(f.graphId));
    expect(suspended).toMatchObject({ state: 'rejected', errorCode: 'ORK_GRAPH_SUSPENDED' });
    expect(headOf(f)).toBe(head);
  });
});

describe.skipIf(!READY)('outcomes finalize atomically with their obligations', () => {
  it('a commit carries its marker; receipt, audit, accepted head, publication target and recovery sequence move together', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const before = state(f);
    const request = setBodyRequest(f, nodeId, 'second draft', bodyVersion('first draft'));
    const reply = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request }));
    const after = state(f);
    expect(reply).toMatchObject({
      ok: true,
      revision: headOf(f),
      generation: f.generation,
      result: { nodeId, bodyVersion: bodyVersion('second draft'), node: { body: 'second draft' } },
      receipt: { operationId: request.operationId, state: 'committed', changed: true, affectedIds: [nodeId], revision: headOf(f) },
    });
    expect([after.accepted, after.target, after.needed]).toEqual([headOf(f), headOf(f), before.needed + 1]);
    expect(after.audits.length).toBe(before.audits.length + 1);
    expect(JSON.stringify(after.audits.at(-1))).not.toContain('second draft');
    const message = git(repoOf(f), 'log', '-1', '--format=%B', 'refs/heads/orchestrator');
    expect(parseOperationMarker(message)).toMatchObject({
      operationId: request.operationId,
      operation: 'setBody',
      actorId: f.writer.actorId,
      generation: f.generation,
      parentRevision: before.accepted,
      affectedIds: [nodeId],
    });
    expect(message).not.toContain('second draft');
    expect(journal(f, request.operationId)!.result).not.toContain('second draft');
  });

  it('no-op, rejected and sync-shaped metadata-only outcomes advance recovery state without a commit', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);
    const count = commitCount(f);
    let last = state(f);
    const check = (expectTarget: string | null) => {
      const now = state(f);
      expect([now.needed, now.target, now.accepted, now.audits.length]).toEqual([last.needed + 1, expectTarget, head, last.audits.length + 1]);
      last = now;
    };

    // The same canonical body: committed, unchanged.
    const same = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: setBodyRequest(f, nodeId, 'first draft\n\n', bodyVersion('first draft')) }));
    expect(same.receipt).toMatchObject({ state: 'committed', changed: false, revision: head, affectedIds: [] });
    check(head);

    // Rejected: no commit, no publication target move.
    const bad = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: setBodyRequest(f, nodeId, 'x', bodyVersion('stale')) }));
    expect(bad.receipt.state).toBe('rejected');
    check(head);

    // Sync: a metadata-only outcome through the same lane and cutoff, served publicly (publication ticket `01M44WRHC2`).
    const principal = f.service.keys.authenticate(f.writer.token);
    const args = validateArgs('sync', { expectGeneration: f.generation, operationId: randomUUID() });
    const sync = await f.service.graphs.authority(f.graphId).write({ principal, operation: 'sync', args, digest: requestDigest(f.graphId, 'sync', args) });
    expect(sync.receipt).toMatchObject({ state: 'committed', changed: false, revision: head });
    check(head);
    const served = strict(await http(f.service, op(f, 'sync'), f.writer.token, { body: { expectGeneration: f.generation, operationId: randomUUID() } }));
    expect(served.receipt).toMatchObject({ state: 'committed', changed: false, revision: head });
    // This registration configures no publication ref: the obligation is durable, nothing is called published.
    expect(served.result).toMatchObject({ acceptedRevision: head, scheduledTarget: head, publication: { state: 'not-configured', upToDate: false } });
    check(head);
    expect([headOf(f), commitCount(f)]).toEqual([head, count]);
  });

  it('a commit whose finalization fails is unknown, never rejected; write admission closes and stays closed across restart', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const accepted = headOf(f);
    const request = setBodyRequest(f, nodeId, 'landed, not finalized', bodyVersion('first draft'));
    const held = f.control.hold('commit', 'transitioned', request.operationId);
    const pending = http(f.service, op(f, 'setBody'), f.writer.token, { body: request });
    await held.reached;
    f.switches.failNextTransaction = true;
    held.release();
    const reply = strict(await pending);
    expect([reply.error.code, reply.receipt.state]).toEqual(['ORK_RECOVERY_REQUIRED', 'unknown']);
    expect(reply.receipt.changed).toBeUndefined();
    // The commit landed with its marker; the receipt is not called committed and not rejected.
    expect(headOf(f)).not.toBe(accepted);
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', 'refs/heads/orchestrator'))!.operationId).toBe(request.operationId);
    expect(state(f).accepted).toBe(accepted);
    expect(['committing', 'unknown']).toContain(journal(f, request.operationId)!.phase);
    expect(strict(await http(f.service, receiptPath(f, request.operationId), f.reader.token)).result.receipt.state).toBe('unknown');
    // The same ID again replays nothing; a new write is refused before any reservation; reads keep the accepted snapshot.
    expect(strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request })).receipt.state).toBe('unknown');
    const fresh = setBodyRequest(f, nodeId, 'another', bodyVersion('first draft'));
    const closed = await http(f.service, op(f, 'setBody'), f.writer.token, { body: fresh });
    expect([closed.status, strict(closed).error.code]).toEqual([503, 'ORK_RECOVERY_REQUIRED']);
    expect(journal(f, fresh.operationId)).toBeNull();
    expect(strict(await readBody(f, nodeId))).toMatchObject({ revision: accepted, result: { body: 'first draft' } });

    // Restart: reconciliation adopts the moved head only from the operation's unique marker (receipt-recovery,
    // ticket 01M44WQV74 — the full matrix is recovery.test.ts); the same ID still replays nothing.
    const landed = headOf(f);
    const count = commitCount(f);
    await stop(f.service);
    const again = await start(f.roots, f.gh, {});
    const g = { ...f, service: again };
    expect(again.directory.availability(f.graphId)).toEqual({ available: true });
    expect(strict(await http(again, receiptPath(g, request.operationId), f.reader.token)).result.receipt).toMatchObject({ state: 'committed', changed: true, revision: landed });
    expect(strict(await http(again, op(g, 'setBody'), f.writer.token, { body: request })).receipt.revision).toBe(landed);
    expect([headOf(f), commitCount(f)]).toEqual([landed, count]);
  });
});

describe.skipIf(!READY)('uncertain outcomes hold identity; delayed delivery rechecks access', () => {
  it('an uncertain store outcome is held unknown with a stable ID, closes writes, and is never retried', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const request = setBodyRequest(f, nodeId, 'did it land?', bodyVersion('first draft'));
    // The commit lands, and the store reports it could not tell.
    f.switches.outcome = (_id, o) =>
      o.outcome === 'committed' ? { outcome: 'uncertain', error: new GraphRefusal('fixture', 'ORK_RECOVERY_REQUIRED'), parentRevision: o.parentRevision, observedRevision: null } : o;
    const reply = strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request }));
    f.switches.outcome = null;
    expect([reply.error.code, reply.receipt]).toEqual([
      'ORK_RECOVERY_REQUIRED',
      { operationId: request.operationId, graphId: f.graphId, generation: f.generation, state: 'unknown', affectedIds: [], errorCode: 'ORK_RECOVERY_REQUIRED' },
    ]);
    const count = commitCount(f);
    for (let i = 0; i < 2; i += 1) {
      expect(strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request })).receipt.state).toBe('unknown');
      expect(strict(await http(f.service, receiptPath(f, request.operationId), f.other.token)).result.receipt.state).toBe('unknown');
    }
    const create2 = await create(f, { title: 'blocked' });
    expect([create2.reply.status, strict(create2.reply).error.code]).toEqual([503, 'ORK_RECOVERY_REQUIRED']);
    expect(journal(f, create2.operationId)).toBeNull();
    expect(commitCount(f)).toBe(count);
    expect(journal(f, request.operationId)!.phase).toBe('unknown');
  });

  it('an unknown with no commit keeps writes closed until restart reconciliation proves it never committed', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const head = headOf(f);
    // A no-op the store could not confirm: nothing was committed, and nothing is known durably.
    f.switches.outcome = (_id, o) =>
      o.outcome === 'noop' ? { outcome: 'uncertain', error: new GraphRefusal('fixture', 'ORK_RECOVERY_REQUIRED'), parentRevision: head, observedRevision: head } : o;
    const request = setBodyRequest(f, nodeId, 'first draft', bodyVersion('first draft'));
    expect(strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request })).receipt.state).toBe('unknown');
    f.switches.outcome = null;
    expect(headOf(f)).toBe(head);
    await stop(f.service);
    const again = await start(f.roots, f.gh, {});
    const g = { ...f, service: again };
    expect(again.directory.availability(f.graphId)).toEqual({ available: true });
    expect(strict(await readBody(g, nodeId))).toMatchObject({ revision: head, result: { body: 'first draft' } });
    // Reconciliation found its base, the branch and the clean worktree unchanged and no marker:
    // rejected, interrupted before commit (ticket 01M44WQV74) — and only then do writes reopen.
    expect(strict(await http(again, receiptPath(g, request.operationId), f.reader.token)).result.receipt).toMatchObject({
      state: 'rejected',
      changed: false,
      errorCode: 'ORK_INTERRUPTED',
    });
    const next = strict(await http(again, op(g, 'setBody'), f.writer.token, { body: setBodyRequest(f, nodeId, 'y', bodyVersion('first draft')) }));
    expect(next.receipt).toMatchObject({ state: 'committed', changed: true });
  });

  it('an abandoned connection does not undo admission: the write commits once and the same ID recovers it', async () => {
    const f = await fixture();
    const nodeId = strict((await create(f)).reply).result.nodeId as string;
    const count = commitCount(f);
    const request = setBodyRequest(f, nodeId, 'sent, then the client went away', bodyVersion('first draft'));
    const held = f.control.hold('commit', 'transitioned', request.operationId);
    let client!: Socket;
    const abandoned = http(f.service, op(f, 'setBody'), f.writer.token, { body: request, sent: (s) => (client = s) });
    await held.reached;
    // The client gives up while its operation is committing.
    client.destroy();
    await abandoned;
    held.release();
    // Recover by receipt and by retrying the identical request: one commit, one outcome.
    let receipt: Receipt;
    do receipt = strict(await http(f.service, receiptPath(f, request.operationId), f.writer.token)).result.receipt;
    while (receipt.state === 'pending');
    expect(receipt).toMatchObject({ state: 'committed', changed: true });
    expect(strict(await http(f.service, op(f, 'setBody'), f.writer.token, { body: request })).receipt).toEqual(receipt);
    expect(commitCount(f)).toBe(count + 1);
  });

  it('a delayed body, receipt or refusal carrying content is delivered only under current access', async () => {
    const f = await fixture();
    let gate: { reached: () => void; wait: Promise<void>; release: () => void } | null = null;
    const control = { hold: () => {
      let reached!: () => void;
      let release!: () => void;
      const at = new Promise<void>((r) => (reached = r));
      const wait = new Promise<void>((r) => (release = r));
      gate = { reached, wait, release };
      return { at, release };
    } };
    await stop(f.service);
    const service = await start(f.roots, f.gh, {
      http: {
        beforeRespond: async () => {
          const g = gate;
          if (g === null) return;
          gate = null;
          g.reached();
          await g.wait;
        },
      },
    });
    const g = { ...f, service };
    const nodeId = strict((await create(g)).reply).result.nodeId as string;
    const created = journal(g, (await create(g, { title: 'second' })).operationId)!;

    // A body read prepared, then the key revoked before delivery.
    let h = control.hold();
    const body = readBody(g, nodeId, f.writer.token);
    await h.at;
    await admin(f.roots, 'keys.revoke', { key: 'writer' });
    h.release();
    expect([(await body).status, (await body).json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(JSON.stringify((await body).json)).not.toContain('first draft');

    // A conflict refusal carries the current body: it too is withheld after suspension.
    h = control.hold();
    const conflict = http(service, op(g, 'setBody'), f.other.token, { body: setBodyRequest(g, nodeId, 'x', bodyVersion('stale')) });
    await h.at;
    await service.suspendGraph(f.graphId);
    h.release();
    expect([(await conflict).status, (await conflict).json.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
    expect(JSON.stringify((await conflict).json)).not.toContain('first draft');

    // A receipt lookup prepared before suspension is refused at delivery.
    await stop(service);
    const third = await start(f.roots, f.gh, {
      http: {
        beforeRespond: async () => {
          const pending = gate;
          if (pending === null) return;
          gate = null;
          pending.reached();
          await pending.wait;
        },
      },
    });
    await admin(f.roots, 'graphs.reconnect', { graph: f.graphId });
    const g3 = { ...f, service: third };
    h = control.hold();
    const receipt = http(third, receiptPath(g3, created.operation_id), f.reader.token);
    await h.at;
    await third.suspendGraph(f.graphId);
    h.release();
    expect([(await receipt).status, (await receipt).json.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
  });
});

describe.skipIf(!READY)('graph edits are not administration or execution; local behaviour is unchanged', () => {
  it('read-only keys cannot write; generic create refuses app-authored records at the operation layer', async () => {
    const f = await fixture();
    const head = headOf(f);
    const ro = await create(f, {}, f.reader.token);
    expect([ro.reply.status, strict(ro.reply).error.code]).toEqual([403, 'ORK_SCOPE_DENIED']);
    expect(journal(f, ro.operationId)).toBeNull();
    const session = await create(f, { type: 'session', title: 'A forged closeout' });
    expect(strict(session.reply)).toMatchObject({
      error: { code: 'ORK_VALIDATION', details: { reason: 'app-authored type' } },
      receipt: { state: 'rejected', errorCode: 'ORK_VALIDATION' },
    });
    // A write without its arguments refuses before dispatch, served or not; administration and execution have no route.
    for (const name of ['closeout', 'claim', 'forceRelease', 'sync', 'writeLayout', 'addTypes']) {
      const reply = await http(f.service, op(f, name), f.writer.token, { body: {} });
      expect(reply.json.error.code, name).toMatch(/^ORK_(CAPABILITY_UNSUPPORTED|BAD_REQUEST|VALIDATION|PRECONDITION_REQUIRED)$/);
    }
    for (const name of ['issueKey', 'register', 'activate', 'exec', 'pty', 'agentSessions', 'runPlan']) {
      expect((await http(f.service, op(f, name), f.writer.token, { body: {} })).json.error.code, name).toBe('ORK_BAD_REQUEST');
    }
    expect(headOf(f)).toBe(head);
  });

  it('an unmigrated local format-3 store keeps its own create and conditional save with no API at all', async () => {
    const dir = join(box, `local-${(n += 1)}`);
    mkdirSync(dir);
    git(dir, 'init', '--quiet', '--initial-branch=main');
    git(dir, 'config', 'user.email', 'fixture@ork.invalid');
    git(dir, 'config', 'user.name', 'fixture');
    const store = await OrkStore.init(dir);
    expect(store.format).toBe(3);
    const node = await store.createNode({ type: 'feature', title: 'Local plan', body: 'draft' });
    const saved = await store.setBody(node.fm.id, 'edited', bodyVersion('draft'));
    expect(saved.body).toBe('edited');
    await expect(store.setBody(node.fm.id, 'again', bodyVersion('draft'))).rejects.toMatchObject({ code: 'ORK_BODY_CONFLICT' });
  });
});
