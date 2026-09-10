import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  MANIFEST_FORMAT,
  ORK_GRAPH_FORMAT_UNSUPPORTED,
  ORK_MIGRATE_REQUIRED,
  ORK_MIGRATION_INCOMPLETE,
  ORK_SERVICE_MAINTENANCE,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  parseFence,
  readFence,
  repoFencePath,
  writeFence,
  type MaintenanceFence,
  type RepoOpenResult,
  type RpcResponse,
  type ServerEvent,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * Graph format 3, the maintenance fence and one repository's conversion
 * (`01M21W89QQ`), at the daemon client boundary.
 *
 * What is proven here and not in `packages/core/test/format3.test.ts`: that a
 * below-format-3 repository *opens*, that its handle answers three operations
 * and refuses everything else by name, that the fence denies admission
 * whoever asks, and — the acceptance criterion this whole shape exists for —
 * that converting one repository leaves another one in the same service
 * answering reads, writes and subscriptions throughout.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];
const sockets: WebSocket[] = [];

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: 60_000,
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

async function elect(name: string): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: true, home, homeLockFd: lockFd });
  daemons.push(daemon);
  return daemon;
}

async function session(socketPath: string): Promise<string> {
  const opened = ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
  return opened.session;
}

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd });
  return stdout.trim();
}

/** A repository at the current format, with a graph on it. */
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

/**
 * A repository as the previous build left it: format 2, a claim in node
 * metadata, and a `layout/main.json` holding the presentation keys that became
 * machine-local state.
 */
async function makeLegacyRepo(name: string): Promise<{ repo: string; dataDir: string; node: string }> {
  const repo = await makeRepo(name);
  const store = await OrkStore.init(repo);
  const node = await store.createNode({ type: 'feature', title: 'a ticket somebody claimed' });
  await store.acquireClaim(node.fm.id, 'an-old-worker');
  const dataDir = store.dataDir;
  await mkdir(join(dataDir, 'layout'), { recursive: true });
  await writeFile(
    join(dataDir, 'layout', 'main.json'),
    JSON.stringify({ view: { mode: 'nested' }, rail: { mode: 'collapsed' } }, null, 2) + '\n',
  );
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await gitIn(dataDir, 'add', '-A');
  await gitIn(
    dataDir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '--quiet',
    '-m',
    'chore: a branch from before the cutover',
  );
  return { repo, dataDir, node: node.fm.id };
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-fmt3-daemon-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('a repository below format 3 opens migrate-required', () => {
  it('hands back a handle, answers info and migration status, and refuses ordinary work by name', async () => {
    const daemon = await elect('migrate-required');
    const socket = homeSocketPath(daemon.home);
    const legacy = await makeLegacyRepo('legacy');
    const id = await session(socket);

    // It *opens*. That is the difference decision 2's table makes: not a
    // refusal at acquisition, a handle in a state that refuses.
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }),
    ) as RepoOpenResult;
    expect(opened.handle).toMatch(/^[0-9a-f]{48}$/);

    // `info` works: a client has to be able to ask what it is holding.
    const info = ok(
      await rpc(socket, { op: 'info', args: [], session: id, handle: opened.handle }),
    ) as { branch: string };
    expect(info.branch).toBe('orchestrator');

    // Every ordinary operation is refused, and the refusal names the command.
    for (const op of ['snapshot', 'resolve', 'create', 'setMeta', 'claim', 'sync']) {
      const error = refusal(
        await rpc(socket, { op, args: [{}], session: id, handle: opened.handle }),
      );
      expect(error.code, op).toBe(ORK_MIGRATE_REQUIRED);
      expect(error.message, op).toContain('ork migrate --shared-daemon');
    }

    // And migration status answers, off the branch's own stamp.
    const status = ok(
      await rpc(socket, { op: 'migration.status', args: [], session: id, handle: opened.handle }),
    ) as { format: unknown; verdict: string; targetFormat: number; fence: unknown; command: string };
    expect(status.format).toBe(2);
    expect(status.verdict).toBe('migrate-required');
    expect(status.targetFormat).toBe(MANIFEST_FORMAT);
    expect(status.fence).toBe(null);
    expect(status.command).toBe('ork migrate --shared-daemon');
  }, 120_000);

  it('stays migrate-required across a watcher reload — a graph that loads is not a format that is current', async () => {
    const daemon = await elect('reload-keeps-gate');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('rolled-back');
    const store = await OrkStore.open(repo);
    await store.createNode({ type: 'feature', title: 'a ticket' });
    const id = await session(socket);

    // Opened at format 3, so the context comes up `ready` — and with a
    // watcher, which is the half that matters: a migrate-required context is
    // built without one, but a context that *was* ready keeps the watcher it
    // already had.
    const first = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    expect(first.state).toBe('ready');

    // The branch is rolled back to format 2 — a pull from a machine that has
    // not been cut over, or the taxonomy conversion partway through the two
    // steps — and the next Open classifies it.
    await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
    await gitIn(store.dataDir, 'add', '-A');
    await gitIn(store.dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'chore: rolled back');
    const second = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    expect(second.state).toBe('migrate-required');

    // Now a change the daemon did not make, which the watcher this context
    // still holds will see. Its reload *loads* the graph perfectly well — a
    // format-2 branch parses — and the bug this pins was that loading it
    // marked the repository ready and let ordinary work through on a store
    // this build declines to serve. It reproduced about one run in six
    // through the taxonomy conversion's own commit.
    await writeFile(join(store.dataDir, 'nodes', '.touched'), 'an external edit\n');
    await gitIn(store.dataDir, 'add', '-A');
    await gitIn(store.dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'chore: outside');

    // Poll across the watcher's debounce rather than sleeping past it: every
    // observation in the window has to be a refusal, not just the last one.
    const deadline = Date.now() + 3000;
    let seen = 0;
    while (Date.now() < deadline) {
      const error = refusal(
        await rpc(socket, { op: 'snapshot', args: [{}], session: id, handle: second.handle }),
      );
      expect(error.code, `observation ${seen}`).toBe(ORK_MIGRATE_REQUIRED);
      seen += 1;
    }
    expect(seen, 'the window must actually have been sampled').toBeGreaterThan(3);
  }, 120_000);

  it('refuses a format newer than this build outright — there is no handle for it', async () => {
    const daemon = await elect('too-new');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('future');
    const store = await OrkStore.open(repo);
    await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 99 }) + '\n');
    await gitIn(store.dataDir, 'add', '-A');
    await gitIn(store.dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'from the future');
    const id = await session(socket);

    const error = refusal(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    );
    expect(error.code).toBe(ORK_GRAPH_FORMAT_UNSUPPORTED);
    expect(error.message).toContain('newer ork wrote it');
  }, 120_000);

  it('a fresh init through the daemon creates format 3', async () => {
    const daemon = await elect('fresh-init');
    const socket = homeSocketPath(daemon.home);
    const repo = join(box, `bare-${(n += 1)}`);
    await mkdir(repo, { recursive: true });
    await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: repo },
    );
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo, init: true }], session: id }),
    ) as RepoOpenResult;
    const manifest = JSON.parse(
      await readFile(join(opened.info.dataDir, 'manifest.json'), 'utf8'),
    ) as { format: number };
    expect(manifest.format).toBe(3);
    // And it serves at once: no conversion, no migrate-required.
    ok(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }));
  }, 120_000);
});

describe('the maintenance fence', () => {
  it('denies ordinary admission whatever the phase, and names the owning home', async () => {
    const daemon = await elect('fenced');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('fenced-repo');
    const commonDir = await realpath(join(repo, '.git'));
    const id = await session(socket);

    const fence: MaintenanceFence = {
      ork: 'migration',
      version: 1,
      migration: 'somebody-elses-migration',
      home: '/some/other/ork/home',
      scope: 'later',
      fingerprint: null,
      branch: 'orchestrator',
      head: null,
      inventory: null,
      targetFormat: 3,
      // The phase that says the work is done. It refuses exactly as hard.
      phase: 'published',
      at: new Date().toISOString(),
    };
    writeFence(commonDir, fence);

    const error = refusal(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    );
    expect(error.code).toBe(ORK_MIGRATION_INCOMPLETE);
    expect(error.message).toContain('/some/other/ork/home');
    expect(error.message).toContain('do not remove the fence');

    // A maintenance open is not a way past *another* home's fence.
    expect(
      refusal(
        await rpc(socket, {
          op: 'repo.open',
          args: [{ checkout: repo, maintenance: true }],
          session: id,
        }),
      ).code,
    ).toBe(ORK_MIGRATION_INCOMPLETE);

    // The repository is at the current format and perfectly loadable: the
    // fence is checked "regardless of graph format", and it is the fence and
    // nothing else that is refusing.
    await rm(repoFencePath(commonDir));
    ok(await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }));
  }, 120_000);

  it('refuses a fence it cannot read rather than treating it as absent', async () => {
    const daemon = await elect('bad-fence');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('bad-fence-repo');
    const commonDir = await realpath(join(repo, '.git'));
    await writeFile(repoFencePath(commonDir), 'this is not a fence document\n');
    const id = await session(socket);

    const error = refusal(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    );
    expect(error.code).toBe(ORK_MIGRATION_INCOMPLETE);
    expect(error.message).toContain('cannot be read');
    expect(parseFence('this is not a fence document\n')).toBe(null);
  }, 120_000);

  it('lets the owning home reach its own fenced repository, for maintenance only', async () => {
    const daemon = await elect('own-fence');
    const socket = homeSocketPath(daemon.home);
    const legacy = await makeLegacyRepo('own-fenced');
    const commonDir = await realpath(join(legacy.repo, '.git'));
    writeFence(commonDir, {
      ork: 'migration',
      version: 1,
      migration: 'ours',
      home: daemon.home,
      scope: 'later',
      fingerprint: null,
      branch: 'orchestrator',
      head: null,
      inventory: null,
      targetFormat: 3,
      phase: 'prepared',
      at: new Date().toISOString(),
    });
    const id = await session(socket);

    // Ordinary open: refused, even for the owner.
    expect(
      refusal(await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }))
        .code,
    ).toBe(ORK_MIGRATION_INCOMPLETE);

    // Maintenance open: a handle, and a context that refuses ordinary work.
    const opened = ok(
      await rpc(socket, {
        op: 'repo.open',
        args: [{ checkout: legacy.repo, maintenance: true }],
        session: id,
      }),
    ) as RepoOpenResult;
    expect(
      refusal(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }))
        .code,
    ).toBe(ORK_SERVICE_MAINTENANCE);
    const status = ok(
      await rpc(socket, { op: 'migration.status', args: [], session: id, handle: opened.handle }),
    ) as { fence: MaintenanceFence | null; fenceOwnedElsewhere: boolean };
    expect(status.fence?.migration).toBe('ours');
    expect(status.fenceOwnedElsewhere).toBe(false);
  }, 120_000);
});

describe('converting one repository', () => {
  it('leaves another repository in the same service serving, subscriptions included', async () => {
    const daemon = await elect('two-repos');
    const socket = homeSocketPath(daemon.home);
    const working = await makeRepo('repo-a');
    const legacy = await makeLegacyRepo('repo-b');
    const id = await session(socket);

    const a = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: working }], session: id }),
    ) as RepoOpenResult;
    const b = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }),
    ) as RepoOpenResult;

    // A live subscription on A, over the UI stream, for the whole conversion.
    const endpoint = daemon.uiEndpoint!;
    const ws = new WebSocket(
      `ws://127.0.0.1:${endpoint.port}/ws?token=${endpoint.token}&build=${encodeURIComponent(BUILD)}`,
    );
    sockets.push(ws);
    const frames: ServerEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => frames.push(JSON.parse(String(raw)) as ServerEvent));
    const until = async (type: string): Promise<void> => {
      for (let waited = 0; waited < 10_000; waited += 25) {
        if (frames.some((frame) => frame.type === type)) return;
        await new Promise((done) => setTimeout(done, 25));
      }
      throw new Error(`no ${type} frame arrived; saw ${frames.map((f) => f.type).join(', ')}`);
    };
    ws.send(JSON.stringify({ type: 'session.attach', session: id }));
    await until('session.attached');
    ws.send(JSON.stringify({ type: 'subscribe', id: 'sub-a', handle: a.handle }));
    await until('repo.snapshot');
    const before = frames.length;

    // Convert B, and work in A while it runs.
    const [converted, written] = await Promise.all([
      rpc(socket, { op: 'migration.start', args: [], session: id, handle: b.handle }),
      rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'written while B was converting' }],
        session: id,
        handle: a.handle,
      }),
    ]);
    const result = ok(converted) as { commit: string; claimsCleared: number; backupDir: string };
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.claimsCleared).toBe(1);
    ok(written);

    // A's subscriber was told about the write, on A's own sequence — a
    // subscription in another repository went on being delivered to while B
    // was in maintenance.
    await daemon.registry.contextAt(await realpath(join(working, '.git')))!.settle();
    await until('repo.event');
    const event = frames.slice(before).find((frame) => frame.type === 'repo.event') as
      | { subscription: string; sequence: number }
      | undefined;
    expect(event?.subscription).toBe('sub-a');
    expect(event?.sequence).toBeGreaterThan(0);

    // A still reads.
    ok(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: a.handle }));

    // And B is format 3 now, serving, with the claim gone and no fence left.
    const commonDir = await realpath(join(legacy.repo, '.git'));
    expect(readFence(commonDir).kind).toBe('none');
    const manifest = JSON.parse(await readFile(join(legacy.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(3);
    const snapshotResponse = await rpc(socket, {
      op: 'snapshot',
      args: [],
      session: id,
      handle: b.handle,
    });
    const snapshot = ok(snapshotResponse) as {
      nodes: { fm: { id: string; meta?: Record<string, unknown> } }[];
    };
    const node = snapshot.nodes.find((entry) => entry.fm.id === legacy.node);
    expect(node, 'the converted graph still holds the ticket').toBeDefined();
    expect(node!.fm.meta?.claimed).toBeUndefined();
    expect(node!.fm.meta?.claimToken).toBeUndefined();
  }, 180_000);

  it('records the migration journal row, the backups and the retained layout documents', async () => {
    const daemon = await elect('journal');
    const socket = homeSocketPath(daemon.home);
    const legacy = await makeLegacyRepo('journalled');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }),
    ) as RepoOpenResult;

    const result = ok(
      await rpc(socket, { op: 'migration.start', args: [], session: id, handle: opened.handle }),
    ) as { migration: string; commit: string; backupDir: string; sourceHead: string };

    // The recovery set: a verifiable bundle, byte copies of the layout, and the
    // hashed immutable inventory that names the transformation.
    const inventory = JSON.parse(
      await readFile(join(result.backupDir, 'inventory.json'), 'utf8'),
    ) as {
      items: { kind: string; stored: string }[];
      conversion: { expectedTree: string; sourceHead: string; marker: string };
    };
    expect(inventory.items.some((item) => item.kind === 'bundle')).toBe(true);
    expect(inventory.conversion.sourceHead).toBe(result.sourceHead);
    expect(await gitIn(legacy.dataDir, 'rev-parse', `${result.commit}^{tree}`)).toBe(
      inventory.conversion.expectedTree,
    );
    expect(
      await execFileP('git', ['bundle', 'verify', join(result.backupDir, 'data-branch.bundle')], {
        cwd: legacy.dataDir,
      }),
    ).toBeTruthy();

    // The journal document, for the operator whose database will not open.
    const journal = JSON.parse(
      await readFile(join(result.backupDir, '..', '..', 'journal.json'), 'utf8'),
    ) as { repositories: { phase: string; resultHead: string; fenceRemovedAt: string }[] };
    expect(journal.repositories[0]?.phase).toBe('complete');
    expect(journal.repositories[0]?.resultHead).toBe(result.commit);
    expect(journal.repositories[0]?.fenceRemovedAt).toBeTypeOf('string');

    // The journal row, through the ladder step this ticket adds.
    const rows = await daemon.localState!.migrationsFor(opened.registration.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.migration).toBe(result.migration);
    expect(rows[0]?.resultHead).toBe(result.commit);
    expect(rows[0]?.formatTarget).toBe(3);
    expect(rows[0]?.checkpoint).toBe('complete');
    expect(rows[0]?.schemaTarget).toContain('0005_migration_journal');
  }, 180_000);

  it('blocks on legacy input carrying an unrecognized claimToken, and leaves no fence behind', async () => {
    const daemon = await elect('blocked');
    const socket = homeSocketPath(daemon.home);
    const legacy = await makeLegacyRepo('blocked-repo');
    // Somebody else's data under this build's reserved name.
    const store = await OrkStore.openUnchecked(legacy.repo);
    const graph = await store.load(true);
    const file = [...graph.nodes.values()][0]!.file;
    const raw = await readFile(join(legacy.dataDir, file), 'utf8');
    await writeFile(join(legacy.dataDir, file), raw.replace(/claimToken: .*/, 'claimToken: 17'));
    await gitIn(legacy.dataDir, 'add', '-A');
    await gitIn(
      legacy.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-m',
      'chore: an unrelated claimToken',
    );

    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }),
    ) as RepoOpenResult;
    const error = refusal(
      await rpc(socket, { op: 'migration.start', args: [], session: id, handle: opened.handle }),
    );
    expect(error.message).toContain('claimToken');

    // Nothing was fenced and nothing was written: the refusal happened while
    // planning, which is before the first mutation.
    const commonDir = await realpath(join(legacy.repo, '.git'));
    expect(readFence(commonDir).kind).toBe('none');
    const manifest = JSON.parse(await readFile(join(legacy.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(2);
    // And the repository is servable again — as migrate-required, which is
    // what it still is.
    expect(
      refusal(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }))
        .code,
    ).toBe(ORK_MIGRATE_REQUIRED);
  }, 180_000);

  it('stops for explicit recovery when the worktree is dirty, and preserves the file', async () => {
    const daemon = await elect('dirty');
    const socket = homeSocketPath(daemon.home);
    const legacy = await makeLegacyRepo('dirty-repo');
    await writeFile(join(legacy.dataDir, 'nodes', 'scratch.md'), 'somebody was editing this\n');

    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session: id }),
    ) as RepoOpenResult;
    const error = refusal(
      await rpc(socket, { op: 'migration.start', args: [], session: id, handle: opened.handle }),
    );
    expect(error.message).toContain('uncommitted changes');
    expect(await readFile(join(legacy.dataDir, 'nodes', 'scratch.md'), 'utf8')).toBe(
      'somebody was editing this\n',
    );
    expect(readFence(await realpath(join(legacy.repo, '.git'))).kind).toBe('none');
  }, 180_000);

  it('is a no-op on a repository already at format 3', async () => {
    const daemon = await elect('noop');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('already-3');
    const id = await session(socket);
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
    ) as RepoOpenResult;
    const result = ok(
      await rpc(socket, { op: 'migration.start', args: [], session: id, handle: opened.handle }),
    ) as { commit: string | null };
    expect(result.commit).toBe(null);
    // And nothing was fenced on the way through.
    expect(readFence(await realpath(join(repo, '.git'))).kind).toBe('none');
    ok(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }));
  }, 180_000);
});
