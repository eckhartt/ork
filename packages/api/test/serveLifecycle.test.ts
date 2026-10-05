import { Database } from 'bun:sqlite';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { initializeManagedService, SERVICE_MIGRATIONS, type Migration } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import {
  ARTIFACT_HOST,
  GraphRefusal,
  parseServeConfig,
  preStartRefusals,
  type ArtifactManifest,
  type StartProbe,
  serve,
  type AuthorityFaults,
  type HealthReport,
  type IssuedKey,
  type ServeConfig,
  type ServeLogRecord,
  type ServeProcess,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { ADMIN, GIT, IDENTITY, READY, lockFree, makeRoots, type Roots } from './recoveryFixture.js';

/**
 * The service as a supervised process, in process (ticket `01M44WR00B`;
 * specification `01M44SZ5ZZ` §9, Testing Decisions "Upgrade/restart"): the
 * health listener's liveness against readiness in every state that must
 * refuse ready, the epoch across ordinary restart with the generation kept,
 * waiting for survivors without takeover, and the order of a graceful stop.
 *
 * Disposable homes only: real managed state, witness and SQLite, this
 * build's native runner and Git, a registered graph through the in-memory
 * `FakeGitHub`, loopback listeners on free ports. The packaged artifact's
 * own process lifecycle is `test/headlessArtifact.test.ts`.
 */

const running: ServeProcess[] = [];
const holders: ChildProcess[] = [];
afterAll(async () => {
  for (const h of holders) {
    try {
      process.kill(-h.pid!, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  for (const p of running) await p.stop().catch(() => {});
});

function configFor(roots: Roots, extra: Partial<ServeConfig> = {}): ServeConfig {
  return parseServeConfig({
    version: 1,
    home: roots.home,
    hostState: roots.hostState,
    git: GIT,
    identity: IDENTITY,
    http: { hostname: '127.0.0.1', port: 0 },
    health: { hostname: '127.0.0.1', port: 0 },
    heldRetry: { initialSeconds: 1, maxSeconds: 1 },
    reconcileIntervalSeconds: 0,
    ...extra,
  });
}

function start(roots: Roots, options: { gh?: FakeGitHub; faults?: AuthorityFaults; log?: ServeLogRecord[] } = {}): ServeProcess {
  const p = serve({
    config: configFor(roots),
    log: (r) => options.log?.push(r),
    adjust: (o) => ({ ...o, github: options.gh ?? new FakeGitHub(), ...(options.faults === undefined ? {} : { authorityFaults: options.faults }) }),
  });
  running.push(p);
  return p;
}

async function health(p: ServeProcess, path: '/livez' | '/readyz'): Promise<{ status: number; body: HealthReport }> {
  const reply = await fetch(`${p.health.url}${path}`);
  return { status: reply.status, body: (await reply.json()) as HealthReport };
}

async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const initialized = (migrations?: readonly Migration[]): Roots => {
  const roots = makeRoots();
  initializeManagedService({ ...roots, ...(migrations === undefined ? {} : { migrations }) });
  return roots;
};

async function registered(p: ServeProcess, gh: FakeGitHub): Promise<{ graphId: string; generation: string; writer: IssuedKey }> {
  const service = p.service!;
  const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await adminRequest(join(service.managed.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: `w-${randomUUID().slice(0, 6)}`, tier: 'read-write' })) as IssuedKey;
  void gh;
  return { graphId: reg.registration.graphId, generation: act.generation, writer };
}

const fakeHub = (): FakeGitHub => new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
const locks = (roots: Roots, graphId?: string): string[] => [
  join(roots.home, 'service.lock'),
  join(roots.hostState, 'host.lock'),
  ...(graphId === undefined ? [] : [join(roots.home, 'graphs', graphId, 'graph.lock')]),
];

describe.skipIf(!READY)('liveness is not readiness', () => {
  it('ready only with ownership, admitted metadata and graphs; an ordinary restart changes the epoch and keeps the generation', async () => {
    const roots = initialized();
    const gh = fakeHub();
    const log: ServeLogRecord[] = [];
    const first = start(roots, { gh, log });
    await first.firstAttempt;
    const ready = await health(first, '/readyz');
    expect([ready.status, ready.body.ready, ready.body.state, ready.body.reasons]).toEqual([200, true, 'ready', []]);
    const { graphId, generation, writer } = await registered(first, gh);
    const created = await first.service!.graphs.invoke(first.service!.keys.authenticate(writer.token), graphId, 'create', {
      expectGeneration: generation,
      operationId: randomUUID(),
      type: 'feature',
      title: 'before restart',
    });
    const live = await health(first, '/livez');
    expect([live.status, live.body.graphs]).toEqual([200, { total: 1, ready: 1, needsRecovery: 0, heldBySurvivors: 0, writesClosed: 0 }]);
    // Safe for an unauthenticated loopback reader: no graph ID, generation, path or message anywhere.
    expect(JSON.stringify(live.body)).not.toMatch(new RegExp(`${graphId}|${generation}|${roots.home}|message`));
    const epoch1 = live.body.epoch;
    const drained = await first.stop();
    expect(locks(roots, graphId).every(lockFree)).toBe(true);
    expect(drained!.home.holders.holders).toEqual([]);

    const second = start(roots, { gh });
    await second.firstAttempt;
    const again = await health(second, '/readyz');
    expect([again.status, again.body.state]).toEqual([200, 'ready']);
    expect(again.body.epoch).not.toBe(epoch1);
    expect(second.service!.epoch).toBe(again.body.epoch);
    // The authority generation is the graph's, not the process's: ordinary restart keeps it.
    expect(second.service!.managed.generation(graphId)).toBe(generation);
    expect(second.service!.graphs.receipt(graphId, created.receipt!.operationId).result).toMatchObject({ receipt: { state: 'committed' } });
    // The owner's full view carries what health may not: the generation, the epoch and the artifact build.
    const status = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'service.status', {})) as Record<string, any>;
    expect(status.epoch).toBe(again.body.epoch);
    expect(status.diagnosis.graphs[graphId].generation).toBe(generation);
    expect(status.readiness.ready).toBe(true);
    expect(JSON.stringify(status)).not.toMatch(new RegExp(writer.token));
    expect(log.filter((r) => r.source === 'serve').map((r) => r.event)).toEqual(['listening', 'started', 'stopping', 'stopped']);
    await second.stop();
  });

  it('refuses ready, alive, when not initialized, at a newer schema, or with a witness mismatch — and changes nothing', async () => {
    // Never initialized: ordinary start never initializes.
    const bare = makeRoots();
    const p1 = start(bare);
    await p1.firstAttempt;
    const r1 = await health(p1, '/readyz');
    expect([r1.status, r1.body.state, r1.body.reasons, (await health(p1, '/livez')).status]).toEqual([503, 'maintenance', ['ORK_NOT_INITIALIZED'], 200]);
    await p1.stop();
    expect(execFileSync('ls', ['-A', bare.home], { encoding: 'utf8' })).toBe('');

    // Written by a newer build: never downgraded, reset or adopted.
    const future: Migration = { name: '9999-from-a-newer-build', sql: 'create table from_the_future (x integer) strict;' };
    const newer = initialized([...SERVICE_MIGRATIONS, future]);
    const ledger = () => {
      const db = new Database(join(newer.home, 'service.db'), { readonly: true });
      try {
        return db.query('select name from ork_migration_ledger order by position').all();
      } finally {
        db.close();
      }
    };
    const before = ledger();
    const p2 = start(newer);
    await p2.firstAttempt;
    const r2 = await health(p2, '/readyz');
    expect([r2.status, r2.body.state, r2.body.reasons]).toEqual([503, 'maintenance', ['ORK_SCHEMA_NEWER']]);
    await p2.stop();
    expect(ledger()).toEqual(before);

    // The witness no longer describes the database: no admission until controlled recovery.
    const tampered = initialized();
    const witness = join(tampered.hostState, 'witness', 'service.witness.json');
    const w = JSON.parse(readFileSync(witness, 'utf8'));
    writeFileSync(witness, JSON.stringify({ ...w, digest: w.digest.replace(/^./, (c: string) => (c === '0' ? '1' : '0')) }));
    const p3 = start(tampered);
    await p3.firstAttempt;
    const r3 = await health(p3, '/readyz');
    expect([r3.status, r3.body.state, r3.body.reasons]).toEqual([503, 'maintenance', ['ORK_RECOVERY_REQUIRED']]);
    expect(p3.service).toBeNull();
    await p3.stop();
  });

  it('a graph a newer build wrote (unsupported format, moved head) is needs-recovery: not ready, other service still answers', async () => {
    const roots = initialized();
    const gh = fakeHub();
    const p = start(roots, { gh });
    await p.firstAttempt;
    const { graphId } = await registered(p, gh);
    await p.stop();
    // Outside the stopped service, a newer format lands on the data branch.
    const worktree = join(roots.home, 'graphs', graphId, 'repo', '.git', 'ork', 'worktree');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const manifest = JSON.parse(readFileSync(join(worktree, 'manifest.json'), 'utf8'));
    writeFileSync(join(worktree, 'manifest.json'), `${JSON.stringify({ ...manifest, format: 5 })}\n`);
    execFileSync(GIT!, ['-C', worktree, '-c', 'user.name=newer', '-c', 'user.email=newer@example.invalid', 'commit', '--quiet', '--no-verify', '-am', 'format 5'], { env });

    const again = start(roots, { gh });
    await again.firstAttempt;
    const r = await health(again, '/readyz');
    expect([r.status, r.body.state, r.body.graphs.needsRecovery]).toEqual([503, 'needs-recovery', 1]);
    expect(r.body.reasons).toEqual(expect.arrayContaining(['ORK_GRAPH_FORMAT_UNSUPPORTED']));
    expect(again.service).not.toBeNull();
    await again.stop();
  });

  it('writes closed on an uncertain outcome are not ready until reconciled', async () => {
    const roots = initialized();
    const gh = fakeHub();
    let uncertain = false;
    const faults: AuthorityFaults = {
      outcome: (_id, o) =>
        uncertain && o.outcome === 'committed'
          ? { outcome: 'uncertain', error: new GraphRefusal('fixture', 'ORK_RECOVERY_REQUIRED'), parentRevision: o.parentRevision, observedRevision: null }
          : o,
    };
    const p = start(roots, { gh, faults });
    await p.firstAttempt;
    const { graphId, generation, writer } = await registered(p, gh);
    uncertain = true;
    await p.service!.graphs
      .invoke(p.service!.keys.authenticate(writer.token), graphId, 'create', { expectGeneration: generation, operationId: randomUUID(), type: 'feature', title: 'uncertain' })
      .catch(() => undefined);
    const r = await health(p, '/readyz');
    expect([r.status, r.body.state, r.body.graphs.writesClosed, r.body.reasons]).toEqual([503, 'needs-recovery', 1, ['ORK_RECOVERY_REQUIRED']]);
    await p.stop();
    // Restart reconciliation proves the commit from its marker and reopens writes.
    const again = start(roots, { gh });
    await again.firstAttempt;
    expect((await health(again, '/readyz')).body.state).toBe('ready');
    await again.stop();
  });
});

describe.skipIf(!READY)('ownership: survivors are waited for, never taken over', () => {
  it('a held home is held-by-survivors and retried; the service admits only after the holder exits', async () => {
    const roots = initialized();
    // Something that outlived its owner still holds the home lock (as a surviving Git descendant would).
    // `-o`: only flock itself holds it (its sleep does not inherit the lock), so ending flock ends the hold.
    const holder = spawn('flock', ['-o', join(roots.home, 'service.lock'), 'sleep', '60'], { stdio: 'ignore', detached: true });
    holders.push(holder);
    await until(() => !lockFree(join(roots.home, 'service.lock')));
    const log: ServeLogRecord[] = [];
    const p = start(roots, { log });
    await p.firstAttempt;
    const held = await health(p, '/readyz');
    expect([held.status, held.body.state, held.body.reasons, (await health(p, '/livez')).status]).toEqual([503, 'held-by-survivors', ['ORK_SERVICE_HELD'], 200]);
    expect(p.service).toBeNull();
    // It keeps waiting: still held after more than one retry.
    await until(() => log.filter((r) => r.event === 'held').length >= 2);
    expect(p.service).toBeNull();
    process.kill(-holder.pid!, 'SIGTERM');
    await until(async () => (await health(p, '/readyz')).status === 200);
    expect(p.service).not.toBeNull();
    await p.stop();
  });

  it('a second process on the same home never admits while the first runs, and takes over cleanly after the first drains', async () => {
    const roots = initialized();
    const gh = fakeHub();
    const first = start(roots, { gh });
    await first.firstAttempt;
    const { graphId, generation } = await registered(first, gh);
    // Another configuration's health port, the same home: an upgrade started too early.
    const second = start(roots, { gh });
    await second.firstAttempt;
    const r = await health(second, '/readyz');
    expect([r.status, r.body.state]).toEqual([503, 'held-by-survivors']);
    expect(r.body.reasons.some((c) => c === 'ORK_HOST_STATE_HELD' || c === 'ORK_SERVICE_HELD')).toBe(true);
    expect((await health(first, '/readyz')).body.ready).toBe(true);
    await first.stop();
    await until(async () => (await health(second, '/readyz')).status === 200);
    expect(second.service!.managed.generation(graphId)).toBe(generation);
    await second.stop();
  });
});

describe.skipIf(!READY)('graceful stop', () => {
  it('closes admission, lets the committing write finish, then drains and releases ownership; health closes last', async () => {
    const roots = initialized();
    const gh = fakeHub();
    let hold: { id: string; reached: () => void; release: Promise<void> } | null = null;
    const faults: AuthorityFaults = {
      beforeMutation: async (id) => {
        if (hold !== null && hold.id === id) {
          hold.reached();
          await hold.release;
        }
      },
    };
    const p = start(roots, { gh, faults });
    await p.firstAttempt;
    const { graphId, generation, writer } = await registered(p, gh);
    const principal = p.service!.keys.authenticate(writer.token);
    let reached!: () => void;
    let release!: () => void;
    const atMutation = new Promise<void>((r) => (reached = r));
    const operationId = randomUUID();
    hold = { id: operationId, reached, release: new Promise<void>((r) => (release = r)) };
    const committing = p.service!.graphs.invoke(principal, graphId, 'create', { expectGeneration: generation, operationId, type: 'feature', title: 'committing at stop' });
    await atMutation;

    const stopping = p.stop();
    await until(async () => (await health(p, '/readyz')).body.state === 'stopping');
    const r = await health(p, '/readyz');
    expect([r.status, r.body.ready, r.body.reasons]).toEqual([503, false, expect.arrayContaining(['ORK_UNAVAILABLE'])]);
    // New writes are refused; the committing one is not abandoned; ownership is still held.
    await expect(
      p.service!.graphs.invoke(principal, graphId, 'create', { expectGeneration: generation, operationId: randomUUID(), type: 'feature', title: 'too late' }),
    ).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    expect(locks(roots, graphId).some((l) => !lockFree(l))).toBe(true);

    release();
    const answer = await committing;
    expect(answer.receipt).toMatchObject({ state: 'committed', changed: true });
    const drained = await stopping;
    expect([Object.values(drained!.graphs).flatMap((g) => g.survivors), drained!.home.holders.holders]).toEqual([[], []]);
    expect(locks(roots, graphId).every(lockFree)).toBe(true);
    await expect(fetch(`${p.health.url}/livez`)).rejects.toThrow();
    // What was accepted stays accepted.
    const again = start(roots, { gh });
    await again.firstAttempt;
    expect(again.service!.graphs.receipt(graphId, operationId).result).toMatchObject({ receipt: { state: 'committed' } });
    await again.stop();
  });
});

describe('start refuses what it cannot verify, before any lock or Git', () => {
  const HOST = { sha256: 'a'.repeat(64), size: 1000 };
  const manifest = (files = [{ path: ARTIFACT_HOST, sha256: HOST.sha256, size: HOST.size, mode: '0755' }]): ArtifactManifest => ({
    schema: 1,
    artifact: 'ork-api-headless',
    buildId: 'b',
    runtime: { bun: '1.4.2', platform: 'linux', arch: 'x64' },
    files,
  });
  const probe = (over: Partial<StartProbe> = {}): StartProbe => ({
    platform: 'linux',
    arch: 'x64',
    bun: '1.4.2',
    host: '/opt/ork-api/b/host/ork-service-host',
    digest: () => HOST,
    ...over,
  });
  const packaged = { root: '/opt/ork-api/b', manifest: manifest() };
  const codes = (identity: Parameters<typeof preStartRefusals>[0], p: StartProbe) => preStartRefusals(identity, p).map((r) => r.code);

  it('a packaged artifact with its own runner, hashing to its manifest, may start', () => {
    expect(codes(packaged, probe())).toEqual([]);
  });

  it('a runnable runner from another build is a mismatch: different bytes, another path, unreadable, or unlisted', () => {
    expect(codes(packaged, probe({ digest: () => ({ sha256: 'b'.repeat(64), size: HOST.size }) }))).toEqual(['ORK_ARTIFACT_MISMATCH']);
    expect(codes(packaged, probe({ digest: () => ({ sha256: HOST.sha256, size: HOST.size + 1 }) }))).toEqual(['ORK_ARTIFACT_MISMATCH']);
    expect(codes(packaged, probe({ host: '/opt/ork-api/other/host/ork-service-host' }))).toEqual(['ORK_ARTIFACT_MISMATCH']);
    expect(codes(packaged, probe({ digest: () => null }))).toEqual(['ORK_ARTIFACT_MISMATCH']);
    expect(codes({ root: packaged.root, manifest: manifest([]) }, probe())).toEqual(['ORK_ARTIFACT_MISMATCH']);
    expect(codes({ root: null, manifest: manifest() }, probe())).toEqual(['ORK_ARTIFACT_MISMATCH']);
  });

  it('not Linux refuses, from a checkout as well as packaged; a checkout on Linux is not hashed (it has no manifest)', () => {
    const checkout = { root: '/src/ork', manifest: null };
    expect(codes(checkout, probe({ platform: 'darwin', arch: 'arm64' }))).toEqual(['ORK_RUNTIME_UNSUPPORTED']);
    expect(codes(packaged, probe({ platform: 'darwin' }))).toEqual(['ORK_RUNTIME_UNSUPPORTED', 'ORK_RUNTIME_UNSUPPORTED']);
    expect(codes(checkout, probe({ digest: () => null }))).toEqual([]);
    expect(codes(checkout, probe({ host: null }))).toEqual(['ORK_RUNNER_UNAVAILABLE']);
    expect(codes(packaged, probe({ bun: '1.4.3' }))).toEqual(['ORK_RUNTIME_UNSUPPORTED']);
  });
});

describe('the configuration is strict', () => {
  const base = { version: 1, home: '/srv/ork/home', hostState: '/srv/ork/host', git: '/usr/local/bin/git', identity: IDENTITY, http: { hostname: '127.0.0.1', port: 8420 }, health: { hostname: '127.0.0.1', port: 8422 } };
  it('refuses unknown keys, relative paths, non-loopback listeners, shared ports, file transport and publication without an App', () => {
    expect(parseServeConfig(base).reconcileIntervalSeconds).toBe(60);
    for (const bad of [
      { ...base, extra: true },
      { ...base, version: 2 },
      { ...base, home: 'relative/home' },
      { ...base, git: '/usr/local/bin/../bin/git' },
      { ...base, http: { hostname: '0.0.0.0', port: 8420 } },
      { ...base, health: { hostname: '127.0.0.1', port: 8420 } },
      { ...base, publication: { host: 'github.com' } },
      { ...base, github: { appId: '1', privateKeyFile: '/k.pem' }, publication: { host: 'github.com', transport: 'file' } },
      { ...base, github: { appId: '1', privateKeyFile: '/k.pem' }, publication: { host: '/srv/remotes' } },
      { ...base, connector: { issuer: 'https://ork.example.com/x', hostname: '127.0.0.1', port: 8421 } },
      { ...base, http: { hostname: '127.0.0.1', port: 8420, allowedOrigins: ['null'] } },
    ]) {
      expect(() => parseServeConfig(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'ORK_CONFIG' }));
    }
  });

  it('the example configuration shipped with the artifact parses', () => {
    const example = JSON.parse(readFileSync(join(dirname(new URL(import.meta.url).pathname), '../deploy/ork-api.config.example.json'), 'utf8'));
    const parsed = parseServeConfig(example);
    expect(parsed.publication).toEqual({ host: 'github.com', attemptDeadlineSeconds: 120 });
    expect([parsed.http.port, parsed.connector!.port, parsed.health.port]).toEqual([8420, 8421, 8422]);
  });
});
