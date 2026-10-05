import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { initializeManagedService, SERVICE_MIGRATIONS } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { startApiService, type HealthReport, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { ADMIN, GIT, IDENTITY, READY, RUNNER, lockFree, type Roots } from './recoveryFixture.js';

/**
 * The packaged headless artifact, run as the server would run it (ticket
 * `01M44WR00B`; specification `01M44SZ5ZZ` §9, Testing Decisions "Additive
 * build", "Upgrade/restart").
 *
 * `ORK_HEADLESS_ARTIFACT` names an artifact directory built by
 * `scripts/package-headless.mjs`; without it this suite is skipped. Every
 * process here is `bun <artifact>/api/ork-api.mjs …` — the bundle, its own
 * `host/ork-service-host` resolved through its own build manifest — started
 * with an empty environment, no source checkout on its path, and stopped
 * with a real SIGTERM, as systemd would. The homes are disposable; the
 * graph in them was registered beforehand through the in-memory
 * `FakeGitHub` (the artifact's own configuration names no App). Nothing is
 * installed and no unit, tunnel or ATC service is touched.
 */

const ARTIFACT = process.env.ORK_HEADLESS_ARTIFACT ?? null;
const RUN = READY && ARTIFACT !== null;
const BUN = process.execPath;
const box = mkdtempSync(join(tmpdir(), 'ork-artifact-'));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  rmSync(box, { recursive: true, force: true });
});

let n = 0;
const fresh = (name: string): string => {
  const dir = join(box, `${name}-${(n += 1)}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};
const cleanEnv = (): NodeJS.ProcessEnv => ({ PATH: '/usr/bin:/bin', HOME: fresh('home'), LANG: 'C.UTF-8' });

function roots(): Roots {
  const base = fresh('svc');
  const r = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(r.home, { mode: 0o700 });
  mkdirSync(r.hostState, { mode: 0o700 });
  return r;
}

/** `ork-api …` from an artifact directory; returns its exit code and output. */
function cli(artifact: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(BUN, [join(artifact, 'api/ork-api.mjs'), ...args], { encoding: 'utf8', env: cleanEnv(), cwd: box });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, stdout: e.stdout, stderr: e.stderr };
  }
}

function writeConfig(r: Roots): string {
  const path = join(fresh('cfg'), 'config.json');
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      home: r.home,
      hostState: r.hostState,
      git: GIT,
      identity: IDENTITY,
      http: { hostname: '127.0.0.1', port: 0 },
      health: { hostname: '127.0.0.1', port: 0 },
      heldRetry: { initialSeconds: 1, maxSeconds: 1 },
    }),
    { mode: 0o600 },
  );
  return path;
}

interface Served {
  child: ChildProcess;
  lines: Array<Record<string, any>>;
  health: number;
  exited: Promise<number | null>;
}

async function until<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function serveFrom(artifact: string, config: string): Promise<Served> {
  const child = spawn(BUN, [join(artifact, 'api/ork-api.mjs'), 'serve', '--config', config], { env: cleanEnv(), cwd: box, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const lines: Array<Record<string, any>> = [];
  let buffered = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    let nl = buffered.indexOf('\n');
    while (nl >= 0) {
      lines.push(JSON.parse(buffered.slice(0, nl)));
      buffered = buffered.slice(nl + 1);
      nl = buffered.indexOf('\n');
    }
  });
  child.stderr!.resume();
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  const listening = await until(() => lines.find((l) => l.event === 'listening'));
  return { child, lines, health: listening.health, exited };
}

async function health(s: Served, path: '/livez' | '/readyz'): Promise<{ status: number; body: HealthReport }> {
  const reply = await fetch(`http://127.0.0.1:${s.health}${path}`);
  return { status: reply.status, body: (await reply.json()) as HealthReport };
}

const settled = (s: Served): Promise<{ status: number; body: HealthReport }> =>
  until(async () => {
    const r = await health(s, '/readyz');
    return r.body.state === 'starting' ? null : r;
  });

async function sigterm(s: Served): Promise<number | null> {
  s.child.kill('SIGTERM');
  return s.exited;
}

/** A home with one registered, activated graph and a read/write key, prepared by this source build and then stopped. */
async function prepared(): Promise<{ r: Roots; graphId: string; generation: string; writer: IssuedKey }> {
  const r = roots();
  initializeManagedService(r);
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const { service } = await startApiService({ ...r, runner: RUNNER!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0 });
  const reg = await service!.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await adminRequest(join(r.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'artifact-writer', tier: 'read-write' })) as IssuedKey;
  await service!.stop();
  return { r, graphId: reg.registration.graphId, generation: act.generation, writer };
}

async function create(port: number, graphId: string, generation: string, token: string, title: string) {
  const reply = await fetch(`http://127.0.0.1:${port}/v1/graphs/${graphId}/operations/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ expectGeneration: generation, operationId: randomUUID(), type: 'feature', title }),
  });
  return { status: reply.status, body: (await reply.json()) as Record<string, any> };
}

const httpPort = (s: Served): number => s.lines.find((l) => l.event === 'started')!.ports.http as number;
const status = (r: Roots) => adminRequest(join(r.hostState, ADMIN_SOCKET_NAME), 'service.status', {}) as Promise<Record<string, any>>;
const allLocksFree = (r: Roots, graphId?: string): boolean =>
  [join(r.home, 'service.lock'), join(r.hostState, 'host.lock'), ...(graphId === undefined ? [] : [join(r.home, 'graphs', graphId, 'graph.lock')])].every(lockFree);

/** A copy of the artifact, changed by `alter`: a damaged or mismatched install. */
function variant(alter: (dir: string) => void): string {
  const dir = join(fresh('artifact'), 'ork-api');
  cpSync(ARTIFACT!, dir, { recursive: true });
  alter(dir);
  return dir;
}

describe.skipIf(!RUN)('the packaged artifact is identified and self-contained', () => {
  it('its files match its manifest; it is locked to this runtime and carries no Tauri/WebKit', () => {
    const verified = cli(ARTIFACT!, ['artifact', 'verify', '--json']);
    expect(verified.code, verified.stderr).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true, problems: [] });
    const manifest = JSON.parse(readFileSync(join(ARTIFACT!, 'artifact-manifest.json'), 'utf8'));
    const build = JSON.parse(readFileSync(join(ARTIFACT!, 'ork-build.json'), 'utf8'));
    expect(manifest.buildId).toBe(build.id);
    expect(manifest.runtime).toEqual({ bun: Bun.version, platform: process.platform, arch: process.arch });
    expect(manifest.exclusions).toMatchObject({ tauri: false, webkit: false });
    expect(JSON.stringify([manifest.native.dependencies, manifest.api.packages])).not.toMatch(/tauri|webkit|wry|gtk/i);
    expect(manifest.files.map((f: { path: string }) => f.path)).toEqual(
      expect.arrayContaining(['api/ork-api.mjs', 'host/ork-service-host', 'ork-build.json', 'examples/ork-api.service', 'examples/README.md']),
    );
    // The bundle names no build machine path: it runs from wherever it is installed.
    expect(readFileSync(join(ARTIFACT!, 'api/ork-api.mjs'), 'utf8')).not.toContain(process.cwd());
  });
});

describe.skipIf(!RUN)('the packaged service: start, health, restart, drain, upgrade', () => {
  it('serves from the artifact alone; SIGTERM drains and exits 0; restart changes the epoch and keeps the generation', async () => {
    const { r, graphId, generation, writer } = await prepared();
    const config = writeConfig(r);
    const first = await serveFrom(ARTIFACT!, config);
    const ready = await settled(first);
    expect([ready.status, ready.body.state, ready.body.graphs.ready]).toEqual([200, 'ready', 1]);
    const st = await status(r);
    expect(st.build.id).toBe(JSON.parse(readFileSync(join(ARTIFACT!, 'ork-build.json'), 'utf8')).id);
    expect(st.diagnosis.graphs[graphId].generation).toBe(generation);
    const made = await create(httpPort(first), graphId, generation, writer.token, 'through the packaged service');
    expect([made.status, made.body.receipt.state]).toEqual([200, 'committed']);
    const epoch1 = ready.body.epoch;

    expect(await sigterm(first)).toBe(0);
    const stopped = first.lines.find((l) => l.event === 'stopped')!;
    expect([stopped.survivors, stopped.holders]).toEqual([0, 0]);
    expect(allLocksFree(r, graphId)).toBe(true);
    // Never a secret in the journal.
    expect(JSON.stringify(first.lines)).not.toContain(writer.token);

    const second = await serveFrom(ARTIFACT!, config);
    const again = await settled(second);
    expect(again.status).toBe(200);
    expect(again.body.epoch).not.toBe(epoch1);
    expect((await status(r)).diagnosis.graphs[graphId].generation).toBe(generation);
    const receipt = await fetch(`http://127.0.0.1:${httpPort(second)}/v1/graphs/${graphId}/operations/${made.body.receipt.operationId}`, {
      headers: { authorization: `Bearer ${writer.token}` },
    });
    expect(((await receipt.json()) as any).result.receipt.state).toBe('committed');
    expect(await sigterm(second)).toBe(0);
  });

  it('an upgrade started early waits held-by-survivors and admits only after the old artifact has drained', async () => {
    const { r, graphId, generation, writer } = await prepared();
    const old = await serveFrom(ARTIFACT!, writeConfig(r));
    expect((await settled(old)).status).toBe(200);
    // The next build, installed in its own directory, started against the same home before the old one stopped.
    const next = variant(() => undefined);
    const upgraded = await serveFrom(next, writeConfig(r));
    const waiting = await settled(upgraded);
    expect([waiting.status, waiting.body.state]).toEqual([503, 'held-by-survivors']);
    // The old artifact is still the one writer.
    expect((await create(httpPort(old), graphId, generation, writer.token, 'old still writes')).body.receipt.state).toBe('committed');
    expect(upgraded.lines.some((l) => l.event === 'started')).toBe(false);

    expect(await sigterm(old)).toBe(0);
    await until(async () => (await health(upgraded, '/readyz')).status === 200);
    expect((await status(r)).diagnosis.graphs[graphId].generation).toBe(generation);
    expect((await create(httpPort(upgraded), graphId, generation, writer.token, 'new writes after drain')).body.receipt.state).toBe('committed');
    expect(await sigterm(upgraded)).toBe(0);
  });

  it('a schema behind this build is maintenance until the artifact migrates it, with a private backup, then ready', async () => {
    const r = roots();
    initializeManagedService({ ...r, migrations: SERVICE_MIGRATIONS.slice(0, -1) });
    const config = writeConfig(r);
    const before = await serveFrom(ARTIFACT!, config);
    const refused = await settled(before);
    expect([refused.status, refused.body.state, (await health(before, '/livez')).status]).toEqual([503, 'maintenance', 200]);
    expect(await sigterm(before)).toBe(0);

    const inspected = cli(ARTIFACT!, ['maintenance', 'inspect', '--home', r.home, '--host-state', r.hostState, '--json']);
    expect(inspected.code, inspected.stderr).toBe(0);
    const report = JSON.parse(inspected.stdout);
    expect(report.database.ledger.missing).toEqual([SERVICE_MIGRATIONS.at(-1)!.name]);
    const backups = fresh('backups');
    const migrated = cli(ARTIFACT!, [
      'maintenance', 'migrate', '--home', r.home, '--host-state', r.hostState,
      '--expect-incarnation', report.database.incarnation, '--expect-sequence', String(report.database.sequence), '--expect-digest', report.database.digest,
      '--backup-dir', backups, '--json',
    ]);
    expect(migrated.code, migrated.stderr).toBe(0);
    const result = JSON.parse(migrated.stdout);
    expect(result.applied).toEqual([SERVICE_MIGRATIONS.at(-1)!.name]);
    expect(statSync(result.backup.path).mode & 0o777).toBe(0o600);

    const after = await serveFrom(ARTIFACT!, config);
    expect((await settled(after)).status).toBe(200);
    expect(await sigterm(after)).toBe(0);
  });

  it('a schema newer than this build is refused and left exactly as it was', async () => {
    const r = roots();
    initializeManagedService({ ...r, migrations: [...SERVICE_MIGRATIONS, { name: '9999-from-a-newer-build', sql: 'create table from_the_future (x integer) strict;' }] });
    const db = (): Buffer => readFileSync(join(r.home, 'service.db'));
    const bytes = db();
    const s = await serveFrom(ARTIFACT!, writeConfig(r));
    const refused = await settled(s);
    expect([refused.status, refused.body.state, refused.body.reasons]).toEqual([503, 'maintenance', ['ORK_SCHEMA_NEWER']]);
    expect(await sigterm(s)).toBe(0);
    expect(db().equals(bytes)).toBe(true);
  });
});

describe.skipIf(!RUN)('a damaged or mismatched install refuses ready and runs no Git', () => {
  it('without its native runner: alive, not ready, nothing owned; verify and config check fail', async () => {
    const broken = variant((dir) => unlinkSync(join(dir, 'host/ork-service-host')));
    const { r } = await prepared();
    const config = writeConfig(r);
    const s = await serveFrom(broken, config);
    const refused = await settled(s);
    expect([refused.status, refused.body.state, refused.body.reasons, (await health(s, '/livez')).status]).toEqual([503, 'maintenance', ['ORK_RUNNER_UNAVAILABLE'], 200]);
    expect(allLocksFree(r)).toBe(true);
    expect(await sigterm(s)).toBe(0);
    const verify = cli(broken, ['artifact', 'verify', '--json']);
    expect([verify.code, JSON.parse(verify.stdout).problems]).toEqual([1, ['host/ork-service-host: missing']]);
    expect(cli(broken, ['config', 'check', '--config', config]).code).toBe(1);
  });

  it('with a runnable native runner from another build (a mixed upgrade): not ready, nothing owned, no Git run', async () => {
    // Still a working runner — one appended byte leaves the ELF runnable — but not the one this artifact was built with.
    const mixed = variant((dir) => {
      const host = join(dir, 'host/ork-service-host');
      writeFileSync(host, Buffer.concat([readFileSync(host), Buffer.from([0])]));
    });
    expect(spawnSync(join(mixed, 'host/ork-service-host'), ['--help'], { encoding: 'utf8' }).error).toBeUndefined();
    const { r, graphId } = await prepared();
    const head = execFileSync(GIT!, ['-C', join(r.home, 'graphs', graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator'], { encoding: 'utf8' });
    const s = await serveFrom(mixed, writeConfig(r));
    const refused = await settled(s);
    expect([refused.status, refused.body.state, refused.body.reasons, (await health(s, '/livez')).status]).toEqual([503, 'maintenance', ['ORK_ARTIFACT_MISMATCH'], 200]);
    expect(s.lines.some((l) => l.event === 'started')).toBe(false);
    expect(allLocksFree(r, graphId)).toBe(true);
    expect(await sigterm(s)).toBe(0);
    expect(execFileSync(GIT!, ['-C', join(r.home, 'graphs', graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator'], { encoding: 'utf8' })).toBe(head);
    expect(cli(mixed, ['config', 'check', '--config', writeConfig(r)]).code).toBe(1);
    // The unmodified artifact over the same home is ready: the refusal was the runner, not the home.
    const own = await serveFrom(ARTIFACT!, writeConfig(r));
    expect((await settled(own)).status).toBe(200);
    expect(await sigterm(own)).toBe(0);
  });

  it('on a runtime other than the locked one: not ready', async () => {
    const other = variant((dir) => {
      const path = join(dir, 'artifact-manifest.json');
      const m = JSON.parse(readFileSync(path, 'utf8'));
      chmodSync(path, 0o644);
      writeFileSync(path, JSON.stringify({ ...m, runtime: { ...m.runtime, bun: '0.0.0' } }));
    });
    const { r } = await prepared();
    const s = await serveFrom(other, writeConfig(r));
    const refused = await settled(s);
    expect([refused.status, refused.body.reasons]).toEqual([503, ['ORK_RUNTIME_UNSUPPORTED']]);
    expect(allLocksFree(r)).toBe(true);
    expect(await sigterm(s)).toBe(0);
  });

  it('a configuration others can write is refused before anything starts', () => {
    const r = roots();
    const config = writeConfig(r);
    chmodSync(config, 0o666);
    const checked = cli(ARTIFACT!, ['config', 'check', '--config', config]);
    expect(checked.code).toBe(1);
    expect(checked.stderr).toMatch(/must not be writable by group or others/);
  });
});
