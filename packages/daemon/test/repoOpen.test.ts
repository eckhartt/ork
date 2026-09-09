import { execFile } from 'node:child_process';
import { closeSync, cpSync, existsSync, openSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_HANDLE_INVALID,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_REPO_IDENTITY_UNSUPPORTED,
  ORK_REPO_OWNED_ELSEWHERE,
  ORK_REPO_UNAVAILABLE,
  ORK_SESSION_INVALID,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  repoLockPath,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { repoLockHeld } from '../src/repo/lock.js';
import { IDENTITY_UNSUPPORTED_SEAM } from '../src/repo/identity.js';

/**
 * Opening a repository through the shared daemon (`01M21W82GR`).
 *
 * Everything here is asserted at the daemon client boundary — one real socket,
 * real `git`, real `flock`, real SQLite — because that is where the contract
 * lives: a session, a handle, a registration, and a repository that is one
 * repository however many checkouts of it there are.
 *
 * Isolated Ork homes under a temp directory, disposable repositories, always.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];

/** One RPC over the private socket, as this build. */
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
    req.on('timeout', () => {
      req.destroy(new Error('rpc timeout'));
    });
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

/** An elected daemon on a home of its own. */
async function elect(name: string): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: lockFd });
  daemons.push(daemon);
  return daemon;
}

/** A session on a service, and nothing else. */
async function session(socketPath: string): Promise<string> {
  const opened = ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
  expect(opened.build).toBe(BUILD);
  return opened.session;
}

/** A disposable repository with a graph on it. */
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

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-repo-open-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('a session is the credential every request carries', () => {
  it('mints a random session and epoch, and refuses an ordinary request without one', async () => {
    const daemon = await elect('sessions');
    const socket = homeSocketPath(daemon.home);

    const first = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
    const second = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
    // Cryptographically random, and not a counter: two sessions of one service
    // share its epoch and nothing else.
    expect(first.session).not.toBe(second.session);
    expect(first.session).toMatch(/^[0-9a-f]{48}$/);
    expect(first.epoch).toBe(second.epoch);
    expect(first.epoch).toBe(daemon.epoch);

    expect(refusal(await rpc(socket, { op: 'snapshot', args: [] })).code).toBe(ORK_SESSION_INVALID);
    expect(refusal(await rpc(socket, { op: 'snapshot', args: [], session: 'invented' })).code).toBe(
      ORK_SESSION_INVALID,
    );
  }, 60_000);

  it('closes a session, and its handles go with it', async () => {
    const daemon = await elect('session-close');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('closing');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;

    expect(ok(await rpc(socket, { op: 'session.close', args: [], session: id }))).toEqual({
      closed: true,
      handles: 1,
    });
    // The session is gone, so the request never reaches the handle check.
    expect(
      refusal(await rpc(socket, { op: 'info', args: [], session: id, handle: opened.handle })).code,
    ).toBe(ORK_SESSION_INVALID);
  }, 60_000);
});

describe('repo.open registers one repository and hands back a handle', () => {
  it('returns registration identity, info and availability, and takes the repository lock', async () => {
    const daemon = await elect('open');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('one');
    const id = await session(socket);

    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;

    expect(opened.handle).toMatch(/^[0-9a-f]{48}$/);
    expect(opened.session).toBe(id);
    expect(opened.epoch).toBe(daemon.epoch);
    expect(opened.availability).toBe('available');
    expect(opened.registration.commonDir).toBe(join(repo, '.git'));
    expect(opened.registration.checkout).toBe(repo);
    expect(opened.registration.displayName).toBe(repo.split('/').pop());
    // The fingerprint is the filesystem's own continuity fields, all three.
    expect(opened.registration.incarnation.device).toMatch(/^\d+$/);
    expect(opened.registration.incarnation.inode).toMatch(/^\d+$/);
    expect(opened.registration.incarnation.birth).toMatch(/^\d+$/);
    expect(opened.info.repoRoot).toBe(repo);
    expect(opened.info.branch).toBe('orchestrator');

    // The lock file is inside the common directory, and it is held.
    expect(existsSync(repoLockPath(join(repo, '.git')))).toBe(true);
    expect(repoLockHeld(join(repo, '.git'))).toBe(true);

    // And local state records it, once.
    const rows = await daemon.localState!.registrations();
    expect(rows.filter((row) => row.common_dir === join(repo, '.git'))).toHaveLength(1);
    expect(rows[0]!.availability).toBe('available');
  }, 60_000);

  it('routes every graph operation by handle to its context', async () => {
    const daemon = await elect('routing');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('routed');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;

    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'Routed by handle' }],
        session: id,
        handle: opened.handle,
        id: 'correlation-1',
      }),
    ) as { fm: { id: string } };
    const snapshot = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }),
    ) as { nodes: Array<{ fm: { id: string } }> };
    expect(snapshot.nodes.map((node) => node.fm.id)).toContain(made.fm.id);
  }, 60_000);

  it('echoes the correlation ID it was given, and nothing when it was given none', async () => {
    const daemon = await elect('correlation');
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);
    // Correlation only: it comes back so a client can match reply to request,
    // and it is not a receipt — nothing deduplicates on it.
    const answered = await rpc(socket, { op: 'session.close', args: [], session: id, id: 'abc123' });
    expect(answered.id).toBe('abc123');
    const plain = await rpc(socket, { op: 'session.open', args: [] });
    expect(plain.id).toBeUndefined();
  }, 60_000);

  it('refuses a handle-addressed operation on a service that owns no local state', async () => {
    // The per-repository daemon the chassis still spawns: no home lock, so no
    // local state, so nothing to register a repository in.
    const repo = await makeRepo('no-home');
    const daemon = await OrkDaemon.start({ repoRoot: repo, ui: false });
    daemons.push(daemon);
    expect(daemon.localState).toBeNull();
    // It still serves its own repository the way it does today, with no
    // session and no handle — that path retires with `01M21W8639`.
    const answered = await rpc(daemon.socketPath, { op: 'info', args: [] });
    expect((ok(answered) as { repoRoot: string }).repoRoot).toBe(repo);
    // And it answers a session op by saying where the surface actually is.
    expect(refusal(await rpc(daemon.socketPath, { op: 'repo.open', args: [] })).code).toBe(
      'ORK_BAD_REQUEST',
    );
  }, 60_000);
});

describe('one repository, however many checkouts of it there are', () => {
  it('shares one registration and one context across linked worktrees and a symlink alias', async () => {
    const daemon = await elect('worktrees');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('shared');
    const id = await session(socket);

    const worktree = join(box, `wt-${(n += 1)}`);
    await execFileP('git', ['worktree', 'add', '-q', worktree, '-b', 'side'], { cwd: repo });
    const alias = join(box, `alias-${(n += 1)}`);
    await symlink(repo, alias);

    const first = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    const fromWorktree = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: worktree }], session: id }),
    ) as RepoOpenResult;
    const fromAlias = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: alias }], session: id }),
    ) as RepoOpenResult;

    // One registration — the canonical, symlink-resolved common directory.
    expect(fromWorktree.registration.id).toBe(first.registration.id);
    expect(fromAlias.registration.id).toBe(first.registration.id);
    expect(fromAlias.registration.commonDir).toBe(first.registration.commonDir);
    // Three handles, all different: a handle is a capability, not an identity.
    expect(new Set([first.handle, fromWorktree.handle, fromAlias.handle]).size).toBe(3);

    // And one context behind them: a node created through one is seen through
    // the others, which is what "not competing writers" means in practice.
    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'From the worktree' }],
        session: id,
        handle: fromWorktree.handle,
      }),
    ) as { fm: { id: string } };
    const seen = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: fromAlias.handle }),
    ) as { nodes: Array<{ fm: { id: string } }> };
    expect(seen.nodes.map((node) => node.fm.id)).toContain(made.fm.id);
    // Exactly one live registration for this repository, and one lock.
    const rows = await daemon.localState!.registrations();
    expect(rows.filter((row) => row.common_dir === first.registration.commonDir)).toHaveLength(1);
  }, 120_000);

  it('gives two clones with identical node IDs separate registrations and separate state', async () => {
    const daemon = await elect('clones');
    const socket = homeSocketPath(daemon.home);
    const origin = await makeRepo('origin');
    const id = await session(socket);

    const first = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: origin }], session: id }),
    ) as RepoOpenResult;
    const shared = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'In both clones' }],
        session: id,
        handle: first.handle,
      }),
    ) as { fm: { id: string } };

    // A clone: the same graph, the same node IDs, a different repository.
    const clone = join(box, `clone-${(n += 1)}`);
    await execFileP('git', ['clone', '-q', origin, clone]);
    const second = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: clone }], session: id }),
    ) as RepoOpenResult;

    expect(second.registration.id).not.toBe(first.registration.id);
    expect(second.registration.commonDir).not.toBe(first.registration.commonDir);
    // The shared node is in both, by ID — which is exactly why identity may
    // never be inferred from node IDs.
    const inClone = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: second.handle }),
    ) as { nodes: Array<{ fm: { id: string } }> };
    expect(inClone.nodes.map((node) => node.fm.id)).toContain(shared.fm.id);

    // And nothing written to one appears in the other.
    const onlyHere = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'Only in the clone' }],
        session: id,
        handle: second.handle,
      }),
    ) as { fm: { id: string } };
    const inOrigin = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: first.handle }),
    ) as { nodes: Array<{ fm: { id: string } }> };
    expect(inOrigin.nodes.map((node) => node.fm.id)).not.toContain(onlyHere.fm.id);
  }, 120_000);
});

describe('the repository lock excludes a second home', () => {
  it('refuses ORK_REPO_OWNED_ELSEWHERE, and releases only when the context closes', async () => {
    const holder = await elect('holder');
    const other = await elect('other');
    const repo = await makeRepo('contested');
    const common = join(repo, '.git');

    const first = await session(homeSocketPath(holder.home));
    ok(await rpc(homeSocketPath(holder.home), { op: 'repo.open', args: [{ checkout: repo }], session: first }));
    expect(repoLockHeld(common)).toBe(true);

    // A different Ork home, the same repository: refused by name, never waited
    // on and never stolen.
    const second = await session(homeSocketPath(other.home));
    const denied = refusal(
      await rpc(homeSocketPath(other.home), {
        op: 'repo.open',
        args: [{ checkout: repo }],
        session: second,
      }),
    );
    expect(denied.code).toBe(ORK_REPO_OWNED_ELSEWHERE);
    expect(denied.message).toContain(repoLockPath(common));

    // The lock is held on a retained descriptor for the life of the context:
    // it goes when the context does, and the lock *file* stays where it is.
    await holder.stop();
    expect(repoLockHeld(common)).toBe(false);
    expect(existsSync(repoLockPath(common))).toBe(true);

    // And now the other home can have it.
    const allowed = ok(
      await rpc(homeSocketPath(other.home), {
        op: 'repo.open',
        args: [{ checkout: repo }],
        session: second,
      }),
    ) as RepoOpenResult;
    expect(allowed.registration.commonDir).toBe(common);
  }, 120_000);
});

describe('an incarnation that changed under a running daemon', () => {
  it('invalidates the handles, refuses with ORK_REPO_UNAVAILABLE, and transfers nothing', async () => {
    const daemon = await elect('replaced');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('replaceable');
    const common = join(repo, '.git');
    const id = await session(socket);

    const first = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    const before = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'Before the swap' }],
        session: id,
        handle: first.handle,
      }),
    ) as { fm: { id: string } };

    // The same path, a different directory: a copy has its own device, inode
    // and birth time, which is exactly the replacement the fingerprint exists
    // to catch. Path equality would see nothing here.
    renameSync(common, `${common}-old`);
    cpSync(`${common}-old`, common, { recursive: true });

    const denied = refusal(
      await rpc(socket, { op: 'info', args: [], session: id, handle: first.handle }),
    );
    expect(denied.code).toBe(ORK_REPO_UNAVAILABLE);
    expect(denied.message).toContain('nothing transfers');

    // The registration is marked unavailable and kept — it is what a tab, a
    // draft or a tether is still attached to.
    const rows = await daemon.localState!.registrations();
    expect(rows.find((row) => row.id === first.registration.id)?.availability).toBe('unavailable');

    // Explicit Open re-resolves and creates a *new* registration.
    const second = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    expect(second.registration.id).not.toBe(first.registration.id);
    expect(second.registration.commonDir).toBe(common);
    expect(second.registration.incarnation).not.toEqual(first.registration.incarnation);
    // The old handle is still refused: nothing was carried across.
    expect(refusal(await rpc(socket, { op: 'info', args: [], session: id, handle: first.handle })).code).toBe(
      ORK_REPO_UNAVAILABLE,
    );
    // The new registration's own graph is the one on disk, which happens to
    // hold the same nodes — a copy of a directory is a copy of its content.
    // What matters is that it is reached through a new registration, not that
    // the old one's state followed it.
    const seen = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: second.handle }),
    ) as { nodes: Array<{ fm: { id: string } }> };
    expect(seen.nodes.map((node) => node.fm.id)).toContain(before.fm.id);
  }, 120_000);
});

describe('handles are capabilities, not selections', () => {
  it('refuses a missing, foreign or invented handle with ORK_HANDLE_INVALID', async () => {
    const daemon = await elect('handles');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('capability');
    const mine = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: mine }),
    ) as RepoOpenResult;

    // Missing.
    expect(refusal(await rpc(socket, { op: 'info', args: [], session: mine })).code).toBe(
      ORK_HANDLE_INVALID,
    );
    // Invented.
    expect(
      refusal(await rpc(socket, { op: 'info', args: [], session: mine, handle: 'nope' })).code,
    ).toBe(ORK_HANDLE_INVALID);
    // Another session's, which from here is the same mistake.
    const theirs = await session(socket);
    expect(
      refusal(await rpc(socket, { op: 'info', args: [], session: theirs, handle: opened.handle })).code,
    ).toBe(ORK_HANDLE_INVALID);
    // Released.
    ok(await rpc(socket, { op: 'repo.close', args: [opened.handle], session: mine }));
    expect(
      refusal(await rpc(socket, { op: 'info', args: [], session: mine, handle: opened.handle })).code,
    ).toBe(ORK_HANDLE_INVALID);
  }, 60_000);

  it('rejects a repository handle on a global operation', async () => {
    const daemon = await elect('global');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('globals');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;

    // A handle is not a current selection: the global op refuses it rather
    // than reading it as one (specification `01M21RJYQP`, decision 4).
    const denied = refusal(
      await rpc(socket, { op: 'tethers', args: [], session: id, handle: opened.handle }),
    );
    expect(denied.code).toBe(ORK_HANDLE_INVALID);
    expect(denied.message).toContain('not a current selection');
    // Without one it answers normally.
    expect(ok(await rpc(socket, { op: 'tethers', args: [], session: id }))).toMatchObject({
      tethers: [],
    });
  }, 60_000);
});

describe('identity that cannot be established is refused, never downgraded', () => {
  it('fails with ORK_REPO_IDENTITY_UNSUPPORTED rather than falling back to path equality', async () => {
    // The declared seam: a platform that answers with device and inode and no
    // high-resolution birth time. There is no such platform in what this build
    // ships on, and the rule still has to be assertable (testing gate 13).
    const daemon = await elect('unsupported');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('unfingerprintable');
    const id = await session(socket);

    // Set around the acquisition, because the acquisition is where the
    // fingerprint is read — the daemon under test is in this process.
    process.env[IDENTITY_UNSUPPORTED_SEAM] = '1';
    let denied: { code: string; message: string };
    try {
      denied = refusal(
        await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
      );
    } finally {
      delete process.env[IDENTITY_UNSUPPORTED_SEAM];
    }
    expect(denied.code).toBe(ORK_REPO_IDENTITY_UNSUPPORTED);
    expect(denied.message).toContain('a path cannot tell a replaced directory');
    // Nothing was registered, and no lock was taken: a failed acquisition
    // never admits the context.
    expect(await daemon.localState!.registrations()).toEqual([]);
    expect(repoLockHeld(join(repo, '.git'))).toBe(false);
  }, 60_000);
});

describe('--repo is a hint to the elected service, not the repository it serves', () => {
  it('starts with no repository, and with one that is not a repository at all', async () => {
    const notARepo = join(box, `not-a-repo-${(n += 1)}`);
    await mkdir(notARepo, { recursive: true });
    const home = join(box, `hint-${(n += 1)}`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lockFd = openSync(homeLockPath(home), 'a', 0o600);
    held.push(lockFd);

    // It used to be fatal: the daemon opened `--repo` at start and refused to
    // run without one. The elected service opens repositories through
    // `repo.open` now, so this is a fact it records and nothing more.
    const daemon = await OrkDaemon.start({
      repoRoot: notARepo,
      ui: false,
      home,
      homeLockFd: lockFd,
    });
    daemons.push(daemon);
    expect(daemon.store).toBeNull();
    expect(daemon.controlHealth().state).toBe('ready');
    expect(daemon.controlHealth().repo).toBe(notARepo);

    // And it serves a real repository perfectly well.
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('served-anyway');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    expect(opened.info.repoRoot).toBe(repo);
  }, 60_000);

  it('sums pending commits across every open repository', async () => {
    const daemon = await elect('pending');
    const socket = homeSocketPath(daemon.home);
    const first = await makeRepo('lane-a');
    const second = await makeRepo('lane-b');
    const id = await session(socket);
    for (const repo of [first, second]) {
      ok(await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }));
    }
    // Idle, both of them — the point is that the counter reaches across the
    // registry rather than reading one store, which is the half `01M21W800G`
    // left here.
    expect(daemon.controlHealth().pending.commits).toBe(0);
    expect(daemon.registry.contextsOpen).toHaveLength(2);
  }, 60_000);
});

describe('the daemon survives a refusal it did not expect', () => {
  it('answers a repo.open for a checkout that is not a repository, and stays up', async () => {
    const daemon = await elect('not-git');
    const socket = homeSocketPath(daemon.home);
    const plain = join(box, `plain-${(n += 1)}`);
    await mkdir(plain, { recursive: true });
    const id = await session(socket);

    const denied = refusal(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: plain }], session: id }),
    );
    expect(denied.code).not.toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    // Still serving: a rejection is one request's outcome, never the service's.
    expect(daemon.controlHealth().state).toBe('ready');
    expect(ok(await rpc(socket, { op: 'session.open', args: [] }))).toBeTruthy();
  }, 60_000);
});
