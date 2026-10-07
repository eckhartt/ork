import { Database } from 'bun:sqlite';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  OrkError,
  OrkStore,
  SNAPSHOT_VERSION,
  artifactBuild,
  bodyVersion,
  homeLockPath,
  liftDaemonRetirement,
  localStatePath,
  readDaemonRetirement,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
  type TabSnapshot,
} from '@ork/core';
import { deviceStateRoot, openClientPersistence, openDraftStore, draftStatus, type ClientPersistence } from '@ork/core/client-persistence';
import {
  LEGACY_STATE_LEDGER,
  captureLegacyDraft,
  convertDeviceState,
  preActivationGeneration,
  readConversionRecord,
  writeHandoverRecord,
  type HandoverRecord,
} from '@ork/core/handover';
import { readAssociation } from '@ork/core/remote';
import { acquirePermanentLock, type PermanentLock } from '@ork/core/supervised';
import { OrkDaemon } from '../src/server.js';
import { LADDER } from '../src/state/ladder.js';

/**
 * The one-time device-state conversion of the stopped-service cutover
 * (ticket `01M44WRXYP`; specification `01M44SZ5ZZ` §8): a consistent read of
 * a stopped daemon's local state, through explicit associations, into
 * ClientPersistence — the original database kept untouched, unmapped entries
 * kept as unavailable historical state, tethers never active — and then the
 * whole daemon retired.
 *
 * The source state is written by a real daemon through its own RPC handlers
 * (state.patch, view.write), elected the way the native host elects it: a
 * held `flock` on `service.lock`, handed down by descriptor. Disposable homes
 * and repositories only.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;
const HANDOVER = '01M48YYYYYYYYYYYYYYYYYYYY1';
const SERVICE = 'svc-fixture-0001';
const GRAPH = '01M48ZZZZZZZZZZZZZZZZZZZZ1';

let box: string;
let n = 0;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-handover-conversion-'));
});
afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-ork-build': BUILD } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const ok = (response: RpcResponse): unknown => {
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return (response as { ok: true; result: unknown }).result;
};

/** Elected as the native host elects: an exclusive flock on service.lock, handed down. */
async function elect(home: string): Promise<{ daemon: OrkDaemon; lock: PermanentLock }> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = acquirePermanentLock(homeLockPath(home), () => new OrkError('the home is already elected', 'ORK_TEST'));
  try {
    return { daemon: await OrkDaemon.start({ ui: false, home, homeLockFd: lock.fd }), lock };
  } catch (err) {
    // Refused (a retired home): the election is given back, as the host does on a startup failure.
    lock.release();
    throw err;
  }
}

async function makeRepo(name: string): Promise<string> {
  const repo = join(box, `${name}-${(n += 1)}`);
  mkdirSync(repo, { recursive: true });
  await execFileP('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  await execFileP('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  await OrkStore.init(repo);
  return realpathSync(repo);
}

function tabsAt(focus: string): TabSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    tabs: [
      {
        id: 'tab-1',
        focus,
        sel: focus,
        mode: null,
        viewport: { x: 12, y: -40, zoom: 0.75 },
        filter: { statuses: ['todo'], types: [], needsMe: false, frontier: true, touchedWithin: 7, text: 'plan', neighbourhood: null },
      },
    ],
    activeId: 'tab-1',
    mru: [],
  };
}

const sha = (path: string): string | null => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);

interface Laptop {
  home: string;
  mapped: string;
  unmapped: string;
  rMapped: string;
  rUnmapped: string;
  root: string;
  store: ClientPersistence;
}

/** A laptop home whose real daemon stored two registrations, open/selection, preferences and views; then stopped. */
async function laptop(): Promise<Laptop> {
  const home = join(box, `home-${(n += 1)}`);
  const mapped = await makeRepo('plans');
  const unmapped = await makeRepo('scratch');
  const root = (await (await OrkStore.open(mapped)).createNode({ type: 'feature', title: 'Root plan', body: 'The root.' })).fm.id;
  const { daemon, lock } = await elect(home);
  const sock = daemon.socketPath;
  const session = (ok(await rpc(sock, { op: 'session.open', args: [] })) as SessionOpenResult).session;
  const a = ok(await rpc(sock, { op: 'repo.open', args: [{ checkout: mapped }], session })) as RepoOpenResult;
  const b = ok(await rpc(sock, { op: 'repo.open', args: [{ checkout: unmapped }], session })) as RepoOpenResult;
  ok(
    await rpc(sock, {
      op: 'state.patch',
      args: [
        {
          open: [
            { kind: 'registration', id: a.registration.id },
            { kind: 'registration', id: b.registration.id },
          ],
          selected: { kind: 'registration', id: a.registration.id },
          preferences: { terminalWidth: 720, railMode: 'collapsed' },
        },
      ],
      session,
    }),
  );
  ok(await rpc(sock, { op: 'view.write', args: [{ tabs: tabsAt(root), presentation: { viewMode: 'tree', direction: 'DOWN' } }], session, handle: a.handle }));
  ok(await rpc(sock, { op: 'view.write', args: [{ presentation: { showArchived: true } }], session, handle: b.handle }));
  await daemon.stop();
  lock.release();
  // A historical tether row, as an older session left one (fixture setup on the stopped database).
  const db = new Database(localStatePath(home));
  db.query('insert into tethers (agent_session_id, registration_id, node, created_at) values (?, ?, ?, ?)').run('atc-session-fixture', a.registration.id, root, new Date().toISOString());
  db.close();

  const store = openClientPersistence(deviceStateRoot(home));
  const association = { v: 1, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout: mapped, verifiedAt: new Date().toISOString() };
  const wrote = store.casRecord('remote-association', mapped, 0, association, readAssociation as never);
  expect(wrote.ok).toBe(true);
  return { home, mapped, unmapped, rMapped: a.registration.id, rUnmapped: b.registration.id, root, store };
}

const associations = (l: Laptop) => [{ v: 1 as const, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout: l.mapped, verifiedAt: '2026-10-07T00:00:00.000Z' }];

describe('the one-time device-state conversion from a stopped daemon', () => {
  it('reads exactly the schema the daemon writes', () => {
    expect([...LEGACY_STATE_LEDGER]).toEqual([...LADDER]);
  });

  it('converts preferences, open/selection, views and flushed drafts through explicit associations; keeps the rest as history; leaves the database untouched; retires the daemon', async () => {
    const l = await laptop();
    const typed = 'The root, typed in the old window and never saved.  \n';
    captureLegacyDraft(l.store, {
      checkout: l.mapped,
      registration: l.rMapped,
      nodeId: l.root,
      text: typed,
      base: { body: 'The root.', bodyVersion: bodyVersion('The root.') },
      recoveries: [{ text: 'an older conflicting text', reason: 'someone else saved first', code: 'ORK_BODY_CONFLICT' }],
      status: 'error',
      capturedAt: new Date().toISOString(),
      captureId: 'capture-1',
    });
    captureLegacyDraft(l.store, {
      checkout: l.unmapped,
      registration: l.rUnmapped,
      nodeId: '01M48XXXXXXXXXXXXXXXXXXXX1',
      text: 'scratch text',
      base: null,
      recoveries: [],
      status: 'dirty',
      capturedAt: new Date().toISOString(),
      captureId: 'capture-1',
    });
    const before = { main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) };

    const report = convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) });

    // The original database: byte for byte what it was, still where it was.
    expect({ main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) }).toEqual(before);
    expect(report.originalDatabase).toMatchObject({ path: localStatePath(l.home), sha256: before.main, untouched: true });

    // Device state: the mapped graph open and selected, every preference carried.
    const state = l.store.readState();
    expect(state.ok && state.state).toMatchObject({
      open: [{ serviceId: SERVICE, graphId: GRAPH }],
      selected: { serviceId: SERVICE, graphId: GRAPH },
      preferences: { ...DEFAULT_PREFERENCES, terminalWidth: 720, railMode: 'collapsed' },
    });
    const view = l.store.readView({ serviceId: SERVICE, graphId: GRAPH });
    expect(view.view.tabs).toEqual(tabsAt(l.root));
    expect(view.view.presentation).toMatchObject({ viewMode: 'tree', direction: 'DOWN' });

    // The flushed draft: a durable record held for reconciliation, its exact text and recovery copy kept.
    const drafts = openDraftStore(l.store);
    const read = drafts.read({ serviceId: SERVICE, graphId: GRAPH, nodeId: l.root });
    expect(read.state).toBe('ok');
    const record = (read as { record: Parameters<typeof draftStatus>[0] }).record;
    expect(record.base.generation).toBe(preActivationGeneration(HANDOVER));
    expect(record.base.body).toBe('The root.');
    expect(record.pending?.text).toBe(typed);
    expect(record.recoveries.map((r) => r.text)).toContain('an older conflicting text');
    expect(draftStatus(record)).toBe('local');

    // Everything without an explicit association: unavailable history, verbatim.
    const conversion = readConversionRecord(l.store, HANDOVER)!;
    expect(conversion.status).toBe('converted');
    expect(conversion.digest).toBe(report.digest);
    expect(conversion.plan.historical.open).toEqual([{ entry: { kind: 'registration', id: l.rUnmapped }, reason: 'unmapped', checkout: l.unmapped }]);
    expect(conversion.plan.historical.registrations.map((r) => r.registrationId)).toEqual([l.rUnmapped]);
    expect(conversion.plan.historical.views.map((v) => [v.registrationId, v.presentation.showArchived])).toEqual([[l.rUnmapped, true]]);
    expect(conversion.plan.historical.drafts).toEqual([{ checkout: l.unmapped, nodeId: '01M48XXXXXXXXXXXXXXXXXXXX1', captureId: 'capture-1', reason: 'unmapped' }]);
    // A tether is history: recorded, and nowhere in device state.
    expect(conversion.plan.historical.tethers).toMatchObject([{ agentSessionId: 'atc-session-fixture', registrationId: l.rMapped, node: l.root }]);
    expect(JSON.stringify(state)).not.toContain('atc-session-fixture');

    // Retired: the daemon will not start on this home again, however it is elected.
    expect(readDaemonRetirement(l.home)).toMatchObject({ handoverId: HANDOVER, conversionDigest: report.digest });
    await expect(elect(l.home).then(({ daemon, lock }) => daemon.stop().then(() => lock.release()))).rejects.toMatchObject({ code: 'ORK_DAEMON_RETIRED' });
    expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);

    // A rerun over the same stopped state is the same conversion; nothing is written twice.
    const again = convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) });
    expect(again.digest).toBe(report.digest);
    expect(again.state.written).toBe(false);
    expect(again.views).toEqual({ written: 0, kept: 1 });
    expect(again.drafts).toMatchObject({ converted: 0, existing: 1 });
  });

  it('refuses while the daemon is elected, or a window is open, and converts nothing', async () => {
    const l = await laptop();
    const { daemon, lock } = await elect(l.home);
    try {
      expect(() => convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) })).toThrow(
        expect.objectContaining({ code: 'ORK_HANDOVER_WRITER_ACTIVE' }),
      );
    } finally {
      await daemon.stop();
      lock.release();
    }
    const window = acquirePermanentLock(join(l.home, 'ui.lock'), () => new OrkError('held', 'ORK_TEST'));
    try {
      expect(() => convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) })).toThrow(/window-open/);
    } finally {
      window.release();
    }
    expect(l.store.readState()).toMatchObject({ ok: true, stored: false });
    expect(readConversionRecord(l.store, HANDOVER)).toBeNull();
    expect(readDaemonRetirement(l.home)).toBeNull();
  });

  it('never converts over device state it did not write, and refuses an unfinished local-state migration or a newer schema', async () => {
    const l = await laptop();
    l.store.patchState({ preferences: { terminalWidth: 300 } });
    expect(() => convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) })).toThrow(
      expect.objectContaining({ code: 'ORK_HANDOVER_CONVERTED' }),
    );
    expect(readDaemonRetirement(l.home)).toBeNull();

    const m = await laptop();
    mkdirSync(join(m.home, 'migrations', 'unfinished'), { recursive: true });
    writeFileSync(join(m.home, 'migrations', 'unfinished', 'local-state.json'), JSON.stringify({ ork: 'local-state', version: 1, completedAt: null }));
    expect(() => convertDeviceState({ home: m.home, handoverId: HANDOVER, store: m.store, associations: associations(m) })).toThrow(/migration-unfinished/);

    const s = await laptop();
    const db = new Database(localStatePath(s.home));
    db.query("insert into ork_schema_ledger (name, timestamp) values ('0007_from_a_newer_build', ?)").run(new Date().toISOString());
    db.close();
    const before = sha(localStatePath(s.home));
    expect(() => convertDeviceState({ home: s.home, handoverId: HANDOVER, store: s.store, associations: associations(s) })).toThrow(/schema/);
    expect(sha(localStatePath(s.home))).toBe(before);
  });
});

describe('another attempt after an abandoned handover', () => {
  const SECOND = '01M48YYYYYYYYYYYYYYYYYYYY2';
  const GRAPH2 = '01M48ZZZZZZZZZZZZZZZZZZZZ2';

  /** The first handover's record on this home, as `resume-original` leaves it. */
  const resumedRecord = (l: Laptop, completed: boolean): HandoverRecord => ({
    ork: 'handover',
    v: 1,
    handoverId: HANDOVER,
    serviceId: SERVICE,
    graphId: GRAPH,
    checkout: l.mapped,
    commonDir: join(l.mapped, '.git'),
    branch: 'orchestrator',
    capture: { dir: join(l.home, 'capture'), manifestDigest: 'd'.repeat(64), bundleSha256: 'b'.repeat(64) },
    phase: 'resumed-original',
    fence: null,
    routing: { profileId: 'htpc', checkout: l.mapped, at: '2026-10-07T00:00:00.000Z' },
    conversion: { digest: readConversionRecord(l.store, HANDOVER)!.digest, at: '2026-10-07T00:00:00.000Z', previousDesktopMode: 'legacy' },
    resumedOriginal: { at: '2026-10-07T00:00:01.000Z', abandonedAt: '2026-10-07T00:00:00.500Z', ...(completed ? { completedAt: '2026-10-07T00:00:02.000Z' } : {}) },
    updatedAt: '',
  });

  /** The first conversion, its retirement lifted and its routing removed (resume-original), then the checkout routed to the new attempt's graph. */
  function abandonedFirst(l: Laptop) {
    const first = convertDeviceState({ home: l.home, handoverId: HANDOVER, store: l.store, associations: associations(l) });
    expect(liftDaemonRetirement(l.home, HANDOVER)).toBe(true);
    const current = l.store.readRecord('remote-association', l.mapped, readAssociation as never);
    const rerouted = { v: 1, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH2, checkout: l.mapped, verifiedAt: new Date().toISOString() };
    expect(l.store.casRecord('remote-association', l.mapped, current.revision, rerouted, readAssociation as never).ok).toBe(true);
    return first;
  }
  const second = (l: Laptop) => [{ v: 1 as const, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH2, checkout: l.mapped, verifiedAt: '2026-10-07T00:00:00.000Z' }];

  it("converts over exactly the state an abandoned, resumed handover's conversion wrote, keeping that plan and the replaced document", async () => {
    const l = await laptop();
    const first = abandonedFirst(l);
    const firstState = l.store.readState();
    const firstConversion = readConversionRecord(l.store, HANDOVER)!;

    // Not resumed (no record, or not resumed): the device state is not this attempt's to replace.
    expect(() => convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) })).toThrow(expect.objectContaining({ code: 'ORK_HANDOVER_CONVERTED' }));
    writeHandoverRecord(l.home, { ...resumedRecord(l, false), phase: 'converted', resumedOriginal: null });
    expect(() => convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) })).toThrow(expect.objectContaining({ code: 'ORK_HANDOVER_CONVERTED' }));
    // Resumed, but not every step back yet: still not.
    writeHandoverRecord(l.home, resumedRecord(l, false));
    expect(() => convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) })).toThrow(expect.objectContaining({ code: 'ORK_HANDOVER_CONVERTED' }));
    expect(l.store.readState()).toEqual(firstState);
    expect(readDaemonRetirement(l.home)).toBeNull();

    // Resumed on the server's abandon proof: another attempt converts over it.
    writeHandoverRecord(l.home, resumedRecord(l, true));
    const report = convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) });
    expect(report.state).toMatchObject({ written: true, replacedAbandoned: HANDOVER, selected: { serviceId: SERVICE, graphId: GRAPH2 } });
    expect(report.digest).not.toBe(first.digest);
    const state = l.store.readState();
    expect(state.ok && state.state).toMatchObject({
      open: [{ serviceId: SERVICE, graphId: GRAPH2 }],
      selected: { serviceId: SERVICE, graphId: GRAPH2 },
      preferences: { ...DEFAULT_PREFERENCES, terminalWidth: 720, railMode: 'collapsed' },
    });
    // The replaced document is the store's retained previous copy, and the abandoned plan is kept verbatim.
    const previous = l.store.readPreviousState();
    expect(previous.ok && previous.state.open).toEqual([{ serviceId: SERVICE, graphId: GRAPH }]);
    expect(readConversionRecord(l.store, HANDOVER)).toEqual(firstConversion);
    // The new graph's view; the abandoned graph's view is left where it was.
    expect(report.views).toEqual({ written: 1, kept: 0 });
    expect(l.store.readView({ serviceId: SERVICE, graphId: GRAPH2 }).view.tabs).toEqual(tabsAt(l.root));
    expect(l.store.readView({ serviceId: SERVICE, graphId: GRAPH }).revision).not.toBe(0);
    // Retired by the new attempt.
    expect(readDaemonRetirement(l.home)).toMatchObject({ handoverId: SECOND, conversionDigest: report.digest });

    // A rerun is the same conversion and writes nothing twice.
    const again = convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) });
    expect(again.digest).toBe(report.digest);
    expect(again.state).toMatchObject({ written: false, replacedAbandoned: null });
  });

  it('never converts over a state anybody changed after the abandoned conversion wrote it', async () => {
    const l = await laptop();
    abandonedFirst(l);
    writeHandoverRecord(l.home, resumedRecord(l, true));
    l.store.patchState({ preferences: { terminalWidth: 300 } });
    const before = l.store.readState();
    expect(() => convertDeviceState({ home: l.home, handoverId: SECOND, store: l.store, associations: second(l) })).toThrow(expect.objectContaining({ code: 'ORK_HANDOVER_CONVERTED' }));
    expect(l.store.readState()).toEqual(before);
    expect(readDaemonRetirement(l.home)).toBeNull();
  });
});
