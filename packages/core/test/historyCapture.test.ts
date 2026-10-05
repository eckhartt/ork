import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoFencePath } from '../src/fence.js';
import { acquireRepoLock } from '../src/supervised/lock.js';
import {
  captureHistory,
  ORK_IMPORT_PAUSED,
  readCapture,
  type ImportError,
} from '../src/historyImport.js';
import { FIXTURE_GIT, makeSourceGraph, refsOf, sh, type SourceGraph } from './historyFixture.js';

/**
 * Source-side capture for the initial history import (ticket `01M44WRTJQ`,
 * specification `01M44SZ5ZZ` §10). Disposable local repositories only: a
 * laptop-shaped source and a local bare "GitHub". No real remote, account,
 * credential or live graph is touched.
 */

let box: string;
let n = 0;
const fresh = async (): Promise<SourceGraph> => makeSourceGraph(join(box, `g${(n += 1)}`));

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-capture-'));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

async function pausedBy(promise: Promise<unknown>): Promise<ImportError> {
  const err = (await promise.then(
    () => null,
    (e: unknown) => e,
  )) as ImportError | null;
  expect(err, 'capture should have paused').not.toBeNull();
  expect(err!.code).toBe(ORK_IMPORT_PAUSED);
  return err!;
}

describe('capture of a stopped, committed source graph', () => {
  it('captures complete graph history and inventory without running Git in the source', async () => {
    const g = await fresh();
    const before = refsOf(g.commonDir);
    const out = join(g.dir, 'capture');
    const { manifest, digest } = await captureHistory({ source: g.source, git: FIXTURE_GIT, out });

    // Source unchanged, no hostile program ran, the writer is free to resume.
    expect(refsOf(g.commonDir)).toBe(before);
    for (const m of g.markers) expect(existsSync(m), m).toBe(false);
    expect(readFileSync(join(g.source, 'src', 'app.ts'), 'utf8')).toContain('uncommitted');
    expect(existsSync(g.draft)).toBe(true);
    acquireRepoLock(g.commonDir).release();

    // Local versus GitHub: the local branch contains GitHub's and two local-only commits.
    expect(manifest.github).toMatchObject({ head: g.pushedHead, relation: 'local-ahead', localOnlyCommits: 2, remoteOnlyCommits: 0 });
    expect(manifest.intendedSource).toMatchObject({ ref: 'refs/heads/orchestrator', head: g.head });
    expect(manifest.source).toMatchObject({ head: g.head, graphFormat: 3, worktree: 'clean', objectFormat: 'sha1' });

    // Graph refs only: data branch and provenance copied, remote-tracking recorded, source refs counted.
    expect(manifest.refs.map((r) => [r.name, r.role, r.copied])).toEqual([
      ['refs/heads/orchestrator', 'data-branch', true],
      ['refs/ork-recovery/fixture/orchestrator', 'provenance', true],
      ['refs/remotes/origin/orchestrator', 'remote-tracking', false],
    ]);
    expect(manifest.excludedRefs).toBe(3); // main, feature, v1
    expect(Object.keys(manifest.bundle.heads).sort()).toEqual(['refs/heads/orchestrator', 'refs/ork-recovery/fixture/orchestrator']);

    // History: every data-branch commit, nothing from the source code.
    const commits = Number(sh(g.source, 'rev-list', '--count', 'refs/heads/orchestrator'));
    expect(manifest.history.commits).toBe(commits);
    expect(manifest.history.dataBranchCommits).toEqual(sh(g.source, 'rev-list', 'refs/heads/orchestrator').split('\n').sort());
    expect(manifest.history.dataBranchCommits).toContain(g.pushedHead);
    expect(manifest.history.roots).toEqual([sh(g.source, 'rev-list', '--max-parents=0', 'refs/heads/orchestrator')]);
    const check = join(g.dir, 'check.git');
    sh(g.dir, 'init', '-q', '--bare', check);
    sh(check, 'bundle', 'unbundle', join(out, 'history.bundle'));
    expect(() => sh(check, 'cat-file', '-e', g.codeCommit)).toThrow();
    sh(check, 'cat-file', '-e', g.head);
    expect(existsSync(join(check, 'objects', 'info', 'alternates'))).toBe(false);

    // Content: every artifact kind, nodes with parents, edges and the claim.
    expect(manifest.content.kinds).toMatchObject({ manifest: 1, config: 1, node: 5, layout: 2, asset: 2 }); // four nodes and nodes/.gitkeep
    expect(manifest.content.nodes).toHaveLength(4);
    expect(manifest.content.kinds.prompt).toBeGreaterThanOrEqual(2);
    const asset = manifest.content.artifacts.find((a) => a.path === 'assets/logo.png')!;
    expect(asset.size).toBe(g.asset.length);
    const byId = new Map(manifest.content.nodes.map((x) => [x.id, x]));
    expect(byId.get(g.nodes.child)!.parent).toBe(g.nodes.root);
    expect(byId.get(g.nodes.local)!.parent).toBe(g.nodes.root);
    expect(byId.get(g.nodes.claimed)!.edges).toEqual([{ to: g.nodes.child, type: 'blocks' }]);
    expect(byId.get(g.nodes.claimed)!.claim?.owner).toBe(g.claimOwner);
    expect(byId.get(g.nodes.claimed)!.claim?.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(manifest)).not.toContain(g.claimToken);
    expect(manifest.content.problems).toEqual([]);

    // The written capture reads back canonically, digest and all.
    const read = readCapture(out);
    expect(read.digest).toBe(digest);
    expect(read.manifest).toEqual(manifest);
  });

  it('records the observed loader problems rather than hiding them', async () => {
    const g = await fresh();
    writeFileSync(join(g.worktree, 'nodes', 'broken.md'), 'no frontmatter here\n');
    sh(g.worktree, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', 'add', '-A');
    sh(g.worktree, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'commit', '-q', '-m', 'a hand-broken node');
    const { manifest } = await captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'capture') });
    expect(manifest.content.problems.map((p) => p.file)).toEqual(['nodes/broken.md']);
  });
});

describe('capture pauses, writes nothing and leaves the source authority as it was', () => {
  it('pauses on uncommitted, unknown or ignored graph files; source dirt and drafts never block', async () => {
    const g = await fresh();
    const out = join(g.dir, 'capture');
    writeFileSync(join(g.worktree, 'nodes', 'stray.md'), '---\nid: x\n---\n');
    const err = await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out }));
    expect(err.reason).toBe('dirty-graph');
    expect(err.details.paths).toEqual(['nodes/stray.md']);
    expect(existsSync(out)).toBe(false);
    acquireRepoLock(g.commonDir).release();
  });

  it('pauses on a modified committed graph file', async () => {
    const g = await fresh();
    writeFileSync(join(g.worktree, 'config.yml'), `${readFileSync(join(g.worktree, 'config.yml'), 'utf8')}# edited\n`);
    const err = await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'capture') }));
    expect(err.reason).toBe('dirty-graph');
    expect(err.details.paths).toEqual(['config.yml']);
  });

  it('pauses while a local writer holds the repository lock, and under a maintenance fence', async () => {
    const g = await fresh();
    const held = acquireRepoLock(g.commonDir);
    try {
      expect((await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'c1') }))).reason).toBe('writer-active');
    } finally {
      held.release();
    }
    writeFileSync(repoFencePath(g.commonDir), '{}\n');
    expect((await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'c2') }))).reason).toBe('maintenance-fence');
  });

  it('pauses when GitHub (as last fetched) holds commits the local branch lacks', async () => {
    const g = await fresh();
    const other = join(g.dir, 'other');
    sh(g.dir, 'clone', '-q', '--branch', 'orchestrator', g.github, other);
    writeFileSync(join(other, 'prompts', 'remote.md'), 'pushed elsewhere\n');
    sh(other, 'add', '-A');
    sh(other, 'commit', '-q', '-m', 'remote-only');
    sh(other, 'push', '-q', 'origin', 'orchestrator');
    sh(g.source, '-c', 'core.fsmonitor=false', 'fetch', '-q', 'origin');
    const err = await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'capture') }));
    expect(err.reason).toBe('remote-not-contained');
    expect(err.details).toMatchObject({ relation: 'diverged', localOnlyCommits: 2, remoteOnlyCommits: 1 });
  });

  it('refuses a graph that is not format 3 instead of converting it', async () => {
    const g = await fresh();
    writeFileSync(join(g.worktree, 'manifest.json'), '{"format":2}\n');
    sh(g.worktree, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'commit', '-q', '-am', 'format 2');
    expect((await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'capture') }))).reason).toBe('source-format');
  });

  it('pauses on an interrupted Git operation on the data branch', async () => {
    const g = await fresh();
    writeFileSync(join(g.commonDir, 'refs', 'heads', 'orchestrator.lock'), '');
    expect((await pausedBy(captureHistory({ source: g.source, git: FIXTURE_GIT, out: join(g.dir, 'capture') }))).reason).toBe('git-in-progress');
  });
});
