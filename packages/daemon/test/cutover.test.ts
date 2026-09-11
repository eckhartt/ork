import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  MANIFEST_FORMAT,
  ORK_SERVICE_MAINTENANCE,
  ORK_UPGRADE_REQUIRED,
  OrkStore,
  artifactBuild,
  bindUpgradeResponder,
  classifyFormat,
  endpointLive,
  homeLockPath,
  homeSocketPath,
  legacyEndpointPath,
  readCutoverRecord,
  readFence,
  type ApplicationState,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { shimPath, uiLockPath } from '../src/cutover.js';

/**
 * The whole-home initial cutover (`01M21W8A89`), at the daemon client
 * boundary.
 *
 * Every acceptance criterion of that ticket is here, and each one is asserted
 * through the same door an operator uses: one `cutover.start` over the private
 * socket, against a fixture home holding real Git repositories at format 2
 * with real `layout/main.json` documents and a real `recent-repos.json`.
 *
 * The interesting fixture is the one that **stops**. A cutover that fails
 * partway is the state decision 9 spends most of its words on — the home stays
 * in maintenance, the fences stay down, the responders stay bound and the
 * entry point stays retired — and it is also the only moment from which those
 * things are observable at all, because a cutover that succeeds takes them all
 * away before it answers. So the dirty-worktree fixture below is not only the
 * failure test; it is the window through which the maintenance behaviour is
 * checked.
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

interface CutoverReport {
  migration: string;
  home: string;
  state: string;
  inventory: { kind: string; identity: string; quiesced: boolean; remediation: string | null }[];
  repositories: {
    declared: string;
    commonDir: string | null;
    available: boolean;
    reason: string | null;
    displayName: string;
  }[];
  converted: { commonDir: string; commit: string | null; claimsCleared: number }[];
  seed: { source: string | null; why: string; preferences: Record<string, unknown> };
  notes: string[];
  published: { registrations: number; views: number; legacyRecents: number; open: number } | null;
  agentInstructions: string[];
  resumed: boolean;
}

async function elect(name: string): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: lockFd });
  daemons.push(daemon);
  return daemon;
}

async function session(socketPath: string): Promise<string> {
  const opened = ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
  return opened.session;
}

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd },
  );
  return stdout.trim();
}

/**
 * A repository as the previous build left it: format 2, a claim in node
 * metadata, and a `layout/main.json` holding the presentation keys that became
 * machine-local state.
 */
async function makeLegacyRepo(
  name: string,
  layout: Record<string, unknown>,
): Promise<{ repo: string; commonDir: string; dataDir: string; node: string }> {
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
  const commonDir = await realpath(join(repo, '.git'));
  return { repo, commonDir, dataDir, node: node.fm.id };
}

/** The chassis's own recents document, as it wrote it. */
async function writeRecents(
  entries: { path: string; name: string; lastOpened: string }[],
): Promise<string> {
  const path = join(box, `recents-${(n += 1)}.json`);
  await writeFile(path, JSON.stringify({ version: 1, repos: entries }, null, 2) + '\n');
  return path;
}

/** A tab export as a bridge step would have captured it from the live UI. */
async function writeTabExport(
  windows: { checkout: string; active?: boolean; tabs: unknown }[],
): Promise<string> {
  const path = join(box, `tabs-${(n += 1)}.json`);
  await writeFile(
    path,
    JSON.stringify(
      { ork: 'ork-tab-export', version: 1, capturedAt: new Date().toISOString(), windows },
      null,
      2,
    ) + '\n',
  );
  return path;
}

const v1Tabs = (focus: string, id = 'tab-1'): unknown => ({
  v: 1,
  tabs: [
    {
      id,
      focus,
      sel: null,
      mode: null,
      viewport: { x: 10, y: 20, zoom: 1.25 },
      filter: { statuses: [], types: [], needsMe: false, frontier: false, text: '' },
    },
  ],
  activeId: id,
  recent: [],
});

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-cutover-daemon-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

// ── the whole thing, end to end ─────────────────────────────────────────

describe('one cutover over a home with two legacy repositories', () => {
  it('imports both, seeds the pane settings once, and says what the agents must do', async () => {
    const daemon = await elect('two-repos');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('alpha', {
      split: { width: 512 },
      terminal: { width: 700 },
      rail: { mode: 'collapsed' },
      activity: { open: true },
      view: { mode: 'tree', direction: 'DOWN' },
    });
    const beta = await makeLegacyRepo('beta', {
      split: { width: 999 },
      view: { mode: 'nested', direction: 'RIGHT' },
    });
    // Alpha is the most recently opened, so alpha is what the seed comes from
    // — beta's 999px panel must not be the one this window comes up with.
    const recents = await writeRecents([
      { path: alpha.repo, name: 'alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: beta.repo, name: 'beta', lastOpened: '2026-09-01T12:00:00.000Z' },
    ]);

    const id = await session(socket);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;

    expect(report.state).toBe('ready');
    expect(report.resumed).toBe(false);
    expect(report.repositories.filter((entry) => entry.available)).toHaveLength(2);
    // Both branches were converted, and both carried one legacy claim.
    expect(report.converted).toHaveLength(2);
    for (const entry of report.converted) {
      expect(entry.commit, entry.commonDir).not.toBe(null);
      expect(entry.claimsCleared, entry.commonDir).toBe(1);
    }

    // The seed: from alpha, and every field alpha carried.
    expect(report.seed.source).toBe(alpha.commonDir);
    expect(report.seed.preferences).toEqual({
      panelWidth: 512,
      terminalWidth: 700,
      railMode: 'collapsed',
      activityOpen: true,
      terminalShell: 'plain',
    });

    // The publication: both registrations, both views, no legacy recents.
    expect(report.published).toMatchObject({ registrations: 2, views: 2, legacyRecents: 0 });

    // The ready report. "Report that active agents must use the new CLI, clear
    // inherited old endpoints, acquire new claim tokens, and tether again."
    const instructions = report.agentInstructions.join('\n');
    expect(instructions).toContain('new ork CLI');
    expect(instructions).toContain('ORK_SOCKET');
    expect(instructions).toContain('claim token');
    expect(instructions).toContain('tether');

    // And the home is serving again: the state is what a client sees.
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences).toEqual({
      panelWidth: 512,
      terminalWidth: 700,
      railMode: 'collapsed',
      activityOpen: true,
      terminalShell: 'plain',
    });
    expect(state.globalSeedCompleted).toBe(true);

    // Both branches are at format 3 now, so an old client's own format gate is
    // what stops it: it reads the manifest and refuses. (Running the actual
    // retired artifacts against this is release gate 11, not a unit test.)
    for (const repo of [alpha, beta]) {
      const manifest = JSON.parse(
        await gitIn(repo.dataDir, 'show', 'orchestrator:manifest.json'),
      ) as { format: number };
      expect(manifest.format).toBe(MANIFEST_FORMAT);
      expect(classifyFormat(manifest.format)).toBe('current');
      // Two, which is what the old build stamped and the ceiling it accepted.
      expect(manifest.format).toBeGreaterThan(2);
      // And no fence is left on either.
      expect(readFence(repo.commonDir).kind).toBe('none');
    }

    // The legacy claim is gone from alpha's node, cleared by the conversion.
    const node = await gitIn(
      alpha.dataDir,
      'show',
      `orchestrator:${(await readdirNodes(alpha.dataDir))[0]}`,
    );
    expect(node).not.toContain('an-old-worker');
  }, 240_000);

  it('reports that the legacy application supplied no tab snapshot, and gives each repository one root tab', async () => {
    const daemon = await elect('no-export');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('solo', { rail: { mode: 'auto' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'solo', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);
    const id = await session(socket);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    expect(report.notes.join('\n')).toContain('no durable tab snapshot');

    // One root tab, focused at the graph root, with no selection and no
    // filters — the state a window that had never been opened would be in.
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: alpha.repo }], session: id }),
    ) as RepoOpenResult;
    const view = ok(
      await rpc(socket, { op: 'view.read', args: [], session: id, handle: opened.handle }),
    ) as { tabs: { tabs: { id: string; focus: string; sel: string | null }[]; activeId: string } | null };
    expect(view.tabs?.tabs).toHaveLength(1);
    expect(view.tabs?.tabs[0]?.focus).toBe('root');
    expect(view.tabs?.tabs[0]?.sel).toBe(null);
  }, 240_000);

  it('restores the tabs an export captured, and opens the windows it named', async () => {
    const daemon = await elect('exported');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('exp-alpha', { split: { width: 400 } });
    const beta = await makeLegacyRepo('exp-beta', { split: { width: 400 } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'exp-alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: beta.repo, name: 'exp-beta', lastOpened: '2026-09-01T12:00:00.000Z' },
    ]);
    // Two windows, and the second is the one that was active — so the
    // selection is beta's, not the most recent repository's.
    const tabExport = await writeTabExport([
      { checkout: alpha.repo, active: false, tabs: v1Tabs('root', 'tab-1') },
      { checkout: beta.repo, active: true, tabs: v1Tabs('root', 'tab-7') },
    ]);

    const id = await session(socket);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents, tabExport }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    expect(report.notes.join('\n')).not.toContain('no durable tab snapshot');
    expect(report.published?.open).toBe(2);

    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    // The display name is the registry's own, from the directory that is
    // actually there — not the name a recents list recorded, which may name a
    // directory that has since been renamed.
    expect(state.open.map((entry) => entry.checkout).sort()).toEqual(
      [alpha.repo, beta.repo].sort(),
    );
    const selected = state.open.find(
      (entry) => entry.kind === state.selected?.kind && entry.id === state.selected?.id,
    );
    expect(selected?.checkout).toBe(beta.repo);

    // Beta's exported tab came back, id and viewport and all.
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: beta.repo }], session: id }),
    ) as RepoOpenResult;
    const view = ok(
      await rpc(socket, { op: 'view.read', args: [], session: id, handle: opened.handle }),
    ) as { tabs: { tabs: { id: string; viewport: unknown }[]; activeId: string } | null };
    expect(view.tabs?.activeId).toBe('tab-7');
    expect(view.tabs?.tabs[0]?.viewport).toEqual({ x: 10, y: 20, zoom: 1.25 });
  }, 240_000);
});

// ── quiescence ──────────────────────────────────────────────────────────

describe('quiescence blocks, and nothing busy is killed', () => {
  it('names the legacy endpoint that is still answering, and proceeds once it exits', async () => {
    const daemon = await elect('blocked');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('busy', { rail: { mode: 'auto' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'busy', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);
    const id = await session(socket);

    // A per-repository daemon of the old shape, still bound.
    const legacy = await bindUpgradeResponder({
      path: legacyEndpointPath(alpha.commonDir),
      home: 'the-old-world',
    });
    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain(legacyEndpointPath(alpha.commonDir));
    expect(error.message).toContain('stop it with the old ork');
    // Nothing was killed and nothing was converted: the endpoint is still up
    // and the branch is still at the format it was.
    expect(await endpointLive(legacyEndpointPath(alpha.commonDir))).toBe(true);
    const before = JSON.parse(await gitIn(alpha.dataDir, 'show', 'orchestrator:manifest.json')) as {
      format: number;
    };
    expect(before.format).toBe(2);

    // The operator stops it. Now preparation proceeds.
    await legacy.close();
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    const after = JSON.parse(await gitIn(alpha.dataDir, 'show', 'orchestrator:manifest.json')) as {
      format: number;
    };
    expect(after.format).toBe(MANIFEST_FORMAT);
  }, 240_000);

  it('names the live legacy daemon process its own diagnostics recorded', async () => {
    const daemon = await elect('legacy-process');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('with-a-daemon', { rail: { mode: 'auto' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'with-a-daemon', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);

    // What a per-repository daemon of the old shape left beside its socket.
    // This process's own PID stands in for it: it is alive, which is the only
    // thing the probe asks — "do not rely on a health timeout as proof that an
    // old writer exited", so a live PID at the recorded number blocks whether
    // or not anything answers on the endpoint.
    const diagnostics = join(alpha.commonDir, 'ork', 'service.json');
    await mkdir(join(alpha.commonDir, 'ork'), { recursive: true });
    await writeFile(
      diagnostics,
      JSON.stringify({
        ork: 'service',
        version: 1,
        state: 'ready',
        pid: process.pid,
        startedAt: '2026-09-01T00:00:00.000Z',
        home: alpha.commonDir,
      }),
    );

    const id = await session(socket);
    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain(`pid ${process.pid}`);
    expect(error.message).toContain(diagnostics);
    expect(error.message).toContain('nothing here will signal it');

    // The operator's old daemon exits and takes its diagnostics with it.
    await rm(diagnostics);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
  }, 240_000);

  it('blocks on a declared repository another home is holding, rather than writing it off', async () => {
    const other = await elect('other-home');
    const daemon = await elect('contested');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('contested-repo', { rail: { mode: 'auto' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'contested-repo', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);

    // Another home opens it, and holds its repository lock for as long as its
    // context lives.
    const otherId = await session(homeSocketPath(other.home));
    ok(
      await rpc(homeSocketPath(other.home), {
        op: 'repo.open',
        args: [{ checkout: alpha.repo }],
        session: otherId,
      }),
    );

    // A declared repository that is *there* and cannot be taken is an
    // obstruction to remove, not a recent to write off. Demoting it to an
    // unresolved legacy recent would import nothing from it and then mark the
    // one-time seed complete — a cutover that silently skipped a repository
    // and can never be run again.
    const id = await session(socket);
    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain('ORK_REPO_OWNED_ELSEWHERE');
    expect(error.message).toContain('one home at a time opens a repository');
    // Nothing was staged and nothing was seeded: the refusal is before any of
    // that, so the home can still be cut over once the other service lets go.
    const held = JSON.parse(await gitIn(alpha.dataDir, 'show', 'orchestrator:manifest.json')) as {
      format: number;
    };
    expect(held.format).toBe(2);
  }, 240_000);

  it('blocks on an open application window, which holds the single-instance lock', async () => {
    const daemon = await elect('window-up');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('windowed', { rail: { mode: 'auto' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'windowed', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);
    const id = await session(socket);

    // The chassis's own proof that a window is up: an advisory lock held for
    // the life of that window. A PID file would not do — the kernel drops this
    // when its holder dies, so it never reports a crashed window as a live one.
    const { flockSymbol } = await import('../src/repo/lock.js');
    const fd = openSync(uiLockPath(daemon.home), 'a', 0o600);
    held.push(fd);
    expect(flockSymbol()(fd, 2 | 4)).toBe(0);

    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain('ork window is open');
    expect(error.message).toContain('quit it');

    closeSync(fd);
    held.splice(held.indexOf(fd), 1);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
  }, 240_000);
});

// ── missing versus corrupt ──────────────────────────────────────────────

describe('a missing legacy source and a corrupt one are treated differently', () => {
  it('records an absent recents document and carries on with what was declared', async () => {
    const daemon = await elect('absent-recents');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('declared-only', { rail: { mode: 'collapsed' } });
    const id = await session(socket);
    const report = ok(
      await rpc(socket, {
        op: 'cutover.start',
        args: [{ recents: join(box, 'nothing-here.json'), declared: [alpha.repo] }],
        session: id,
      }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    expect(report.notes.join('\n')).toContain('no legacy recents document');
    expect(report.seed.preferences).toEqual({ ...DEFAULT_PREFERENCES, railMode: 'collapsed' });
  }, 240_000);

  it('fails the conversion on a recents document that is present and unreadable', async () => {
    const daemon = await elect('corrupt-recents');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('corrupt-src', { rail: { mode: 'auto' } });
    const bad = join(box, `bad-recents-${(n += 1)}.json`);
    await writeFile(bad, '{ "version": 1, "repos": [ {');
    const id = await session(socket);
    const error = refusal(
      await rpc(socket, {
        op: 'cutover.start',
        args: [{ recents: bad, declared: [alpha.repo] }],
        session: id,
      }),
    );
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain('malformed present input fails the conversion');
    // Nothing was converted: the refusal came before anything was fenced.
    const manifest = JSON.parse(await gitIn(alpha.dataDir, 'show', 'orchestrator:manifest.json')) as {
      format: number;
    };
    expect(manifest.format).toBe(2);
  }, 240_000);

  it('fails the conversion on a layout document that is present and unreadable', async () => {
    const daemon = await elect('corrupt-layout');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('bad-layout', { split: { width: 'as wide as you like' } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'bad-layout', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);
    const id = await session(socket);
    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain('layout/main.json');
    expect(error.message).toContain('malformed present input fails the conversion');
  }, 240_000);
});

// ── unresolved legacy recents ───────────────────────────────────────────

describe('a recent that resolves to nothing becomes a record, never a registration', () => {
  it('restores an unavailable screen, refuses a handle, and keeps its views quarantined', async () => {
    const daemon = await elect('unresolved');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('resolves', { split: { width: 480 } });
    const gone = join(box, `gone-${(n += 1)}`);
    const recents = await writeRecents([
      { path: alpha.repo, name: 'resolves', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: gone, name: 'gone', lastOpened: '2026-09-03T12:00:00.000Z' },
    ]);
    // The old UI had a window on the repository that is no longer there. Its
    // tabs are imported — and quarantined with the unresolved record.
    const tabExport = await writeTabExport([
      { checkout: alpha.repo, active: true, tabs: v1Tabs('root', 'tab-1') },
      { checkout: gone, active: false, tabs: v1Tabs('root', 'tab-9') },
    ]);

    const id = await session(socket);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents, tabExport }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    expect(report.published?.legacyRecents).toBe(1);
    expect(report.repositories.find((entry) => entry.declared === gone)?.available).toBe(false);
    expect(report.notes.join('\n')).toContain('unresolved legacy recents');

    // The open list carries it, tagged, and it restores an unavailable screen.
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    const entry = state.open.find((open) => open.kind === 'legacy-recent');
    expect(entry).toBeDefined();
    expect(entry?.availability).toBe('unavailable');
    expect(entry?.checkout).toBe(gone);

    // It cannot receive a handle. Its ID addresses a `legacy_recents` row, and
    // that table has no common directory, no fingerprint and no availability —
    // "never referenced by a handle or a tether" — so offering its ID where a
    // handle goes is not a handle at all.
    const denied = refusal(
      await rpc(socket, { op: 'view.read', args: [], session: id, handle: entry?.id }),
    );
    expect(denied.code).toBe('ORK_HANDLE_INVALID');
    expect(
      refusal(await rpc(socket, { op: 'tether', args: ['x', 'y'], session: id, handle: entry?.id }))
        .code,
    ).toBe('ORK_HANDLE_INVALID');

    // Explicit Open of a real repository at that name creates a *new*
    // registration, and the quarantined view is not adopted into it: "this
    // conservative rule does not add an implicit state-transfer action".
    await mkdir(gone, { recursive: true });
    await execFileP('git', ['init', '-b', 'main'], { cwd: gone });
    await gitIn(gone, 'commit', '--allow-empty', '-m', 'init');
    await OrkStore.init(gone);
    const reopened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: gone }], session: id }),
    ) as RepoOpenResult;
    const view = ok(
      await rpc(socket, { op: 'view.read', args: [], session: id, handle: reopened.handle }),
    ) as { tabs: unknown; refusal: string | null };
    expect(view.tabs).toBe(null);
    expect(view.refusal).toBe(null);

    // And the quarantined document is still on the unresolved record, which is
    // where it stays until somebody decides otherwise. Read straight out of
    // local state, because there is deliberately no operation that hands a
    // quarantined view to a caller: it is held for diagnosis, not for use.
    const { Database } = await import('bun:sqlite');
    const db = new Database(join(daemon.home, 'state.sqlite3'), { readonly: true });
    try {
      const rows = db
        .query('select checkout_path, quarantined_view from legacy_recents')
        .all() as { checkout_path: string; quarantined_view: string | null }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.checkout_path).toBe(gone);
      expect(rows[0]?.quarantined_view).toContain('tab-9');
    } finally {
      db.close();
    }
  }, 240_000);
});

// ── the seed happens once ───────────────────────────────────────────────

describe('the global seed happens once', () => {
  it('refuses a second cutover of a home whose seed has run, and a later import does not reseed', async () => {
    const daemon = await elect('seed-once');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('first', { split: { width: 333 } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'first', lastOpened: '2026-09-05T12:00:00.000Z' },
    ]);
    const id = await session(socket);
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.seed.preferences.panelWidth).toBe(333);

    // A second initial batch is refused outright — before anything is fenced.
    const error = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(error.code).toBe('ORK_CUTOVER_BLOCKED');
    expect(error.message).toContain('seed happens once');

    // And a repository this home has not seen is a *later* import, which
    // converts the repository and leaves the window arrangement alone.
    const beta = await makeLegacyRepo('later', { split: { width: 888 } });
    const opened = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: beta.repo }], session: id }),
    ) as RepoOpenResult;
    ok(await rpc(socket, { op: 'migration.start', args: [], session: id, handle: opened.handle }));

    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences.panelWidth).toBe(333);
    expect(state.globalSeedCompleted).toBe(true);
  }, 240_000);
});

// ── failure, maintenance, and the resume ────────────────────────────────

describe('a cutover that stops keeps everything, and finishing it loses nothing', () => {
  it('holds the home in maintenance, answers old endpoints with ORK_UPGRADE_REQUIRED, and resumes', async () => {
    const daemon = await elect('stops');
    const socket = homeSocketPath(daemon.home);
    const alpha = await makeLegacyRepo('will-convert', { split: { width: 640 }, rail: { mode: 'collapsed' } });
    const beta = await makeLegacyRepo('will-fail', { split: { width: 100 } });
    const recents = await writeRecents([
      { path: alpha.repo, name: 'will-convert', lastOpened: '2026-09-05T12:00:00.000Z' },
      { path: beta.repo, name: 'will-fail', lastOpened: '2026-09-01T12:00:00.000Z' },
    ]);
    // A managed CLI installation, so the entry-point retirement has something
    // to retire and something to put back.
    await mkdir(join(daemon.home, 'bin'), { recursive: true });
    const shim = shimPath(daemon.home);
    await writeFile(shim, '#!/bin/sh\nexec bun the-real-cli "$@"\n');
    await chmod(shim, 0o755);

    // Beta's data worktree is dirty, which the conversion planner refuses —
    // "the conversion stops here rather than committing work it did not plan".
    await writeFile(join(beta.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');

    const id = await session(socket);
    const stopped = refusal(await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }));
    expect(stopped.message).toContain('uncommitted changes');

    // The home stays in maintenance, and every ordinary request says so.
    for (const op of ['state.read', 'tethers']) {
      const denied = refusal(await rpc(socket, { op, args: [], session: id }));
      expect(denied.code, op).toBe(ORK_SERVICE_MAINTENANCE);
      expect(denied.message, op).toContain('initial cutover');
    }

    // The managed launch entry point answers with a refusal, and the original
    // bytes are in the recovery set rather than replaced by a guess.
    expect(await readFile(shim, 'utf8')).toContain('in maintenance');
    const record = readCutoverRecord(join(daemon.home, 'migrations', stoppedMigration(daemon.home)))!;
    expect(record.state).not.toBe('ready');
    expect(await readFile(record.retiredEntryPoints[0]!.saved, 'utf8')).toContain('the-real-cli');

    // The old endpoints answer ORK_UPGRADE_REQUIRED while maintenance lasts,
    // so an inherited client fails with a code it can act on rather than with
    // a connection error it would read as "no daemon here, start one".
    const answered = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { socketPath: legacyEndpointPath(alpha.commonDir), path: '/rpc', method: 'POST' },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks).toString()));
        },
      );
      req.on('error', reject);
      req.end('{"op":"snapshot","args":[]}');
    });
    expect((JSON.parse(answered) as { error: { code: string } }).error.code).toBe(ORK_UPGRADE_REQUIRED);

    // Alpha converted before beta failed, and its fence is gone. A claim taken
    // on it *since* must survive the resume: "do not repeat claim clearing on
    // subsequently created work".
    expect(readFence(alpha.commonDir).kind).toBe('none');
    const store = await OrkStore.open(alpha.repo);
    const fresh = await store.createNode({ type: 'feature', title: 'work that happened since' });
    await store.acquireClaim(fresh.fm.id, 'a-new-worker');

    // The operator fixes beta. The resume finishes the batch.
    await rm(join(beta.dataDir, 'nodes', 'a-stray-file.md'));
    const report = ok(
      await rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }),
    ) as CutoverReport;
    expect(report.state).toBe('ready');
    expect(report.resumed).toBe(true);
    expect(report.published).toMatchObject({ registrations: 2, views: 2 });

    // The imports were not lost and not recomputed from sources that no longer
    // exist: alpha's 640px panel is the seed, and alpha's layout document has
    // had its migrated keys stripped by the conversion that already ran.
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences.panelWidth).toBe(640);
    expect(state.preferences.railMode).toBe('collapsed');

    // The claim taken since is untouched.
    const reopened = await OrkStore.open(alpha.repo);
    const node = await reopened.getNode(fresh.fm.id);
    expect((node.fm.meta as Record<string, unknown> | undefined)?.claimed).toBe('a-new-worker');

    // The entry point is back, byte for byte, and the responders are gone.
    expect(await readFile(shim, 'utf8')).toContain('the-real-cli');
    expect(await endpointLive(legacyEndpointPath(alpha.commonDir))).toBe(false);
    expect(await endpointLive(legacyEndpointPath(beta.commonDir))).toBe(false);
  }, 300_000);
});

/** The one migration directory this home's stopped cutover left behind. */
function stoppedMigration(home: string): string {
  const { readdirSync } = require('node:fs') as typeof import('node:fs');
  const dirs = readdirSync(join(home, 'migrations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const dir of dirs) {
    if (readCutoverRecord(join(home, 'migrations', dir)) !== null) return dir;
  }
  throw new Error(`no cutover record under ${home}`);
}

/** The node files on a data branch, so a test can read one back. */
async function readdirNodes(dataDir: string): Promise<string[]> {
  const listed = await gitIn(dataDir, 'ls-tree', '--name-only', 'orchestrator:nodes');
  return listed
    .split('\n')
    .filter((line) => line.endsWith('.md'))
    .map((line) => `nodes/${line}`);
}
