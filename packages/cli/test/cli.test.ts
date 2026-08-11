import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileP = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');

let repo: string;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function ork(args: string[], opts: { input?: string; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { cwd: opts.cwd ?? repo },
      (err, stdout, stderr) => {
        resolvePromise({
          stdout,
          stderr,
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
        });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

async function orkJson(args: string[], opts: { input?: string } = {}): Promise<any> {
  const result = await ork([...args, '--json'], opts);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-cli-'));
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
});

afterAll(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('ork CLI', () => {
  it('init creates the branch and is idempotent', async () => {
    const first = await orkJson(['init']);
    expect(first.branch).toBe('orchestrator');
    const second = await orkJson(['init']);
    expect(second.branch).toBe('orchestrator');
  });

  it('fails loudly outside an initialized repo', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'ork-noinit-'));
    await execFileP('git', ['init'], { cwd: elsewhere });
    const result = await ork(['ls'], { cwd: elsewhere });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/ork init/);
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('creates and lists nodes, resolves prefixes', async () => {
    const group = await orkJson(['create', 'group', 'Build sequence', '--status', 'active']);
    const feature = await orkJson([
      'create',
      'feature',
      'Core graph library',
      '--parent',
      group.id,
      '--status',
      'active',
      '--pr',
      '12',
      '--branch',
      'feat/core',
      '--meta',
      'estimate=L',
    ]);
    expect(feature.parent).toBe(group.id);
    expect(feature.bindings).toEqual({ pr: 12, branch: 'feat/core' });
    expect(feature.meta.estimate).toBe('L');

    const listed = await orkJson(['ls', group.id.slice(0, 20)]);
    expect(listed.nodes.map((n: any) => n.id)).toEqual([feature.id]);

    const shown = await orkJson(['show', 'core-graph-library']);
    expect(shown.id).toBe(feature.id);
  });

  it('derives blocked in ls output', async () => {
    const a = await orkJson(['create', 'feature', 'Blocker feat', '--status', 'active']);
    const b = await orkJson(['create', 'feature', 'Blocked feat', '--status', 'active']);
    await orkJson(['edge', 'add', a.id, 'blocks', b.id]);
    const shown = await orkJson(['show', b.id]);
    expect(shown.blocked).toBe(true);
    expect(shown.blockers).toEqual([a.id]);
    await orkJson(['status', a.id, 'done']);
    const after = await orkJson(['show', b.id]);
    expect(after.blocked).toBe(false);
  });

  it('body round-trips through stdin', async () => {
    const doc = await orkJson(['create', 'doc', 'Design notes']);
    await orkJson(['body', doc.id, '--stdin'], { input: '# Notes\n\nContent here.\n' });
    const printed = await ork(['body', doc.id]);
    expect(printed.stdout).toBe('# Notes\n\nContent here.\n');
  });

  it('session close refuses blank and thin summaries', async () => {
    const feature = await orkJson(['create', 'feature', 'Session target', '--status', 'active']);
    const blank = await ork(['session', 'close', '--node', feature.id, '--stdin'], { input: '  \n' });
    expect(blank.code).toBe(1);
    expect(blank.stderr).toMatch(/summary is required/);

    const thin = await ork(['session', 'close', '--node', feature.id, '--stdin'], { input: 'did stuff' });
    expect(thin.code).toBe(1);
    expect(thin.stderr).toMatch(/too thin/);

    const summary =
      '## What changed\n- built the thing end to end\n## Decisions made\n- kept it simple\n## Open questions\n- none\n## Links\n- Commits: abc123\n';
    const closed = await orkJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });
    expect(closed.type).toBe('session');
    expect(closed.parent).toBe(feature.id);
    expect(closed.status).toBe('done');
  });

  it('decision freeze surfaces through the CLI', async () => {
    const dec = await orkJson(['create', 'decision', 'Lock the stack', '--status', 'active']);
    await orkJson(['status', dec.id, 'done']);
    const edit = await ork(['retitle', dec.id, 'rewrite']);
    expect(edit.code).toBe(1);
    expect(edit.stderr).toMatch(/frozen/);
  });

  it('errors are JSON on --json', async () => {
    const result = await ork(['show', 'zzz-nope', '--json']);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error.code).toBe('ORK_NOT_FOUND');
  });

  it('write-skill --print emits the skill file', async () => {
    const result = await ork(['write-skill', '--print']);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^---\nname: ork\n/);
    expect(result.stdout).toMatch(/session close/);
  });
});
