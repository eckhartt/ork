import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_MIGRATION_INCOMPLETE,
  ORK_SERVICE_MAINTENANCE,
  OrkStore,
  artifactBuild,
  assessMigration,
  findMigration,
  homeLockPath,
  homeSocketPath,
  listMigrations,
  localStatePath,
  readCutoverRecord,
  readFence,
  writeFence,
  type MaintenanceFence,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * A cutover that stops for explicit recovery, and the command that continues
 * it (`01M21W8AJ4`), at the daemon client boundary.
 *
 * The cutover ticket before this one proved that a cutover which merely *died*
 * resumes when the operation runs again. This one is about the other kind of
 * stop — the one decision 9 asks for by name: "any unexpected head, dirty
 * worktree, changed identity, or unrecognized partial state stops for explicit
 * recovery". Three things have to be true of that stop and none of them was
 * before:
 *
 * - the home stays in maintenance **across restarts**, because decision 2's
 *   table says a failed maintenance does, and a `failed` record that read as
 *   history left a home back in `ready` with every repository still fenced;
 * - an ordinary re-run of the cutover does **not** walk past it, because a
 *   stop exists to be looked at;
 * - and there is a command that continues it by name, which is what a `failed`
 *   record had none of.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: 120_000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-ork-build': BUILD,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('rpc timeout')));
    req.end(payload);
  });
}

const ok = (response: RpcResponse): unknown => {
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return (response as { ok: true; result: unknown }).result;
};

const refusal = (response: RpcResponse): { code: string; message: string } => {
  expect(response.ok, JSON.stringify(response)).toBe(false);
  return (response as { ok: false; error: { code: string; message: string } }).error;
};

interface Home {
  home: string;
  socket: string;
  daemon: OrkDaemon;
  fd: number;
}

/** An elected service on a home of this test's own. */
async function elect(name: string): Promise<Home> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const fd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(fd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: fd });
  daemons.push(daemon);
  return { home, socket: homeSocketPath(daemon.home), daemon, fd };
}

/** The same home, served again: what a restart of the service is. */
async function restart(existing: Home): Promise<Home> {
  await existing.daemon.stop().catch(() => {});
  const daemon = await OrkDaemon.start({ ui: false, home: existing.home, homeLockFd: existing.fd });
  daemons.push(daemon);
  return { ...existing, daemon, socket: homeSocketPath(daemon.home) };
}

async function session(socketPath: string): Promise<string> {
  const opened = ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
  return opened.session;
}

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
  });
  return stdout.trim();
}

interface Legacy {
  repo: string;
  commonDir: string;
  dataDir: string;
  node: string;
}

/** A repository as the previous build left it: format 2, a claim, a layout document. */
async function makeLegacyRepo(name: string, layout: Record<string, unknown>): Promise<Legacy> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await gitIn(repo, 'commit', '--allow-empty', '-m', 'init');
  const store = await OrkStore.init(repo);
  const node = await store.createNode({ type: 'feature', title: `a ticket in ${name}` });
  await store.acquireClaim(node.fm.id, 'an-old-worker');
  const dataDir = store.dataDir;
  await mkdir(join(dataDir, 'layout'), { recursive: true });
  await writeFile(join(dataDir, 'layout', 'main.json'), JSON.stringify(layout, null, 2) + '\n');
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await gitIn(dataDir, 'add', '-A');
  await gitIn(dataDir, 'commit', '--quiet', '-m', 'chore: a branch from before the cutover');
  return { repo, commonDir: await realpath(join(repo, '.git')), dataDir, node: node.fm.id };
}

async function writeRecents(entries: { path: string; name: string; lastOpened: string }[]): Promise<string> {
  const path = join(box, `recents-${(n += 1)}.json`);
  await writeFile(path, JSON.stringify({ version: 1, repos: entries }, null, 2) + '\n');
  return path;
}

/** The one cutover record this home has. */
function cutoverOf(home: string) {
  const found = listMigrations(home).find((entry) => entry.kind === 'cutover');
  expect(found, `no cutover record under ${home}`).toBeDefined();
  return found!;
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-cutover-recovery-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('a cutover that stops for explicit recovery', () => {
  it('stays stopped across a restart, refuses an ordinary re-run, and resumes by name', async () => {
    const service = await elect('recovery');
    const alpha = await makeLegacyRepo('alpha', { split: { width: 640 }, rail: { mode: 'collapsed' } });
    const beta = await makeLegacyRepo('beta', { split: { width: 100 } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: beta.repo, name: 'beta', lastOpened: '2026-09-01T12:00:00.000Z' },
    ]);

    // Beta's worktree is dirty, so the first run stages both repositories,
    // converts alpha and then refuses beta before it fences anything.
    await writeFile(join(beta.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');
    const id = await session(service.socket);
    const first = refusal(await rpc(service.socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(first.message).toContain('uncommitted changes');
    const migration = cutoverOf(service.home);
    expect(migration.state).toBe('staged');

    // Now beta looks like a conversion that died mid-flight and came back to a
    // branch that moved: a fence of this home's at `prepared`, naming a head
    // the branch is not at. That is decision 9's "unexpected head", and it is
    // the stop this whole test is about.
    await rm(join(beta.dataDir, 'nodes', 'a-stray-file.md'));
    const fence: MaintenanceFence = {
      ork: 'migration',
      version: 1,
      migration: migration.id,
      home: service.home,
      scope: 'initial',
      fingerprint: null,
      branch: 'orchestrator',
      head: '0'.repeat(40),
      inventory: null,
      targetFormat: 3,
      phase: 'prepared',
      at: new Date().toISOString(),
    };
    writeFence(beta.commonDir, fence);

    const stopped = refusal(await rpc(service.socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(stopped.code).toBe(ORK_MIGRATION_INCOMPLETE);
    expect(stopped.message).toMatch(/stopped for explicit recovery/);
    expect(stopped.message).toMatch(/every file is preserved/);

    // The record says where it stopped as well as that it did, which is the
    // half a resume needs and the half a `failed` state used to throw away.
    const record = readCutoverRecord(migration.dir)!;
    expect(record.state).toBe('failed');
    expect(record.stoppedAt).toBe('staged');
    expect(record.error).toMatch(/explicit recovery/);

    // An ordinary re-run does not walk past it. It names the two commands.
    const refused = refusal(await rpc(service.socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(refused.code).toBe(ORK_MIGRATION_INCOMPLETE);
    expect(refused.message).toMatch(new RegExp(`ork migrate status ${migration.id}`));
    expect(refused.message).toMatch(new RegExp(`ork migrate resume ${migration.id}`));

    // And it survives a restart: the home comes back in maintenance, not
    // ready-with-everything-fenced.
    const restarted = await restart(service);
    const after = await session(restarted.socket);
    const denied = refusal(await rpc(restarted.socket, { op: 'state.read', args: [], session: after }));
    expect(denied.code).toBe(ORK_SERVICE_MAINTENANCE);
    expect(denied.message).toMatch(/initial cutover/);
    expect(denied.message).toMatch(/ork migrate resume/);

    // The manifest answers throughout, and it answers with a stop: the fence
    // records a head the branch is not at.
    const assessment = await assessMigration({
      home: restarted.home,
      migration: findMigration(restarted.home, migration.id),
    });
    expect(assessment.verdict).toBe('stop');

    // A claim taken on alpha since its conversion, which the resume must not
    // clear: "do not repeat claim clearing on subsequently created work".
    expect(readFence(alpha.commonDir).kind).toBe('none');
    const store = await OrkStore.open(alpha.repo);
    const fresh = await store.createNode({ type: 'feature', title: 'work that happened since' });
    await store.acquireClaim(fresh.fm.id, 'a-new-worker');

    // The operator deals with the reason — here, the fence that names a head
    // nothing has — and continues it by name.
    await rm(join(beta.commonDir, 'ork', 'migration.json'));
    const report = ok(
      await rpc(restarted.socket, { op: 'cutover.start', args: [{ recents, resume: true }], session: after }),
    ) as { state: string; resumed: boolean; published: { registrations: number } | null };
    expect(report.state).toBe('ready');
    expect(report.resumed).toBe(true);
    expect(report.published?.registrations).toBe(2);

    // The imports were not lost: alpha's 640px panel is still the seed, read
    // out of staging rows written before either conversion ran.
    const state = ok(await rpc(restarted.socket, { op: 'state.read', args: [], session: after })) as {
      preferences: { panelWidth: number; railMode: string };
    };
    expect(state.preferences.panelWidth).toBe(640);
    expect(state.preferences.railMode).toBe('collapsed');

    // And the claim taken since is untouched.
    const reopened = await OrkStore.open(alpha.repo);
    const node = await reopened.getNode(fresh.fm.id);
    expect((node.fm.meta as Record<string, unknown> | undefined)?.claimed).toBe('a-new-worker');

    // The record is finished, and a status read of it says so without a
    // service being involved at all.
    expect(cutoverOf(restarted.home).finished).toBe(true);
  }, 300_000);
});

describe('a resume publishes imports or it stops; it never publishes defaults', () => {
  it('refuses to publish when the staging rows its record names are gone', async () => {
    const service = await elect('imports');
    const alpha = await makeLegacyRepo('lost-alpha', { split: { width: 903 } });
    const beta = await makeLegacyRepo('lost-beta', { split: { width: 100 } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'lost-alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: beta.repo, name: 'lost-beta', lastOpened: '2026-09-01T12:00:00.000Z' },
    ]);
    await writeFile(join(beta.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');

    const id = await session(service.socket);
    refusal(await rpc(service.socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    const migration = cutoverOf(service.home);
    expect(migration.state).toBe('staged');

    // The database is lost and rebuilt — restored from somewhere, or removed
    // by hand after a corruption. The staging rows go with it, and the legacy
    // sources they were parsed from have already been converted away: alpha's
    // layout document no longer holds the keys the seed came from.
    await service.daemon.stop();
    await rm(localStatePath(service.home), { force: true });
    await rm(`${localStatePath(service.home)}-wal`, { force: true });
    await rm(`${localStatePath(service.home)}-shm`, { force: true });
    const restarted = await restart(service);
    expect(existsSync(localStatePath(restarted.home))).toBe(true);

    await rm(join(beta.dataDir, 'nodes', 'a-stray-file.md'));
    const after = await session(restarted.socket);
    const stopped = refusal(
      await rpc(restarted.socket, { op: 'cutover.start', args: [{ recents, resume: true }], session: after }),
    );
    expect(stopped.code).toBe(ORK_MIGRATION_INCOMPLETE);
    expect(stopped.message).toMatch(/staging rows are gone/);
    expect(stopped.message).toMatch(/rather than publishing defaults/);

    // Nothing was published over the top, and there is nothing left to import
    // from: alpha's conversion removed the legacy preferences document once
    // the last migrated key came out of it, which is why staging happens
    // before any conversion and why losing those rows is a stop.
    expect(existsSync(join(alpha.dataDir, 'layout', 'main.json'))).toBe(false);
  }, 300_000);
});
