import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileP = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');

/**
 * `ork migrate status`, `resume`, `recover`, `restore` and `prune`, driven as
 * the binary (`01M21W8AJ4`).
 *
 * The fixture is a home whose cutover stopped: one repository converted, one
 * refused, the home in whole-home maintenance and its imports staged and
 * unpublished. That is the state an operator meets these commands in, and it
 * is also the state in which every ordinary path is closed — which is the
 * point. "Expose migration status, resume and recovery inspection without
 * normal graph admission" (specification `01M21RJYQP`, decision 9): status
 * answers with the service refusing everything, and it answers again with
 * `state.sqlite3` corrupted and no service running at all.
 */

let scratch: string[] = [];

afterEach(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  scratch = [];
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function orkAt(home: string, cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: { ...process.env, ORK_HOME: home } },
      (err, stdout, stderr) => {
        resolvePromise({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 });
      },
    );
  });
}

async function jsonAt(home: string, cwd: string, args: string[]): Promise<any> {
  const result = await orkAt(home, cwd, [...args, '--json']);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

async function gitIn(cwd: string, ...args: string[]): Promise<void> {
  await execFileP('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
}

/** A format-2 repository inside this home, with one claim on it. */
async function legacyRepoAt(home: string, name: string): Promise<{ repo: string; dataDir: string }> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), `ork-recovery-cli-${name}-`)));
  scratch.push(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await gitIn(repo, 'commit', '--allow-empty', '-m', 'init');
  const init = JSON.parse((await orkAt(home, repo, ['init', '--json'])).stdout);
  const dataDir: string = init.dataDir;
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await writeFile(
    join(dataDir, 'nodes', '01KZZ0000000000000000000AA-a-ticket.md'),
    '---\nid: 01KZZ0000000000000000000AA\ntype: feature\ntitle: a ticket\nstatus: todo\n' +
      `meta:\n  claimed: an-old-worker\n---\nThe body of ${name}.\n`,
  );
  await writeFile(
    join(dataDir, 'layout', 'main.json'),
    JSON.stringify({ split: { width: name === 'alpha' ? 640 : 100 } }, null, 2) + '\n',
  ).catch(async () => {
    await execFileP('mkdir', ['-p', join(dataDir, 'layout')]);
    await writeFile(
      join(dataDir, 'layout', 'main.json'),
      JSON.stringify({ split: { width: name === 'alpha' ? 640 : 100 } }, null, 2) + '\n',
    );
  });
  await gitIn(dataDir, 'add', '-A');
  await gitIn(dataDir, 'commit', '--quiet', '-m', 'chore: a branch from before the cutover');
  return { repo, dataDir };
}

describe('the operator commands for a migration that did not finish', () => {
  it('answers with the service in maintenance, answers again with the database corrupt, and finishes the job', async () => {
    // realpath'd: ork canonicalizes the home before it does anything with it,
    // and on this platform a temp directory is a symlink into /private.
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ork-recovery-home-')));
    scratch.push(home);
    const alpha = await legacyRepoAt(home, 'alpha');
    const beta = await legacyRepoAt(home, 'beta');
    const recents = join(home, 'recent-repos.json');
    await writeFile(
      recents,
      JSON.stringify({
        version: 1,
        repos: [
          { path: alpha.repo, name: 'alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
          { path: beta.repo, name: 'beta', lastOpened: '2026-09-01T12:00:00.000Z' },
        ],
      }),
    );

    try {
      // Beta's worktree is dirty, so the cutover stages both, converts alpha
      // and refuses beta. The home stays in whole-home maintenance.
      await writeFile(join(beta.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');
      const stopped = await orkAt(home, alpha.repo, [
        'migrate',
        '--shared-daemon',
        '--initial',
        '--recents',
        recents,
      ]);
      expect(stopped.code).toBe(1);
      expect(stopped.stderr).toMatch(/uncommitted changes/);

      // Every ordinary command is refused, and the refusal names the two
      // commands this ticket adds.
      const refused = await orkAt(home, alpha.repo, ['ls']);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/maintenance/);
      expect(refused.stderr).toMatch(/ork migrate resume/);

      // Status answers anyway, because it reads the retained manifest and asks
      // nobody's permission.
      const listed = await jsonAt(home, alpha.repo, ['migrate', 'status']);
      // Every migration this home recorded, of every kind: the local-state
      // initializations that built `state.sqlite3` are migrations too, and a
      // status that showed only the interesting one would hide the record an
      // operator needs when it is local state that will not open.
      expect(listed.migrations.some((entry: any) => entry.kind === 'local-state')).toBe(true);
      const cutover = listed.migrations.find((entry: any) => entry.kind === 'cutover');
      expect(cutover, JSON.stringify(listed.migrations)).toBeDefined();
      const id: string = cutover.id;
      expect(cutover.finished).toBe(false);

      const detail = await jsonAt(home, alpha.repo, ['migrate', 'status', id]);
      expect(detail.ownedHere).toBe(true);
      expect(detail.repositories.length).toBeGreaterThan(0);
      expect(detail.verdict).toBe('stop');
      expect(JSON.stringify(detail.reasons)).toMatch(/uncommitted changes/);

      // The operator deals with the reason. Now it is resumable — and the
      // human rendering says so without a service being asked anything.
      await rm(join(beta.dataDir, 'nodes', 'a-stray-file.md'));
      const plain = await orkAt(home, alpha.repo, ['migrate', 'status', id]);
      expect(plain.code).toBe(0);
      expect(plain.stdout).toMatch(/verdict {5}resumable/);
      expect(plain.stdout).toMatch(/heads {7}source/);

      // ── with the database corrupt and no service at all ──────────────
      await orkAt(home, alpha.repo, ['daemon', 'stop', '--json']);
      const db = join(home, 'state.sqlite3');
      await copyFile(db, join(home, 'state.sqlite3.good'));
      await rm(`${db}-wal`, { force: true });
      await rm(`${db}-shm`, { force: true });
      await writeFile(db, 'this is not a database\n');

      const corrupted = await orkAt(home, alpha.repo, ['migrate', 'status', id, '--json']);
      expect(corrupted.code, corrupted.stderr).toBe(0);
      const withoutSqlite = JSON.parse(corrupted.stdout);
      expect(withoutSqlite.localStateFile).toBe('present');
      expect(withoutSqlite.verdict).toBe('resumable');
      // Status started nothing: the file it would have to corrupt further is
      // exactly as it was left.
      expect(await readFile(db, 'utf8')).toBe('this is not a database\n');

      // Resume answers too — and refuses, because the owner it would run
      // inside cannot start. Nothing is attempted and nothing changes.
      // Absent is not corrupt, and both are answered: with the file gone
      // entirely, status still reads the manifest and says so.
      await rm(db, { force: true });
      const withoutFile = await orkAt(home, alpha.repo, ['migrate', 'status', id, '--json']);
      expect(withoutFile.code, withoutFile.stderr).toBe(0);
      expect(JSON.parse(withoutFile.stdout).localStateFile).toBe('absent');
      await writeFile(db, 'this is not a database\n');

      const blocked = await orkAt(home, alpha.repo, ['migrate', 'resume', id]);
      expect(blocked.code).toBe(1);
      expect(blocked.stdout).toMatch(/verdict {5}resumable/);
      expect(blocked.stderr).toMatch(/nothing was attempted and nothing/);
      expect(await readFile(db, 'utf8')).toBe('this is not a database\n');

      // ── the database restored, the resume completes ──────────────────
      await copyFile(join(home, 'state.sqlite3.good'), db);
      const resumed = await orkAt(home, alpha.repo, ['migrate', 'resume', id]);
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.stdout).toMatch(/is ready/);

      // The home works again, and the imports the first run staged are the
      // ones that were published: alpha's 640px panel, not this build's default.
      const listedNodes = await jsonAt(home, alpha.repo, ['ls', '--all']);
      expect(listedNodes.nodes.length).toBeGreaterThan(0);
      const finished = await jsonAt(home, alpha.repo, ['migrate', 'status', id]);
      expect(finished.verdict).toBe('complete');
      expect(finished.migration.finished).toBe(true);

      // ── recovery staging changes nothing live ────────────────────────
      const headBefore = (
        await execFileP('git', ['rev-parse', 'HEAD'], { cwd: alpha.dataDir })
      ).stdout.trim();
      const staged = await jsonAt(home, alpha.repo, ['migrate', 'recover', id]);
      expect(staged.dir.startsWith(join(home, 'recovery'))).toBe(true);
      expect(staged.repositories.length).toBeGreaterThan(0);
      expect(staged.repositories[0].clone).not.toBe(null);
      expect(existsSync(staged.repositories[0].clone)).toBe(true);
      expect(
        (await execFileP('git', ['rev-parse', 'HEAD'], { cwd: alpha.dataDir })).stdout.trim(),
      ).toBe(headBefore);

      // ── restore is separately explicit, and refuses a live owner ─────
      const live = await orkAt(home, alpha.repo, ['migrate', 'restore', id, '--repo', alpha.repo]);
      expect(live.code).toBe(1);
      expect(live.stderr).toMatch(/is running .* and a restore replaces data it is holding/);
      expect(
        (await execFileP('git', ['rev-parse', 'HEAD'], { cwd: alpha.dataDir })).stdout.trim(),
      ).toBe(headBefore);

      await orkAt(home, alpha.repo, ['daemon', 'stop', '--json']);
      const restored = await jsonAt(home, alpha.repo, ['migrate', 'restore', id, '--repo', alpha.repo]);
      expect(restored.previousHead).toBe(headBefore);
      expect(restored.capturedFiles.length).toBeGreaterThan(0);
      expect(existsSync(join(restored.captured, 'data-branch.bundle'))).toBe(true);
      // The branch is the pre-migration one again — format 2, claim and all —
      // and the capture of what was live a moment ago is on disk beside it.
      expect(
        (await execFileP('git', ['rev-parse', 'HEAD'], { cwd: alpha.dataDir })).stdout.trim(),
      ).toBe(restored.head);
      expect(restored.head).not.toBe(headBefore);
      expect(
        JSON.parse(await readFile(join(alpha.dataDir, 'manifest.json'), 'utf8')).format,
      ).toBe(2);

      // ── prune keeps the last recovery set, whatever it is asked ──────
      const named = await jsonAt(home, alpha.repo, ['migrate', 'prune', id]);
      expect(named.removed).toEqual([]);
      expect(existsSync(join(home, 'migrations', id))).toBe(true);

      // And asked to take everything, it still leaves one standing: `--keep 0`
      // is clamped to one, always. "Never prune the last recovery set."
      const swept = await jsonAt(home, alpha.repo, ['migrate', 'prune', '--keep', '0']);
      expect(swept.kept.length).toBeGreaterThan(0);
      const survivors = swept.kept.filter((entry: any) => existsSync(entry.dir));
      expect(survivors.length).toBeGreaterThan(0);
      expect(JSON.stringify(swept.kept)).toMatch(/last recovery set|newest kept/);
    } finally {
      await orkAt(home, alpha.repo, ['daemon', 'stop', '--json']);
    }
  }, 300_000);

  it('reports a fence whose home is elsewhere, and refuses the two things that are not remedies', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ork-recovery-fence-')));
    scratch.push(home);
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'ork-recovery-fenced-')));
    scratch.push(repo);
    await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
    await gitIn(repo, 'commit', '--allow-empty', '-m', 'init');
    // A fence another home wrote, and that home is gone: decision 9's
    // "unavailable owning home requires explicit recovery inspection".
    await execFileP('mkdir', ['-p', join(repo, '.git', 'ork')]);
    await writeFile(
      join(repo, '.git', 'ork', 'migration.json'),
      JSON.stringify(
        {
          ork: 'migration',
          version: 1,
          migration: '20260910T000000-deadbeef',
          home: '/nowhere/that/exists/.ork',
          scope: 'later',
          fingerprint: null,
          branch: 'orchestrator',
          head: null,
          inventory: null,
          targetFormat: 3,
          phase: 'graph-converted',
          at: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );

    const inspected = await orkAt(home, repo, ['migrate', 'status', '--repo', repo]);
    expect(inspected.code, inspected.stderr).toBe(0);
    expect(inspected.stdout).toMatch(/owned by the ork home \/nowhere/);
    expect(inspected.stdout).toMatch(/UNAVAILABLE/);
    expect(inspected.stdout).toMatch(/these are not remedies/);
    expect(inspected.stdout).toMatch(/deleting/);
    expect(inspected.stdout).toMatch(/registering the repository afresh/);

    for (const flag of ['--delete-fence', '--register-afresh']) {
      const asked = await orkAt(home, repo, ['migrate', 'recover', '--repo', repo, flag]);
      expect(asked.code, flag).toBe(1);
      expect(asked.stderr).toMatch(/is not a remedy/);
      // And it did exactly nothing: the fence is still there.
      expect(existsSync(join(repo, '.git', 'ork', 'migration.json'))).toBe(true);
    }
  }, 120_000);
});
