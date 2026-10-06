import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import {
  STREAM_ROUTE,
  STREAM_TICKETS_ROUTE,
  StreamConsumer,
  bodyVersion,
  parseEnvelope,
  parseServerFrame,
  streamProtocols,
  type Applied,
  type ServerFrame,
  type StreamToken,
} from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  startApiService,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type DeliveryPoint,
  type IngressLogRecord,
  type IssuedKey,
  type StreamLogRecord,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Subscribe atomically to committed graph snapshots and updates (ticket
 * `01M44WRAQV`, specification `01M44SZ5ZZ` §3, §7, §12 "Stream boundary").
 *
 * Real things throughout: managed homes with protected SQLite metadata and
 * witness, the native supervised runner and Git, two registered, activated
 * disposable graphs (the GitHub App is the in-memory `FakeGitHub`), named
 * keys issued over the private socket, the service's own loopback ingress,
 * and a real stream consumer — Bun's WebSocket client feeding the shared
 * `StreamConsumer` — as the GUI will be. Upgrade refusals are probed over a
 * raw TCP socket so their HTTP status is seen exactly. Holds are explicit
 * test controls at the lane's mutation boundary and the hub's delivery
 * boundary, never sleeps. Every graph, key, ticket and stream is a fixture.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const ORIGIN = 'https://ork-gui.fixture.invalid';
const BUFFER = 3;

let box: string;
let n = 0;
const running: ApiService[] = [];
const sockets: WebSocket[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-streams-'));
});

afterAll(async () => {
  for (const ws of sockets) ws.close();
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

// ── holds ─────────────────────────────────────────────────────────────

interface Hold {
  reached: Promise<void>;
  release(): void;
}

/** One-shot holds keyed by a predicate, armed by tests and consulted by the service's fault hooks. */
class Holds<P> {
  private readonly armed: Array<{ match: (p: P) => boolean; reached: () => void; released: Promise<void> }> = [];
  arm(match: (p: P) => boolean): Hold {
    let reached!: () => void;
    let release!: () => void;
    const r = new Promise<void>((res) => (reached = res));
    const released = new Promise<void>((res) => (release = res));
    this.armed.push({ match, reached, released });
    return { reached: r, release };
  }
  readonly hook = async (p: P): Promise<void> => {
    const i = this.armed.findIndex((h) => h.match(p));
    if (i < 0) return;
    const [h] = this.armed.splice(i, 1);
    h!.reached();
    await h!.released;
  };
}

// ── the fixture ───────────────────────────────────────────────────────

interface Fixture {
  roots: { home: string; hostState: string };
  options: ApiServiceOptions;
  service: ApiService;
  graphId: string;
  otherGraphId: string;
  generation: string;
  otherGeneration: string;
  writer: IssuedKey;
  reader: IssuedKey;
  mutations: Holds<string>;
  deliveries: Holds<DeliveryPoint>;
  clock: { t: number | null };
  httpLog: IngressLogRecord[];
  streamLog: StreamLogRecord[];
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<unknown>;
}

async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const mutations = new Holds<string>();
  const deliveries = new Holds<DeliveryPoint>();
  const clock: { t: number | null } = { t: null };
  const httpLog: IngressLogRecord[] = [];
  const streamLog: StreamLogRecord[] = [];
  const options: ApiServiceOptions = {
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    http: { allowedOrigins: [ORIGIN] },
    httpLog: (r) => httpLog.push(r),
    authorityFaults: { beforeMutation: mutations.hook },
    streams: {
      bufferEvents: BUFFER,
      now: () => clock.t ?? Date.now(),
      faults: { beforeDeliver: deliveries.hook },
      log: (r) => streamLog.push(r),
    },
  };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const reg = await service!.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const reg2 = await service!.registry.register(ADMIN, { repository: 'acme/other' });
  const act2 = await service!.registry.activate(ADMIN, { graph: reg2.registration.graphId });
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'gui-reader', tier: 'read' })) as IssuedKey;
  return {
    roots,
    options,
    service: service!,
    graphId: reg.registration.graphId,
    otherGraphId: reg2.registration.graphId,
    generation: act.generation,
    otherGeneration: act2.generation,
    writer,
    reader,
    mutations,
    deliveries,
    clock,
    httpLog,
    streamLog,
    admin,
  };
}

async function restart(f: Fixture): Promise<Fixture> {
  await f.service.stop();
  const again = await startApiService(f.options);
  expect(again.service, JSON.stringify(again.diagnosis.reasons)).not.toBeNull();
  running.push(again.service!);
  return { ...f, service: again.service! };
}

// ── HTTP ──────────────────────────────────────────────────────────────

async function send(url: string, init: RequestInit): Promise<{ status: number; json: any }> {
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

async function op(f: Fixture, name: string, body: Record<string, unknown>, graphId = f.graphId, signal?: AbortSignal): Promise<{ status: number; env: any }> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${f.writer.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json };
}

const writeArgs = (f: Fixture, operationId = randomUUID(), graphId = f.graphId) => ({
  expectGeneration: graphId === f.otherGraphId ? f.otherGeneration : f.generation,
  operationId,
});

async function create(f: Fixture, title: string, graphId = f.graphId): Promise<{ nodeId: string; revision: string }> {
  const made = await op(f, 'create', { ...writeArgs(f, randomUUID(), graphId), type: 'feature', title, body: `${title} body` }, graphId);
  expect(made.env.ok, JSON.stringify(made.env)).toBe(true);
  return { nodeId: made.env.result.nodeId, revision: made.env.receipt.revision };
}

async function setBody(f: Fixture, nodeId: string, body: string, expect_: string, operationId = randomUUID()) {
  return op(f, 'setBody', { ...writeArgs(f, operationId), nodeId, body, expectBodyVersion: expect_ });
}

async function ticket(f: Fixture, token = f.reader.token, origin: string | null = ORIGIN, body: unknown = {}): Promise<{ status: number; json: any }> {
  return send(`${f.service.http.url}${STREAM_TICKETS_ROUTE}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin === null ? {} : { origin }) },
    body: JSON.stringify(body),
  });
}

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const headOf = (f: Fixture, graphId = f.graphId): string => git(join(f.roots.home, 'graphs', graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator');

/** Every file under a directory, for "no ticket was ever written" checks. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (st.isDirectory()) out.push(...filesUnder(path));
    else if (st.isFile()) out.push(path);
  }
  return out;
}

// ── raw upgrade probe ─────────────────────────────────────────────────

/** A WebSocket upgrade over a raw socket: the exact status line, nothing interpreted. */
function rawUpgrade(f: Fixture, headers: Record<string, string>, path: string = STREAM_ROUTE, host?: string): Promise<number> {
  const { port } = f.service.http;
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      const line = data.split('\r\n')[0];
      if (line !== undefined && data.includes('\r\n')) {
        socket.destroy();
        resolve(Number(line.split(' ')[1]));
      }
    });
    socket.on('error', reject);
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${host ?? `127.0.0.1:${port}`}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    socket.write(lines.join('\r\n'));
  });
}

// ── the real stream consumer ──────────────────────────────────────────

/** A stream client as the GUI will hold one: a socket, the frames it got, and the shared consumer rules. */
class Client {
  readonly frames: ServerFrame[] = [];
  readonly applied: Applied[] = [];
  readonly consumer: StreamConsumer;
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  isClosed = false;
  private readonly ws: WebSocket;
  private readonly waiters = new Set<() => void>();

  constructor(f: Fixture, ticketValue: string, consumer = new StreamConsumer(), origin = ORIGIN) {
    this.consumer = consumer;
    const url = `${f.service.http.url.replace('http://', 'ws://')}${STREAM_ROUTE}`;
    // Bun's client takes headers: a native client sets the Origin it was configured with.
    this.ws = new WebSocket(url, { protocols: streamProtocols(ticketValue), headers: { origin } } as never);
    sockets.push(this.ws);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('stream did not open')));
    });
    this.closed = new Promise((resolve) => {
      this.ws.addEventListener('close', (e) => {
        this.isClosed = true;
        resolve({ code: e.code, reason: e.reason });
        this.wake();
      });
    });
    this.ws.addEventListener('message', (e) => {
      const frame = parseServerFrame(JSON.parse(String(e.data)), 'strict');
      this.frames.push(frame);
      this.applied.push(this.consumer.apply(frame));
      this.wake();
    });
  }

  static async open(f: Fixture, token = f.reader.token, consumer?: StreamConsumer): Promise<Client> {
    const issued = await ticket(f, token);
    expect(issued.status, JSON.stringify(issued.json)).toBe(200);
    const client = new Client(f, issued.json.result.ticket, consumer);
    await client.opened;
    await client.until((fr) => fr.type === 'hello');
    return client;
  }

  get protocol(): string {
    return this.ws.protocol;
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  /** The first frame matching, waiting for it if need be. */
  async until(match: (frame: ServerFrame) => boolean, ms = 15_000): Promise<ServerFrame> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.frames.find(match);
      if (found !== undefined) return found;
      if (this.isClosed || Date.now() > deadline) throw new Error(`no matching frame; got ${JSON.stringify(this.frames.map((x) => x.type))}`);
      await new Promise<void>((resolve) => {
        const done = () => {
          this.waiters.delete(done);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 200);
        this.waiters.add(done);
      });
    }
  }

  subscribe(graphId: string, subscriptionId = randomUUID()): StreamToken {
    const token = this.consumer.subscribe(graphId, subscriptionId);
    this.ws.send(JSON.stringify({ type: 'subscribe', subscriptionId, graphId }));
    return token;
  }

  /** Subscribe and wait for the snapshot. */
  async snapshot(graphId: string): Promise<{ token: StreamToken; frame: Extract<ServerFrame, { type: 'snapshot' }> }> {
    const token = this.subscribe(graphId);
    const frame = (await this.until((fr) => fr.type === 'snapshot' && fr.subscriptionId === token.subscriptionId)) as Extract<ServerFrame, { type: 'snapshot' }>;
    return { token, frame };
  }

  of<T extends ServerFrame['type']>(type: T, subscriptionId?: string): Array<Extract<ServerFrame, { type: T }>> {
    return this.frames.filter((fr) => fr.type === type && (subscriptionId === undefined || (fr as { subscriptionId?: string }).subscriptionId === subscriptionId)) as never;
  }

  close(): void {
    this.ws.close();
  }
}

const ids = (frame: { snapshot: { nodes: unknown[] } }): string[] => frame.snapshot.nodes.map((node) => (node as { fm: { id: string } }).fm.id);

// ── the suite ─────────────────────────────────────────────────────────

describe.skipIf(!READY)('graph subscriptions over the ticketed stream', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  it('advertises the snapshot stream', async () => {
    const caps = await send(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(caps.json.result.snapshotStream).toBe(true);
  });

  it('issues a memory-only, single-use, 60-second ticket bound to actor, epoch and Origin; no key or ticket reaches a URL or log', async () => {
    // Issuance is authenticated HTTPS with an allowed Origin and an empty object.
    expect((await ticket(f, 'ork_not_a_key')).status).toBe(401);
    expect((await ticket(f, f.reader.token, null)).json.error.code).toBe('ORK_SCOPE_DENIED');
    expect((await ticket(f, f.reader.token, 'https://evil.invalid')).json.error.code).toBe('ORK_SCOPE_DENIED');
    expect((await ticket(f, f.reader.token, 'null')).json.error.code).toBe('ORK_SCOPE_DENIED');
    expect((await ticket(f, f.reader.token, ORIGIN, { graphId: f.graphId })).json.error.code).toBe('ORK_BAD_REQUEST');
    const issued = await ticket(f);
    expect(issued.status).toBe(200);
    parseEnvelope(issued.json, 'strict');
    const { ticket: value, expiresAt, epoch } = issued.json.result;
    expect(epoch).toBe(f.service.epoch);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(55_000);

    const protocol = `ork.stream.v1, ork.ticket.${value}`;
    // The ticket never travels in a URL: a query string is refused before anything is redeemed.
    expect(await rawUpgrade(f, { Origin: ORIGIN }, `${STREAM_ROUTE}?ticket=${value}`)).toBe(400);
    // A long-lived key is not a stream credential, in a header or anywhere.
    expect(await rawUpgrade(f, { Origin: ORIGIN, Authorization: `Bearer ${f.reader.token}` })).toBe(401);
    // Origin is required and must be allowed; a wrong Host is refused.
    expect(await rawUpgrade(f, { 'Sec-WebSocket-Protocol': protocol })).toBe(403);
    expect(await rawUpgrade(f, { Origin: 'null', 'Sec-WebSocket-Protocol': protocol })).toBe(403);
    expect(await rawUpgrade(f, { Origin: ORIGIN, 'Sec-WebSocket-Protocol': protocol }, STREAM_ROUTE, 'evil.example')).toBe(400);
    // A plain GET without the upgrade is not a stream.
    expect((await send(`${f.service.http.url}${STREAM_ROUTE}`, { headers: { origin: ORIGIN } })).json.error.details.reason).toBe('upgrade-required');
    // Redeemed from its own Origin: the socket opens on the stream protocol, and says hello.
    const client = new Client(f, value);
    await client.opened;
    expect(client.protocol).toBe('ork.stream.v1');
    const hello = await client.until((fr) => fr.type === 'hello');
    expect(hello).toMatchObject({ serviceId: f.service.managed.serviceId, epoch: f.service.epoch });
    // Single use.
    expect(await rawUpgrade(f, { Origin: ORIGIN, 'Sec-WebSocket-Protocol': protocol })).toBe(401);
    client.close();

    // Bound to the Origin it was issued to: presented from another allowed-looking origin, it is refused.
    const other = (await ticket(f)).json.result.ticket;
    expect(await rawUpgrade(f, { Origin: `${ORIGIN}.evil`, 'Sec-WebSocket-Protocol': `ork.stream.v1, ork.ticket.${other}` })).toBe(403);

    // Expiry: 60 seconds on the service's clock.
    f.clock.t = Date.now();
    const late = (await ticket(f)).json.result.ticket;
    f.clock.t += 60_000;
    expect(await rawUpgrade(f, { Origin: ORIGIN, 'Sec-WebSocket-Protocol': `ork.stream.v1, ork.ticket.${late}` })).toBe(401);
    f.clock.t = null;

    // Redemption rechecks the key: a ticket minted before a revocation is dead after it.
    const doomed = (await f.admin('keys.issue', { name: 'doomed-reader', tier: 'read' })) as IssuedKey;
    const doomedTicket = (await ticket(f, doomed.token)).json.result.ticket;
    await f.admin('keys.revoke', { key: 'doomed-reader' });
    expect(await rawUpgrade(f, { Origin: ORIGIN, 'Sec-WebSocket-Protocol': `ork.stream.v1, ork.ticket.${doomedTicket}` })).toBe(401);

    // Memory only: no ticket in any file the service owns, and no ticket or key in any log record.
    for (const file of [...filesUnder(f.roots.home), ...filesUnder(f.roots.hostState)]) {
      const bytes = readFileSync(file).toString('latin1');
      for (const secret of [value, other, late, doomedTicket]) expect(bytes.includes(secret), file).toBe(false);
    }
    const logged = JSON.stringify([...f.httpLog, ...f.streamLog]);
    for (const secret of [value, other, late, doomedTicket, f.reader.token, f.writer.token, doomed.token]) expect(logged).not.toContain(secret);
    expect(f.httpLog.filter((r) => r.route === STREAM_ROUTE).map((r) => r.status)).toEqual(expect.arrayContaining([101, 400, 401, 403]));
    expect(f.httpLog.every((r) => !r.route.includes('?'))).toBe(true);
  });

  it('sends the boundary snapshot first, then only committed changes with full identity; no-op, rejection and sync emit nothing', async () => {
    const client = await Client.open(f);
    const { token, frame: snap } = await client.snapshot(f.graphId);
    expect(snap).toMatchObject({
      serviceId: f.service.managed.serviceId,
      epoch: f.service.epoch,
      connectionId: client.consumer.connectionId,
      graphId: f.graphId,
      generation: f.generation,
      revision: headOf(f),
    });
    const made = await create(f, 'Streamed plan');
    const first = (await client.until((fr) => fr.type === 'event' && fr.subscriptionId === token.subscriptionId)) as Extract<ServerFrame, { type: 'event' }>;
    expect(first).toMatchObject({
      serviceId: f.service.managed.serviceId,
      epoch: f.service.epoch,
      connectionId: client.consumer.connectionId,
      subscriptionId: token.subscriptionId,
      graphId: f.graphId,
      generation: f.generation,
      sequence: snap.sequence + 1,
      previousRevision: snap.revision,
      revision: made.revision,
    });
    expect(ids(first)).toContain(made.nodeId);
    expect(ids(snap)).not.toContain(made.nodeId);

    // A no-op, a rejection and a sync catch-up: durable receipts, no graph event.
    const current = bodyVersion(`Streamed plan body`);
    const noop = await setBody(f, made.nodeId, 'Streamed plan body', current);
    expect(noop.env.receipt).toMatchObject({ state: 'committed', changed: false });
    const rejected = await setBody(f, made.nodeId, 'other text', bodyVersion('not the body'));
    expect(rejected.env.error.code).toBe('ORK_BODY_CONFLICT');
    const sync = await op(f, 'sync', writeArgs(f));
    expect(sync.env.receipt).toMatchObject({ state: 'committed', changed: false });
    // Then a real edit: exactly the next sequence, chained to the last committed revision.
    const edited = await setBody(f, made.nodeId, 'the edited plan', current);
    expect(edited.env.receipt).toMatchObject({ state: 'committed', changed: true });
    const second = (await client.until((fr) => fr.type === 'event' && fr.sequence === first.sequence + 1)) as Extract<ServerFrame, { type: 'event' }>;
    expect(second).toMatchObject({ previousRevision: made.revision, revision: edited.env.receipt.revision });
    expect(client.of('event', token.subscriptionId)).toHaveLength(2);
    expect(client.frames.map((fr) => fr.type)).toEqual(['hello', 'snapshot', 'event', 'event']);
    // The consumer applied every frame; what it shows is the accepted head.
    expect(client.applied.every((a) => a.kind === 'applied' || (a.kind === 'ignored' && a.why === 'hello'))).toBe(true);
    expect(client.consumer.state(f.graphId)).toMatchObject({ revision: headOf(f), stale: false });
    client.close();
  });

  it('a commit concurrent with subscribing is in the snapshot or the next event — never neither, never both', async () => {
    // (a) The write holds the lane when the subscribe arrives: the boundary is after it, so the snapshot has it.
    const a = await Client.open(f);
    const opA = randomUUID();
    const held = f.mutations.arm((id) => id === opA);
    const writing = op(f, 'create', { ...writeArgs(f, opA), type: 'feature', title: 'Raced A' });
    await held.reached;
    const tokenA = a.subscribe(f.graphId);
    held.release();
    const madeA = await writing;
    const snapA = (await a.until((fr) => fr.type === 'snapshot' && fr.subscriptionId === tokenA.subscriptionId)) as Extract<ServerFrame, { type: 'snapshot' }>;
    expect(snapA.revision).toBe(madeA.env.receipt.revision);
    expect(ids(snapA)).toContain(madeA.env.result.nodeId);
    expect(a.of('event', tokenA.subscriptionId)).toEqual([]);

    // (b) The boundary is taken first and the snapshot's delivery is held while the write commits: the event follows it.
    const b = await Client.open(f);
    const delivery = f.deliveries.arm((p) => p.type === 'snapshot' && p.connectionId === b.consumer.connectionId);
    const tokenB = b.subscribe(f.graphId);
    await delivery.reached;
    const madeB = await create(f, 'Raced B');
    delivery.release();
    const snapB = (await b.until((fr) => fr.type === 'snapshot' && fr.subscriptionId === tokenB.subscriptionId)) as Extract<ServerFrame, { type: 'snapshot' }>;
    const evB = (await b.until((fr) => fr.type === 'event' && fr.subscriptionId === tokenB.subscriptionId)) as Extract<ServerFrame, { type: 'event' }>;
    expect(ids(snapB)).not.toContain(madeB.nodeId);
    expect(evB).toMatchObject({ sequence: snapB.sequence + 1, previousRevision: snapB.revision, revision: madeB.revision });
    expect(ids(evB)).toContain(madeB.nodeId);
    expect(b.frames.indexOf(snapB)).toBeLessThan(b.frames.indexOf(evB));
    // Both readers converge on the accepted head; A, already subscribed, heard B as an event too.
    await a.until((fr) => fr.type === 'event' && fr.revision === madeB.revision);
    for (const c of [a, b]) {
      expect(c.consumer.state(f.graphId)).toMatchObject({ revision: headOf(f), stale: false });
      expect(ids(c.consumer.state(f.graphId)! as never).filter((id) => id === madeB.nodeId)).toHaveLength(1);
    }
    a.close();
    b.close();
  });

  it('overflow of the delivery buffer resets and ends the subscription; resubscribing is a fresh full snapshot, not a replay', async () => {
    const client = await Client.open(f);
    const { token, frame: snap } = await client.snapshot(f.graphId);
    const held = f.deliveries.arm((p) => p.subscriptionId === token.subscriptionId && p.type === 'event');
    const made: string[] = [];
    made.push((await create(f, 'Overflow 1')).revision);
    await held.reached;
    for (let i = 2; i <= BUFFER + 1; i += 1) made.push((await create(f, `Overflow ${i}`)).revision);
    const reset = await client.until((fr) => fr.type === 'reset' && fr.subscriptionId === token.subscriptionId);
    expect(reset).toMatchObject({ reason: 'overflow', graphId: f.graphId });
    held.release();
    // No partial continuation: not one event of the purged buffer is delivered.
    await create(f, 'After overflow');
    const fresh = await client.snapshot(f.graphId);
    expect(client.of('event', token.subscriptionId)).toEqual([]);
    expect(client.applied.find((a) => a.kind === 'resubscribe')).toMatchObject({ why: 'reset: overflow' });
    expect(fresh.frame).toMatchObject({ revision: headOf(f), sequence: snap.sequence + BUFFER + 2 });
    expect(client.consumer.state(f.graphId)).toMatchObject({ revision: headOf(f), stale: false });
    client.close();
  });

  it('explicit graph selection: one connection, two graphs with separate sequences; replies for one never apply to the other', async () => {
    const client = await Client.open(f);
    const one = await client.snapshot(f.graphId);
    const two = await client.snapshot(f.otherGraphId);
    expect(two.frame.graphId).toBe(f.otherGraphId);
    const made = await create(f, 'Only in the other graph', f.otherGraphId);
    const ev = await client.until((fr) => fr.type === 'event' && fr.graphId === f.otherGraphId);
    expect(ev).toMatchObject({ subscriptionId: two.token.subscriptionId, sequence: two.frame.sequence + 1, revision: made.revision });
    expect(client.of('event', one.token.subscriptionId)).toEqual([]);
    // A reply for the other graph cannot replace this graph's state, even at a revision it shows.
    expect(client.consumer.acceptRead(one.token, { graphId: f.otherGraphId, generation: two.frame.generation, revision: made.revision })).toBe(false);
    client.close();
  });

  it('revocation during delivery purges queued payloads, closes the subscriptions and the connection; a new ticket is refused', async () => {
    const victim = (await f.admin('keys.issue', { name: 'victim-reader', tier: 'read' })) as IssuedKey;
    const client = await Client.open(f, victim.token);
    const { token } = await client.snapshot(f.graphId);
    const held = f.deliveries.arm((p) => p.subscriptionId === token.subscriptionId && p.type === 'event');
    const made = await create(f, 'Never delivered to the revoked key');
    await held.reached;
    await f.admin('keys.revoke', { key: 'victim-reader' });
    held.release();
    const closedFrame = await client.until((fr) => fr.type === 'closed');
    expect(closedFrame).toMatchObject({ reason: 'access-revoked', subscriptionId: token.subscriptionId });
    expect(await client.closed).toMatchObject({ code: 1008 });
    expect(client.of('event')).toEqual([]);
    expect(JSON.stringify(client.frames)).not.toContain(made.nodeId);
    expect((await ticket(f, victim.token)).status).toBe(401);
  });

  it('rotation is a revocation for the stream too', async () => {
    const rotated = (await f.admin('keys.issue', { name: 'rotating-reader', tier: 'read' })) as IssuedKey;
    const client = await Client.open(f, rotated.token);
    await client.snapshot(f.graphId);
    const replacement = (await f.admin('keys.rotate', { key: 'rotating-reader' })) as IssuedKey;
    expect(await client.until((fr) => fr.type === 'closed')).toMatchObject({ reason: 'access-revoked' });
    expect(await client.closed).toMatchObject({ code: 1008 });
    // The same actor, freshly authenticated, streams again: a new ticket, connection and snapshot.
    const again = await Client.open(f, replacement.token);
    expect((await again.snapshot(f.graphId)).frame.revision).toBe(headOf(f));
    again.close();
  });

  it('an abandoned connection: the operation ID survives for its receipt; late payloads and older replies cannot replace newer state', async () => {
    const consumer = new StreamConsumer();
    const first = await Client.open(f, f.reader.token, consumer);
    const { token: oldToken, frame: snap } = await first.snapshot(f.graphId);
    const target = (await create(f, 'Edited while disconnected'));
    await first.until((fr) => fr.type === 'event' && fr.revision === target.revision);
    // A read answered at the revision shown now, kept to arrive "late".
    const before = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/body`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.reader.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: target.nodeId }),
    });
    expect(consumer.acceptRead(oldToken, before.json)).toBe(true);

    // The edit is admitted and held in the lane; the client gives up on the request and the stream.
    const operationId = randomUUID();
    const held = f.mutations.arm((id) => id === operationId);
    const abort = new AbortController();
    const lost = op(
      f,
      'setBody',
      { ...writeArgs(f, operationId), nodeId: target.nodeId, body: 'saved while the window was closing', expectBodyVersion: bodyVersion('Edited while disconnected body') },
      f.graphId,
      abort.signal,
    ).catch((e) => e);
    await held.reached;
    abort.abort();
    expect(await lost).toBeInstanceOf(Error);
    first.close();
    consumer.abandon();
    await first.closed;
    held.release();

    // A new ticket, connection and snapshot; the receipt is found by the operation ID the client persisted.
    const second = await Client.open(f, f.reader.token, consumer);
    const { token: newToken, frame: fresh } = await second.snapshot(f.graphId);
    const receipt = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(receipt.json.result.receipt).toMatchObject({ operationId, state: 'committed', changed: true, revision: headOf(f) });
    expect(fresh.revision).toBe(receipt.json.result.receipt.revision);
    expect(fresh.connectionId).not.toBe(snap.connectionId);
    // The old connection's callbacks are dead; the old reply is older than what is shown.
    expect(consumer.isCurrent(oldToken)).toBe(false);
    expect(consumer.acceptRead(oldToken, before.json)).toBe(false);
    expect(consumer.acceptRead(newToken, before.json)).toBe(false);
    // A late frame of the old connection, replayed at the consumer, is ignored.
    const late = first.frames.find((fr) => fr.type === 'event')!;
    expect(consumer.apply(late)).toMatchObject({ kind: 'ignored' });
    expect(consumer.state(f.graphId)).toMatchObject({ revision: fresh.revision, stale: false });
    second.close();
  });

  it('a restart closes streams with a reset, starts a new epoch and sequence, and forgets every ticket', async () => {
    const client = await Client.open(f);
    const { token, frame: snap } = await client.snapshot(f.graphId);
    const spare = (await ticket(f)).json.result.ticket;
    const oldEpoch = f.service.epoch;
    f = await restart(f);
    expect(await client.until((fr) => fr.type === 'reset')).toMatchObject({ reason: 'service-stopping', subscriptionId: token.subscriptionId });
    expect(await client.closed).toMatchObject({ code: 1001 });
    expect(f.service.epoch).not.toBe(oldEpoch);
    expect(await rawUpgrade(f, { Origin: ORIGIN, 'Sec-WebSocket-Protocol': `ork.stream.v1, ork.ticket.${spare}` })).toBe(401);
    // The client keeps showing its last state, stale, until a fresh connection's snapshot.
    client.consumer.abandon();
    const again = await Client.open(f, f.reader.token, client.consumer);
    const fresh = await again.snapshot(f.graphId);
    expect(fresh.frame).toMatchObject({ epoch: f.service.epoch, sequence: 0, revision: snap.revision, generation: snap.generation });
    again.close();
  });
});

describe.skipIf(!READY)('suspension cuts graph streams off', () => {
  it('purges and closes that graph\'s subscriptions, leaves the other graph streaming, and refuses new ones', async () => {
    const f = await fixture();
    const client = await Client.open(f);
    const one = await client.snapshot(f.graphId);
    const two = await client.snapshot(f.otherGraphId);
    const held = f.deliveries.arm((p) => p.subscriptionId === one.token.subscriptionId && p.type === 'event');
    const made = await create(f, 'Never delivered after suspension');
    await held.reached;
    await f.service.suspendGraph(f.graphId);
    held.release();
    expect(await client.until((fr) => fr.type === 'closed')).toMatchObject({ subscriptionId: one.token.subscriptionId, reason: 'graph-suspended', code: 'ORK_GRAPH_SUSPENDED' });
    expect(JSON.stringify(client.frames)).not.toContain(made.nodeId);
    const other = await create(f, 'Still streaming', f.otherGraphId);
    expect(await client.until((fr) => fr.type === 'event' && fr.graphId === f.otherGraphId)).toMatchObject({ subscriptionId: two.token.subscriptionId, revision: other.revision });
    const refusedToken = client.subscribe(f.graphId);
    expect(await client.until((fr) => fr.type === 'refused' && fr.subscriptionId === refusedToken.subscriptionId)).toMatchObject({
      error: { code: 'ORK_GRAPH_SUSPENDED' },
    });
    expect(client.isClosed).toBe(false);
    client.close();
  });

  it('an integrity hold (tampering detected by the next Git-backed write) closes that graph\'s subscriptions as unavailable, leaves the other graph streaming, and refuses new ones', async () => {
    const f = await fixture();
    const client = await Client.open(f);
    const one = await client.snapshot(f.graphId);
    const two = await client.snapshot(f.otherGraphId);
    const managedGraph = f.service.managed.graph(f.graphId);
    // Tamper with the served graph's managed repository after open (release acceptance, row 19).
    appendFileSync(join(f.roots.home, 'graphs', f.graphId, 'repo', '.git', 'config'), '[core]\n\tfsmonitor = /bin/false\n');
    const detecting = await op(f, 'create', { ...writeArgs(f, randomUUID()), type: 'feature', title: 'Meets the tampering', body: 'x' });
    expect([detecting.env.ok, detecting.env.error?.code]).toEqual([false, 'ORK_UNAVAILABLE']);
    expect(managedGraph.hold).toMatchObject({ code: 'ORK_GIT_CONFIG' });
    expect(await client.until((fr) => fr.type === 'closed' && fr.subscriptionId === one.token.subscriptionId)).toMatchObject({
      reason: 'graph-unavailable',
      code: 'ORK_UNAVAILABLE',
    });
    expect(JSON.stringify(client.frames)).not.toMatch(/fsmonitor|tamper|\.git\//);
    const other = await create(f, 'Still streaming', f.otherGraphId);
    expect(await client.until((fr) => fr.type === 'event' && fr.graphId === f.otherGraphId)).toMatchObject({ subscriptionId: two.token.subscriptionId, revision: other.revision });
    const refusedToken = client.subscribe(f.graphId);
    expect(await client.until((fr) => fr.type === 'refused' && fr.subscriptionId === refusedToken.subscriptionId)).toMatchObject({ error: { code: 'ORK_UNAVAILABLE' } });
    expect(client.isClosed).toBe(false);
    client.close();
  });

  it('a read view that cannot follow a commit resets its subscribers and refuses new ones until reconciled', async () => {
    const f = await fixture();
    const client = await Client.open(f);
    const { token } = await client.snapshot(f.graphId);
    let fail = false;
    f.options.authorityFaults!.beforeLoad = () => {
      if (fail) throw new Error('reload failed (fixture)');
    };
    // The fixture's options object is the running service's: arm the reload failure for the next commit.
    fail = true;
    await create(f, 'Committed, not reloaded');
    expect(await client.until((fr) => fr.type === 'reset' && fr.subscriptionId === token.subscriptionId)).toMatchObject({ reason: 'snapshot-unavailable' });
    expect(client.of('event')).toEqual([]);
    const again = client.subscribe(f.graphId);
    expect(await client.until((fr) => fr.type === 'refused' && fr.subscriptionId === again.subscriptionId)).toMatchObject({ error: { code: 'ORK_UNAVAILABLE' } });
    client.close();
  });
});
