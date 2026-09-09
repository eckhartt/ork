import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_CLAIM_CONFLICT,
  ORK_CLAIM_TOKEN_MISMATCH,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  type ClaimInfoResult,
  type ClaimResult,
  type NodeSnapshot,
  type ReleaseResult,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * Atomic claims with tokens (`01M21W853G`), through the shared daemon.
 *
 * Release gate 5: "Two concurrent claims have exactly one winner; metadata
 * cannot bypass acquisition/release; stale tokens cannot release a newer
 * claim; restart preserves claims."
 *
 * Everything here goes over a real Unix socket from two independent logical
 * sessions holding two independent handles, because that is the arrangement
 * the guarantee is about: one repository context, one write queue, two
 * clients. A test that called the store twice in one process would prove the
 * queue and nothing about the service in front of it.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];

function rpc(
  socketPath: string,
  body: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: timeoutMs,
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

/** An elected daemon on a home of its own, or on a home given back to it. */
async function elect(home: string): Promise<OrkDaemon> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: lockFd });
  daemons.push(daemon);
  return daemon;
}

async function makeRepo(name: string): Promise<string> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return repo;
}

/** One client: a session, a handle, and a way to send ops through both. */
interface Client {
  session: string;
  handle: string;
  send(op: string, args: unknown[]): Promise<RpcResponse>;
}

async function connect(socket: string, checkout: string): Promise<Client> {
  const opened = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
  const repo = ok(
    await rpc(socket, { op: 'repo.open', args: [{ checkout }], session: opened.session }),
  ) as RepoOpenResult;
  return {
    session: opened.session,
    handle: repo.handle,
    send: (op, args) =>
      rpc(socket, { op, args, session: opened.session, handle: repo.handle }),
  };
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-claims-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('two clients racing for one node', () => {
  it('produces exactly one winner and one ORK_CLAIM_CONFLICT naming the owner', async () => {
    const daemon = await elect(join(box, `home-race-${(n += 1)}`));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('race');
    const first = await connect(socket, repo);
    const second = await connect(socket, repo);
    expect(first.session).not.toBe(second.session);
    expect(first.handle).not.toBe(second.handle);

    const made = ok(
      await first.send('create', [{ type: 'feature', title: 'contested' }]),
    ) as NodeSnapshot;

    // Both requests are in flight before either can have been answered: two
    // sockets, two sessions, one repository queue.
    const [a, b] = await Promise.all([
      first.send('claim', [made.fm.id, 'warboss']),
      second.send('claim', [made.fm.id, 'nob']),
    ]);
    const winners = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const won = (winners[0] as { ok: true; result: ClaimResult }).result;
    const lost = refusal(losers[0]!);
    expect(lost.code).toBe(ORK_CLAIM_CONFLICT);
    // The loser is told who holds it, and it is the winner.
    expect(lost.message).toContain(won.owner);
    expect(['warboss', 'nob']).toContain(won.owner);
    expect(won.token).toMatch(/^[0-9a-f]{64}$/);
    expect(won.node.fm.id).toBe(made.fm.id);

    // And the graph agrees with the winner, whichever it was.
    const read = ok(await second.send('claimInfo', [made.fm.id])) as ClaimInfoResult;
    expect(read.owner).toBe(won.owner);
    expect(read.token).toBe(won.token);
  }, 120_000);

  it('conflicts on a second acquisition under the same label, and inspection recovers it', async () => {
    const daemon = await elect(join(box, `home-same-${(n += 1)}`));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('same-label');
    const client = await connect(socket, repo);
    const made = ok(
      await client.send('create', [{ type: 'feature', title: 'held' }]),
    ) as NodeSnapshot;

    const held = ok(await client.send('claim', [made.fm.id, 'warboss'])) as ClaimResult;
    // The recovery a session must NOT use, proven not to work: re-acquiring
    // under the label you already hold conflicts like anybody else's.
    const again = refusal(await client.send('claim', [made.fm.id, 'warboss']));
    expect(again.code).toBe(ORK_CLAIM_CONFLICT);
    expect(again.message).toContain('warboss');

    // The recovery it must use, proven to work.
    const read = ok(await client.send('claimInfo', [made.fm.id])) as ClaimInfoResult;
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);
  }, 120_000);
});

describe('release through the service', () => {
  it('refuses a stale or absent token and leaves the claim exactly as it was', async () => {
    const daemon = await elect(join(box, `home-stale-${(n += 1)}`));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('stale');
    const mine = await connect(socket, repo);
    const theirs = await connect(socket, repo);
    const made = ok(
      await mine.send('create', [{ type: 'feature', title: 'passed on' }]),
    ) as NodeSnapshot;

    const first = ok(await mine.send('claim', [made.fm.id, 'warboss'])) as ClaimResult;
    ok(await mine.send('release', [made.fm.id, first.token]));
    const second = ok(await theirs.send('claim', [made.fm.id, 'nob'])) as ClaimResult;

    // The old token cannot release the new claim.
    const stale = refusal(await mine.send('release', [made.fm.id, first.token]));
    expect(stale.code).toBe(ORK_CLAIM_TOKEN_MISMATCH);
    expect(stale.message).toContain('nob');
    // Nor can no token at all.
    expect(refusal(await mine.send('release', [made.fm.id, ''])).code).toBe(
      ORK_CLAIM_TOKEN_MISMATCH,
    );
    // Untouched.
    const read = ok(await mine.send('claimInfo', [made.fm.id])) as ClaimInfoResult;
    expect(read.owner).toBe('nob');
    expect(read.token).toBe(second.token);

    // The holder's own token still works, and clears both fields at once.
    const given = ok(await theirs.send('release', [made.fm.id, second.token])) as ReleaseResult;
    expect(given.owner).toBe('nob');
    expect(given.forced).toBe(false);
    expect(given.node.fm.meta?.claimed).toBeUndefined();
    expect(given.node.fm.meta?.claimToken).toBeUndefined();
  }, 120_000);

  it('force-releases explicitly, and says that is what it did', async () => {
    const daemon = await elect(join(box, `home-force-${(n += 1)}`));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('force');
    const client = await connect(socket, repo);
    const made = ok(
      await client.send('create', [{ type: 'feature', title: 'abandoned' }]),
    ) as NodeSnapshot;
    ok(await client.send('claim', [made.fm.id, 'a session that went away']));

    const broken = ok(await client.send('forceRelease', [made.fm.id])) as ReleaseResult;
    expect(broken.forced).toBe(true);
    expect(broken.owner).toBe('a session that went away');
    expect((ok(await client.send('claimInfo', [made.fm.id])) as ClaimInfoResult).owner).toBeNull();
    // It is its own operation on the wire — a normal release cannot become
    // one by accident, because there is no flag on `release` that does this.
    expect(refusal(await client.send('release', [made.fm.id, 'anything'])).code).toBe(
      ORK_CLAIM_TOKEN_MISMATCH,
    );
  }, 120_000);
});

describe('metadata cannot bypass acquisition or release', () => {
  it('refuses setMeta on either protected field, through the service', async () => {
    const daemon = await elect(join(box, `home-meta-${(n += 1)}`));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('meta');
    const client = await connect(socket, repo);
    const made = ok(
      await client.send('create', [{ type: 'feature', title: 'protected' }]),
    ) as NodeSnapshot;

    // Acquisition, bypassed.
    expect(refusal(await client.send('setMeta', [made.fm.id, { claimed: 'warboss' }])).code).toBe(
      'ORK_VALIDATION',
    );
    const held = ok(await client.send('claim', [made.fm.id, 'warboss'])) as ClaimResult;

    // Release, bypassed — the one that would silently succeed if the field
    // were merely stripped instead of refused.
    for (const patch of [{ claimed: null }, { claimToken: null }, { claimToken: 'forged' }]) {
      expect(refusal(await client.send('setMeta', [made.fm.id, patch])).code).toBe(
        'ORK_VALIDATION',
      );
    }
    const read = ok(await client.send('claimInfo', [made.fm.id])) as ClaimInfoResult;
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);

    // And create metadata cannot seed a claim either.
    expect(
      refusal(
        await client.send('create', [
          { type: 'feature', title: 'born claimed', meta: { claimed: 'warboss' } },
        ]),
      ).code,
    ).toBe('ORK_VALIDATION');
  }, 120_000);
});

describe('a claim outlives the service that issued it', () => {
  it('survives a daemon restart with the same owner and the same token', async () => {
    const home = join(box, `home-restart-${(n += 1)}`);
    const repo = await makeRepo('restart');

    const first = await elect(home);
    const before = await connect(homeSocketPath(first.home), repo);
    const made = ok(
      await before.send('create', [{ type: 'feature', title: 'still mine' }]),
    ) as NodeSnapshot;
    const held = ok(await before.send('claim', [made.fm.id, 'warboss'])) as ClaimResult;
    await first.stop();

    // A new service, a new epoch, new sessions and new handles. Nothing about
    // the claim is machine-local state: it is in the graph, in git.
    const second = await elect(home);
    expect(second.epoch).not.toBe(first.epoch);
    const after = await connect(homeSocketPath(second.home), repo);
    const read = ok(await after.send('claimInfo', [made.fm.id])) as ClaimInfoResult;
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);
    // Still held against a new claimant, and still releasable by its holder.
    expect(refusal(await after.send('claim', [made.fm.id, 'nob'])).code).toBe(ORK_CLAIM_CONFLICT);
    expect((ok(await after.send('release', [made.fm.id, held.token])) as ReleaseResult).owner).toBe(
      'warboss',
    );
  }, 180_000);
});
