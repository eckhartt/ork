import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrkStore, bodyVersion } from '../src/index.js';

/**
 * A disposable laptop-shaped source graph for history import tests: a source
 * checkout with application code, an `orchestrator` data branch with nodes,
 * edges, parents, a claim, layout, prompts and a binary asset, a local bare
 * "GitHub" remote holding an older graph head (so the source has local-only
 * commits), an ork provenance ref, unrelated source branches and tags, and —
 * last — hostile repository configuration that would run a program if any
 * Git process ever read it in the source. Nothing here is a real repository,
 * remote or credential.
 */

export const FIXTURE_GIT = process.env.ORK_MANAGED_TEST_GIT ?? execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@ork.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@ork.invalid',
};

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync(FIXTURE_GIT, args, { cwd, env: ENV, encoding: 'utf8' }).trim();
}

export interface SourceGraph {
  dir: string;
  /** The checkout. */
  source: string;
  commonDir: string;
  worktree: string;
  github: string;
  /** Marker files a hostile hook, fsmonitor or filter would create. Must never exist. */
  markers: string[];
  codeCommit: string;
  pushedHead: string;
  head: string;
  nodes: { root: string; child: string; claimed: string; local: string };
  claimOwner: string;
  claimToken: string;
  asset: Buffer;
  /** Somewhere outside the repository holding a client GUI draft. */
  draft: string;
}

export async function makeSourceGraph(dir: string): Promise<SourceGraph> {
  mkdirSync(dir, { recursive: true });
  const source = join(dir, 'laptop');
  const github = join(dir, 'github.git');
  mkdirSync(source);
  sh(source, 'init', '-q', '-b', 'main');
  mkdirSync(join(source, 'src'));
  writeFileSync(join(source, 'src', 'app.ts'), 'export const app = 1;\n');
  sh(source, 'add', '-A');
  sh(source, 'commit', '-q', '-m', 'app: initial');
  const codeCommit = sh(source, 'rev-parse', 'HEAD');
  sh(dir, 'init', '-q', '--bare', github);
  sh(source, 'remote', 'add', 'origin', github);

  const store = await OrkStore.init(source);
  const root = await store.createNode({ type: 'feature', title: 'Root plan', body: 'The root.' });
  const child = await store.createNode({ type: 'feature', title: 'Child', body: 'Under the root.', parent: root.fm.id });
  const claimed = await store.createNode({ type: 'feature', title: 'Claimed work', edges: [{ to: child.fm.id, type: 'blocks' }] });
  const hold = await store.acquireClaim(claimed.fm.id, 'builder-session');
  await store.writeLayout('main', { nodes: { [root.fm.id]: { x: 10, y: 20 } } });
  const worktree = join(source, '.git', 'ork', 'worktree');
  const asset = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), randomBytes(64)]);
  writeFileSync(join(worktree, 'assets', 'logo.png'), asset);
  writeFileSync(join(worktree, 'prompts', 'local-prompt.md'), 'A prompt only this graph has.\n');
  sh(worktree, 'add', '-A');
  sh(worktree, 'commit', '-q', '-m', 'assets: logo and prompt');
  const recoveryPoint = sh(worktree, 'rev-parse', 'HEAD');
  sh(source, 'push', '-q', 'origin', 'orchestrator');
  sh(source, 'fetch', '-q', 'origin');
  const pushedHead = sh(source, 'rev-parse', 'refs/remotes/origin/orchestrator');

  // Local-only work GitHub never saw.
  const local = await store.createNode({ type: 'feature', title: 'Local only', body: 'Never pushed.', parent: root.fm.id });
  const body = await store.getNode(root.fm.id);
  await store.setBody(root.fm.id, 'The root, edited locally.', bodyVersion(body.body));
  const head = sh(source, 'rev-parse', 'refs/heads/orchestrator');

  // Graph provenance, and unrelated source refs that must never be copied.
  sh(source, 'update-ref', 'refs/ork-recovery/fixture/orchestrator', recoveryPoint);
  sh(source, 'branch', 'feature', codeCommit);
  sh(source, 'tag', 'v1', codeCommit);

  // Unrelated dirty application source, and a GUI draft outside the repository.
  writeFileSync(join(source, 'src', 'app.ts'), 'export const app = 2; // uncommitted\n');
  const draft = join(dir, 'gui-drafts', 'draft.json');
  mkdirSync(join(dir, 'gui-drafts'));
  writeFileSync(draft, JSON.stringify({ node: root.fm.id, text: 'unsent draft' }));

  // Hostile configuration, last: any Git process reading it in the source runs a program.
  const markers = ['fsmonitor', 'hook', 'filter', 'include', 'pager'].map((m) => join(dir, `RAN-${m}`));
  const evil = (name: string): string => {
    const script = join(dir, `evil-${name}.sh`);
    writeFileSync(script, `#!/bin/sh\ntouch ${join(dir, `RAN-${name}`)}\ncat\n`);
    chmodSync(script, 0o755);
    return script;
  };
  const common = join(source, '.git');
  writeFileSync(join(dir, 'included.gitconfig'), `[core]\n\tpager = ${evil('include')}\n`);
  sh(source, 'config', 'core.fsmonitor', evil('fsmonitor'));
  sh(source, 'config', 'filter.evil.clean', evil('filter'));
  sh(source, 'config', 'filter.evil.smudge', evil('filter'));
  sh(source, 'config', 'include.path', join(dir, 'included.gitconfig'));
  sh(source, 'config', 'core.pager', evil('pager'));
  mkdirSync(join(common, 'info'), { recursive: true });
  writeFileSync(join(common, 'info', 'attributes'), '* filter=evil\n');
  mkdirSync(join(common, 'hooks'), { recursive: true });
  for (const hook of ['post-checkout', 'pre-commit', 'reference-transaction', 'post-index-change']) {
    writeFileSync(join(common, 'hooks', hook), `#!/bin/sh\ntouch ${join(dir, 'RAN-hook')}\n`);
    chmodSync(join(common, 'hooks', hook), 0o755);
  }
  if (existsSync(markers[0]!)) throw new Error('fixture setup ran a hostile program');

  return {
    dir,
    source,
    commonDir: common,
    worktree,
    github,
    markers,
    codeCommit,
    pushedHead,
    head,
    nodes: { root: root.fm.id, child: child.fm.id, claimed: claimed.fm.id, local: local.fm.id },
    claimOwner: hold.owner,
    claimToken: hold.token,
    asset,
    draft,
  };
}

/** Every ref in a repository, by plain `for-each-ref` with the hostile config bypassed (test inspection only). */
export function refsOf(gitDir: string): string {
  return execFileSync(FIXTURE_GIT, ['--git-dir', gitDir, '-c', 'core.fsmonitor=false', 'for-each-ref', '--format=%(refname) %(objectname)'], {
    env: ENV,
    encoding: 'utf8',
  }).trim();
}
