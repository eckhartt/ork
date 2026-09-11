import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { newUlid } from '../src/ids.js';
import { git, type GitSeam } from '../src/git.js';
import { OrkStore } from '../src/store.js';
import {
  MIGRATION_PHASES,
  readFence,
  removeFence,
  repoFencePath,
  writeFence,
  type MaintenanceFence,
  type MigrationPhase,
} from '../src/fence.js';
import { LEGACY_PREFERENCES_DOCUMENT, applyFormat3, planFormat3 } from '../src/format3.js';
import { INVENTORY_FILE, backUpRepository, repositoryBackupDir } from '../src/migrationBackup.js';
import { writeJournal, type MigrationJournal } from '../src/migrationJournal.js';
import { migrationDirPath } from '../src/service.js';
import {
  ORK_RECOVERY_REFUSED,
  assessMigration,
  findMigration,
  inspectForeignFence,
  inspectOwningHome,
  listMigrations,
  pruneRecoverySets,
  refusedRemedy,
  restoreLocalState,
  restoreRepository,
  stageRecovery,
  type MigrationSummary,
} from '../src/recovery.js';
import { writeCutoverRecord, type CutoverRecord } from '../src/cutoverRecord.js';

/**
 * Migration status, resume and explicit recovery (`01M21W8AJ4`), at the level
 * that has no transport in it at all.
 *
 * Everything here is computed from the retained external manifest and the
 * repository beside it: no daemon is started, no socket is opened and SQLite
 * is never imported. That is not a convenience for the suite — it is the
 * property under test. "Expose migration status, resume and recovery
 * inspection without normal graph admission" (specification `01M21RJYQP`,
 * decision 9) means these answers must exist while the home is in maintenance
 * and while the database that would otherwise hold them cannot be opened.
 */

const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function commit(dataDir: string, message: string): Promise<void> {
  await git(dataDir, 'add', '-A');
  await git(dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
}

interface Fixture {
  home: string;
  repo: string;
  commonDir: string;
  dataDir: string;
  branch: string;
  registration: string;
  claimed: string;
}

/** A home, and a repository in it as the previous build left it: format 2, with a claim. */
async function legacyRepository(): Promise<Fixture> {
  const box = await mkdtemp(join(tmpdir(), 'ork-recovery-'));
  scratch.push(box);
  const home = join(box, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const repo = join(box, 'repo');
  await mkdir(repo, { recursive: true });
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  const store = await OrkStore.init(repo);
  const dataDir = store.dataDir;

  const claimed = newUlid();
  await writeFile(
    join(dataDir, 'nodes', `${claimed}-a-ticket.md`),
    `---\nid: ${claimed}\ntype: feature\ntitle: a claimed ticket\nstatus: todo\nmeta:\n  claimed: an-old-worker\n---\nThe body.\n`,
  );
  await mkdir(join(dataDir, 'layout'), { recursive: true });
  await writeFile(
    join(dataDir, LEGACY_PREFERENCES_DOCUMENT),
    JSON.stringify({ split: { width: 640 }, view: { mode: 'nested' } }, null, 2) + '\n',
  );
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await commit(dataDir, 'chore: a branch from before the cutover');

  return {
    home,
    repo,
    commonDir: join(repo, '.git'),
    dataDir,
    branch: store.branch,
    registration: 'reg-' + newUlid().slice(0, 8),
    claimed,
  };
}

const MIGRATION_ID = '20260910T120000-abcdef01';

/**
 * A conversion stopped at one of its phases, built the way the daemon's own
 * checkpoint machine builds it: the fence and the journal on disk before the
 * mutation each records.
 */
async function migrationStoppedAt(
  fixture: Fixture,
  phase: MigrationPhase | 'complete',
  opts: { home?: string; id?: string; scope?: 'initial' | 'later' } = {},
): Promise<{ id: string; dir: string; commit: string | null; sourceHead: string }> {
  const owner = opts.home ?? fixture.home;
  const id = opts.id ?? MIGRATION_ID;
  const dir = migrationDirPath(owner, id);
  await mkdir(dir, { recursive: true });
  const reached = MIGRATION_PHASES.indexOf(phase as MigrationPhase);
  const past = (target: MigrationPhase): boolean =>
    phase === 'complete' || reached >= MIGRATION_PHASES.indexOf(target);

  const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: id });
  const base: Omit<MaintenanceFence, 'phase' | 'at'> = {
    ork: 'migration',
    version: 1,
    migration: id,
    home: owner,
    scope: opts.scope ?? 'later',
    fingerprint: null,
    branch: fixture.branch,
    head: plan.head,
    inventory: null,
    targetFormat: 3,
  };
  const journal: MigrationJournal = {
    ork: 'migration-journal',
    version: 1,
    migration: id,
    scope: opts.scope ?? 'later',
    home: owner,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    targetFormat: 3,
    repositories: [
      {
        registration: fixture.registration,
        commonDir: fixture.commonDir,
        checkout: fixture.repo,
        branch: fixture.branch,
        phase: 'prepared',
        sourceHead: plan.head,
        resultHead: null,
        inventoryHash: null,
        publishedAt: null,
        fenceRemovedAt: null,
        error: null,
      },
    ],
  };
  const entry = journal.repositories[0]!;
  writeJournal(dir, journal);
  writeFence(fixture.commonDir, { ...base, phase: 'prepared', at: new Date().toISOString() });

  let hash: string | null = null;
  if (past('backed-up')) {
    const saved = await backUpRepository({
      migrationId: id,
      migrationDir: dir,
      registration: fixture.registration,
      commonDir: fixture.commonDir,
      dataDir: fixture.dataDir,
      branch: fixture.branch,
      head: plan.head,
      plan,
    });
    hash = saved.hash;
    entry.phase = 'backed-up';
    entry.inventoryHash = hash;
    writeJournal(dir, journal);
    writeFence(fixture.commonDir, {
      ...base,
      inventory: { id, hash },
      phase: 'backed-up',
      at: new Date().toISOString(),
    });
  }

  let converted: string | null = null;
  if (past('graph-converted')) {
    converted = await applyFormat3(plan);
    entry.phase = 'graph-converted';
    entry.resultHead = converted;
    writeJournal(dir, journal);
    writeFence(fixture.commonDir, {
      ...base,
      inventory: hash === null ? null : { id, hash },
      phase: 'graph-converted',
      at: new Date().toISOString(),
    });
  }
  if (past('published')) {
    entry.phase = 'published';
    entry.publishedAt = new Date().toISOString();
    writeJournal(dir, journal);
    writeFence(fixture.commonDir, {
      ...base,
      inventory: hash === null ? null : { id, hash },
      phase: 'published',
      at: new Date().toISOString(),
    });
  }
  if (phase === 'complete') {
    removeFence(fixture.commonDir);
    entry.phase = 'complete';
    entry.fenceRemovedAt = new Date().toISOString();
    writeJournal(dir, journal);
  }
  return { id, dir, commit: converted, sourceHead: plan.head };
}

async function assess(fixture: Fixture, id: string) {
  const migration = findMigration(fixture.home, id);
  return assessMigration({ home: fixture.home, migration });
}

// ── the manifest, listed and named ──────────────────────────────────────

describe('the retained manifest is the thing that answers', () => {
  it('lists what a home recorded, newest first, and resolves an unambiguous prefix', async () => {
    const fixture = await legacyRepository();
    await migrationStoppedAt(fixture, 'backed-up', { id: '20260901T000000-aaaaaaaa' });
    await migrationStoppedAt(fixture, 'prepared', { id: '20260902T000000-bbbbbbbb' });

    const listed = listMigrations(fixture.home);
    expect(listed.map((entry) => entry.id)).toEqual([
      '20260902T000000-bbbbbbbb',
      '20260901T000000-aaaaaaaa',
    ]);
    expect(listed[0]?.kind).toBe('repository');
    expect(listed.every((entry) => !entry.finished)).toBe(true);
    expect(findMigration(fixture.home, '20260901').id).toBe('20260901T000000-aaaaaaaa');
  });

  it('refuses a prefix that names several, and a name that names none', async () => {
    const fixture = await legacyRepository();
    await migrationStoppedAt(fixture, 'prepared', { id: '20260903T000000-aaaaaaaa' });
    await migrationStoppedAt(fixture, 'prepared', { id: '20260903T000000-bbbbbbbb' });
    expect(() => findMigration(fixture.home, '20260903')).toThrow(/names 2 migrations/);
    expect(() => findMigration(fixture.home, 'nope')).toThrow(/no migration 'nope' is recorded/);
  });

  it('reads a cutover record whole, and a stopped one is unfinished', async () => {
    const fixture = await legacyRepository();
    const { dir, id } = await migrationStoppedAt(fixture, 'backed-up', { scope: 'initial' });
    const record: CutoverRecord = {
      ork: 'cutover',
      version: 1,
      migration: id,
      home: fixture.home,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: 'failed',
      stoppedAt: 'staged',
      error: 'beta had uncommitted changes',
      repositories: [],
      sources: {
        recents: { path: '/x/recent-repos.json', state: 'absent', note: null },
        tabExport: { path: '', state: 'absent', note: null },
      },
      retiredEntryPoints: [],
      legacyEndpoints: [],
      seed: null,
      published: false,
    };
    writeCutoverRecord(dir, record);

    const summary = findMigration(fixture.home, id);
    expect(summary.kind).toBe('cutover');
    // A cutover that stopped for explicit recovery is *not* history: decision
    // 2's table keeps its home in maintenance until an operator says
    // otherwise, and a command that treated it as finished would leave that
    // home with no way out.
    expect(summary.finished).toBe(false);
    expect(summary.state).toBe('failed');
    expect(summary.error).toContain('uncommitted changes');
    expect(summary.cutover?.stoppedAt).toBe('staged');
  });
});

// ── the comparison a resume is entitled to make ─────────────────────────

describe('resume compares heads, hashes, fingerprints and checkpoints', () => {
  it('is resumable where the branch is exactly where the manifest left it', async () => {
    const fixture = await legacyRepository();
    const { id, sourceHead } = await migrationStoppedAt(fixture, 'backed-up');
    const assessment = await assess(fixture, id);

    expect(assessment.verdict).toBe('resumable');
    const [entry] = assessment.repositories;
    expect(entry?.currentHead).toBe(sourceHead);
    expect(entry?.fence.present).toBe(true);
    expect(entry?.fence.ownedHere).toBe(true);
    expect(entry?.backup.hashMatches).toBe(true);
    expect(entry?.backup.bundleVerifies).toBe(true);
    expect(entry?.worktree).toBe('clean');
    expect(entry?.conversion).toBe('not-started');
  });

  it('stops when the data branch moved under the fence, and names both heads', async () => {
    const fixture = await legacyRepository();
    const { id, sourceHead } = await migrationStoppedAt(fixture, 'backed-up');
    await writeFile(join(fixture.dataDir, 'nodes', 'later.md'), '---\nid: x\n---\nlater\n');
    await commit(fixture.dataDir, 'chore: somebody committed under the fence');

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('stop');
    expect(assessment.reasons.join(' ')).toContain(sourceHead);
    expect(assessment.reasons.join(' ')).toMatch(/branch is at/);
  });

  it('stops on a dirty worktree rather than converting around it', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'backed-up');
    await writeFile(join(fixture.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('stop');
    expect(assessment.repositories[0]?.worktree).toBe('dirty');
    expect(assessment.reasons.join(' ')).toMatch(/uncommitted changes/);
  });

  it('stops when the recovery set no longer hashes to what the fence records', async () => {
    const fixture = await legacyRepository();
    const { id, dir } = await migrationStoppedAt(fixture, 'backed-up');
    const inventoryPath = join(repositoryBackupDir(dir, fixture.registration), INVENTORY_FILE);
    const text = await readFile(inventoryPath, 'utf8');
    await writeFile(inventoryPath, text.replace('"version": 1', '"version": 1 '));

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('stop');
    expect(assessment.repositories[0]?.backup.hashMatches).toBe(false);
    expect(assessment.reasons.join(' ')).toMatch(/no longer hashes/);
  });

  it('stops when the common directory has been replaced since it was fenced', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'backed-up');
    // The fingerprint the fence froze, made to name a different incarnation —
    // which is what a replaced directory looks like from here.
    const reading = readFence(fixture.commonDir);
    expect(reading.kind).toBe('fence');
    const fence = (reading as { fence: MaintenanceFence }).fence;
    writeFence(fixture.commonDir, {
      ...fence,
      fingerprint: { device: '1', inode: '2', birth: '3' },
    });

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('stop');
    expect(assessment.repositories[0]?.identity.matches).toBe(false);
    expect(assessment.reasons.join(' ')).toMatch(/has been replaced/);
  });

  it('recognizes a commit that landed before its checkpoint, and reports the work above it', async () => {
    const fixture = await legacyRepository();
    // The conversion committed and the journal never heard: the fence and the
    // journal both still say `backed-up`.
    const { id, dir, sourceHead } = await migrationStoppedAt(fixture, 'backed-up');
    const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: id });
    const commitSha = await applyFormat3(plan);
    // And work happened on top of it, with a claim taken since.
    const since = newUlid();
    await writeFile(
      join(fixture.dataDir, 'nodes', `${since}-work-since.md`),
      `---\nid: ${since}\ntype: feature\ntitle: work that happened since\nstatus: todo\nmeta:\n  claimed: a-new-worker\n---\nsince\n`,
    );
    await commit(fixture.dataDir, 'node: create work that happened since');
    void dir;

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('resumable');
    const [entry] = assessment.repositories;
    expect(entry?.conversion).toBe('committed');
    expect(entry?.foundCommit).toBe(commitSha);
    expect(entry?.recordedHead).toBe(sourceHead);
    expect(entry?.postMigration).toHaveLength(1);
    expect(entry?.postMigration[0]?.subject).toContain('work that happened since');
    expect(assessment.reasons.join(' ')).toMatch(/recognized rather than made again/);
  });

  it('stops when the journal records a migration commit the branch does not have', async () => {
    const fixture = await legacyRepository();
    const { id, dir } = await migrationStoppedAt(fixture, 'graph-converted');
    // The commit is thrown away under the fence — a branch reset by hand, or a
    // repository restored from somewhere else.
    await git(fixture.dataDir, 'reset', '--hard', '--quiet', 'HEAD~1');

    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('stop');
    expect(assessment.repositories[0]?.conversion).toBe('missing');
    expect(assessment.reasons.join(' ')).toMatch(/not in the branch's history/);
    void dir;
  });

  it('is complete once the journal says complete and the fence is gone', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'complete');
    const assessment = await assess(fixture, id);
    expect(assessment.verdict).toBe('complete');
    expect(assessment.repositories[0]?.fence.present).toBe(false);
    expect(existsSync(repoFencePath(fixture.commonDir))).toBe(false);
  });

  it('refuses a migration another home owns, and never offers to remove its fence', async () => {
    const fixture = await legacyRepository();
    const elsewhere = join(fixture.home, '..', 'other-home');
    await mkdir(elsewhere, { recursive: true });
    const { id } = await migrationStoppedAt(fixture, 'backed-up', { home: elsewhere });
    // The manifest is under the *other* home; this one sees only the fence.
    const inspection = inspectForeignFence(fixture.commonDir, fixture.home);
    expect(inspection.fence.ownedHere).toBe(false);
    expect(inspection.refusal).toMatch(/only that home may resume it/);
    expect(inspection.refusal).toMatch(/do not remove the fence/);
    expect(inspection.refusedPaths.join(' ')).toMatch(/deleting/);
    expect(inspection.refusedPaths.join(' ')).toMatch(/registering the repository afresh/);
    expect(inspection.owner?.available).toBe(true);

    // And when that home is gone, it is reported for inspection — still not a
    // fence to delete.
    await rm(elsewhere, { recursive: true, force: true });
    const gone = inspectForeignFence(fixture.commonDir, fixture.home);
    expect(gone.owner?.available).toBe(false);
    expect(gone.owner?.why).toMatch(/not on this machine any more/);
    expect(inspectOwningHome(fixture.home).available).toBe(true);
    expect(() => {
      throw refusedRemedy('delete-fence', fixture.commonDir);
    }).toThrow(/is not a remedy/);
    expect(() => {
      throw refusedRemedy('register-afresh', fixture.commonDir);
    }).toThrow(/second live authority/);
    void id;
  });
});

// ── explicit recovery ───────────────────────────────────────────────────

describe('explicit recovery stages what is retained and changes nothing live', () => {
  it('stages the backups into a location of its own and reports both heads', async () => {
    const fixture = await legacyRepository();
    const { id, sourceHead } = await migrationStoppedAt(fixture, 'graph-converted');
    const since = newUlid();
    await writeFile(join(fixture.dataDir, 'nodes', `${since}-after.md`), `---\nid: ${since}\n---\nafter\n`);
    await commit(fixture.dataDir, 'node: work after the migration');
    const headBefore = await git(fixture.dataDir, 'rev-parse', fixture.branch);

    const migration = findMigration(fixture.home, id);
    const assessment = await assessMigration({ home: fixture.home, migration });
    const staging = await stageRecovery({ home: fixture.home, migration, assessment });

    expect(staging.dir.startsWith(join(fixture.home, 'recovery'))).toBe(true);
    const [entry] = staging.repositories;
    expect(entry?.sourceHead).toBe(sourceHead);
    expect(entry?.currentHead).toBe(headBefore);
    expect(entry?.postMigration).toHaveLength(1);
    expect(entry?.clone).not.toBe(null);
    // The staged history is a repository an operator can read, and it holds
    // the *source* state: format 2, with the legacy claim still in it.
    const staged = await git(entry?.clone as string, 'show', `${fixture.branch}:manifest.json`);
    expect(JSON.parse(staged).format).toBe(2);
    const stagedNode = await git(
      entry?.clone as string,
      'show',
      `${fixture.branch}:nodes/${fixture.claimed}-a-ticket.md`,
    );
    expect(stagedNode).toContain('claimed: an-old-worker');

    // And nothing live moved: not the branch, not the fence, not the backups.
    expect(await git(fixture.dataDir, 'rev-parse', fixture.branch)).toBe(headBefore);
    expect(readFence(fixture.commonDir).kind).toBe('fence');
    expect(
      existsSync(join(repositoryBackupDir(migration.dir, fixture.registration), INVENTORY_FILE)),
    ).toBe(true);
    expect(staging.notes.join(' ')).toMatch(/recovery never removes one/);
  });
});

// ── restoring over live data ────────────────────────────────────────────

describe('restoring over live data is separately explicit and captures first', () => {
  it('captures the current branch before it puts the backup back, and leaves the fence', async () => {
    const fixture = await legacyRepository();
    const { id, sourceHead } = await migrationStoppedAt(fixture, 'published');
    const converted = await git(fixture.dataDir, 'rev-parse', fixture.branch);
    expect(converted).not.toBe(sourceHead);
    expect(JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8')).format).toBe(3);

    const migration = findMigration(fixture.home, id);
    const assessment = await assessMigration({ home: fixture.home, migration });
    const staging = await stageRecovery({ home: fixture.home, migration, assessment });
    const report = await restoreRepository({
      home: fixture.home,
      staging,
      repository: staging.repositories[0]!,
    });

    // The capture happened, and it holds what was live a moment ago.
    expect(report.previousHead).toBe(converted);
    expect(existsSync(join(report.captured, 'data-branch.bundle'))).toBe(true);
    const capturedHeads = await git(fixture.dataDir, 'bundle', 'list-heads', join(report.captured, 'data-branch.bundle'));
    expect(capturedHeads).toContain(converted);

    // The branch is back at the source head, and the branch is format 2 again
    // — a restore never leaves a format-3 tree under an older stamp.
    expect(report.head).toBe(sourceHead);
    expect(await git(fixture.dataDir, 'rev-parse', fixture.branch)).toBe(sourceHead);
    expect(JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8')).format).toBe(2);
    const node = await readFile(join(fixture.dataDir, 'nodes', `${fixture.claimed}-a-ticket.md`), 'utf8');
    expect(node).toContain('claimed: an-old-worker');

    // And the fence is still there: a restored repository is not an admitted one.
    expect(readFence(fixture.commonDir).kind).toBe('fence');
    expect(report.notes.join(' ')).toMatch(/still in place/);
  });

  it('refuses a dirty data worktree rather than resetting away what the capture does not hold', async () => {
    // The capture is of the branch. An uncommitted node body is not in it,
    // and the reset that follows would discard it while the report said the
    // previous state was captured. Refuse, and say what to do.
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'published');
    const converted = await git(fixture.dataDir, 'rev-parse', fixture.branch);
    const dirtyNode = join(fixture.dataDir, 'nodes', `${fixture.claimed}-a-ticket.md`);
    await writeFile(dirtyNode, (await readFile(dirtyNode, 'utf8')) + '\nUncommitted irreplaceable body\n');

    const migration = findMigration(fixture.home, id);
    const assessment = await assessMigration({ home: fixture.home, migration });
    const staging = await stageRecovery({ home: fixture.home, migration, assessment });
    await expect(
      restoreRepository({ home: fixture.home, staging, repository: staging.repositories[0]! }),
    ).rejects.toMatchObject({ code: ORK_RECOVERY_REFUSED, message: expect.stringMatching(/uncommitted changes/) });

    // Nothing moved, and the uncommitted text is where the operator left it.
    expect(await git(fixture.dataDir, 'rev-parse', fixture.branch)).toBe(converted);
    expect(await readFile(dirtyNode, 'utf8')).toContain('Uncommitted irreplaceable body');
    expect(existsSync(join(staging.dir, 'captured', fixture.registration, 'data-branch.bundle'))).toBe(false);
  });

  it('captures the live database and its sidecars before restoring one over it', async () => {
    const fixture = await legacyRepository();
    const { id, dir } = await migrationStoppedAt(fixture, 'backed-up');
    // A schema upgrade's record: the one kind of migration that backs up a
    // database, because it is the only one that finds a database there.
    await writeFile(join(dir, 'backup.sqlite3'), 'THE BACKED-UP DATABASE');
    await writeFile(
      join(dir, 'local-state.json'),
      JSON.stringify({
        ork: 'local-state',
        version: 1,
        kind: 'upgrade',
        migration: id,
        source: ['0001_repository_registrations'],
        target: ['0001_repository_registrations', '0002_x'],
        phase: 'applying',
        error: null,
        temp: null,
        completedAt: null,
        backup: { file: 'backup.sqlite3', hash: '' },
      }) + '\n',
    );
    await writeFile(join(fixture.home, 'state.sqlite3'), 'THE LIVE DATABASE');
    await writeFile(join(fixture.home, 'state.sqlite3-wal'), 'THE LIVE WAL');

    const migration = findMigration(fixture.home, id);
    const assessment = await assessMigration({ home: fixture.home, migration });
    const staging = await stageRecovery({ home: fixture.home, migration, assessment });
    expect(staging.localState).not.toBe(null);
    const report = await restoreLocalState({ home: fixture.home, staging });

    expect(await readFile(join(report.captured, 'state.sqlite3'), 'utf8')).toBe('THE LIVE DATABASE');
    expect(await readFile(join(report.captured, 'state.sqlite3-wal'), 'utf8')).toBe('THE LIVE WAL');
    expect(await readFile(join(fixture.home, 'state.sqlite3'), 'utf8')).toBe('THE BACKED-UP DATABASE');
    // The replaced database's write-ahead log does not survive beside the one
    // that replaced it: a database read with another database's WAL in front
    // of it is a database made of two.
    expect(existsSync(join(fixture.home, 'state.sqlite3-wal'))).toBe(false);
  });
});

// ── prune ───────────────────────────────────────────────────────────────

describe('prune is explicit, and never takes the last recovery set', () => {
  it('keeps the last one even when it is the one named', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'complete');
    const report = await pruneRecoverySets({ home: fixture.home, ids: [id] });
    expect(report.removed).toEqual([]);
    expect(report.kept[0]?.why).toMatch(/last recovery set/);
    expect(existsSync(migrationDirPath(fixture.home, id))).toBe(true);
  });

  it('prunes an older finished set and keeps the newest', async () => {
    const fixture = await legacyRepository();
    const older = await migrationStoppedAt(fixture, 'complete', { id: '20260101T000000-aaaaaaaa' });
    const newer = await migrationStoppedAt(fixture, 'complete', { id: '20260202T000000-bbbbbbbb' });
    const report = await pruneRecoverySets({ home: fixture.home });
    expect(report.removed.map((entry) => entry.id)).toEqual([older.id]);
    expect(report.removed[0]?.bytes).toBeGreaterThan(0);
    expect(existsSync(older.dir)).toBe(false);
    expect(existsSync(newer.dir)).toBe(true);
  });

  it('will not prune an unfinished migration or one a live fence still names', async () => {
    const fixture = await legacyRepository();
    const finished = await migrationStoppedAt(fixture, 'complete', { id: '20260101T000000-cccccccc' });
    const stopped = await migrationStoppedAt(fixture, 'backed-up', { id: '20260303T000000-dddddddd' });
    const report = await pruneRecoverySets({ home: fixture.home, keep: 0 });

    expect(report.removed).toEqual([]);
    const why = Object.fromEntries(report.kept.map((entry) => [entry.id, entry.why]));
    expect(why[stopped.id]).toMatch(/unfinished/);
    // The finished one is kept because it is the last set standing once the
    // unfinished one is refused — `--keep 0` is clamped to one, always.
    expect(existsSync(finished.dir)).toBe(true);
    expect(existsSync(stopped.dir)).toBe(true);
  });

  it('keeps a finished set whose repository still carries its fence', async () => {
    const fixture = await legacyRepository();
    await migrationStoppedAt(fixture, 'complete', { id: '20260101T000000-eeeeeeee' });
    const fenced = await migrationStoppedAt(fixture, 'published', { id: '20260404T000000-ffffffff' });
    // Its journal says complete while its fence is still there: the crash
    // boundary between removing the fence and recording that it was removed.
    const summary: MigrationSummary = findMigration(fixture.home, fenced.id);
    const journal = summary.journal as MigrationJournal;
    journal.repositories[0]!.phase = 'complete';
    journal.repositories[0]!.fenceRemovedAt = new Date().toISOString();
    writeJournal(fenced.dir, journal);

    const report = await pruneRecoverySets({ home: fixture.home, keep: 0 });
    expect(report.removed).toEqual([]);
    expect(report.kept.find((entry) => entry.id === fenced.id)?.why).toMatch(/maintenance fence/);
  });
});

// ── diagnostics with no Git to run ──────────────────────────────────────

/**
 * A seam standing in for a machine with no Git on PATH: every invocation fails
 * the way `spawn` fails when the executable is not there.
 *
 * The point of driving it through the seam rather than emptying PATH in a
 * child is that this is the *classification* under test, not the spawn. What
 * broke was that every Git question here is wrapped in a catch, so a failure
 * to run and an answer of "no" arrived as the same value.
 */
function noGitSeam(): GitSeam {
  const enoent = (): never => {
    const error = new Error('spawn git ENOENT') as Error & { code: string };
    error.code = 'ENOENT';
    throw error;
  };
  return {
    git: async () => enoent(),
    gitOk: async () => false,
    lastActivityByNode: async () => enoent(),
  };
}

describe('diagnostics answer with Git absent, and never mistake that for damage', () => {
  it('reports a finished migration as complete, with the git-derived facts unknown', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'complete');
    const migration = findMigration(fixture.home, id);

    // With Git, this is the baseline: complete, and every fact established.
    const withGit = await assessMigration({ home: fixture.home, migration });
    expect(withGit.git).toBe('present');
    expect(withGit.verdict).toBe('complete');
    expect(withGit.repositories[0]?.conversion).toBe('committed');
    expect(withGit.repositories[0]?.backup.bundleVerifies).toBe(true);
    expect(withGit.repositories[0]?.worktree).toBe('clean');

    // Without it, the same migration is still complete. Before this was
    // classified, the conversion commit read `missing` and the bundle read
    // "does not verify", and the operator was told a finished cutover was
    // unrecoverable — on a machine whose only fault was its PATH.
    const withoutGit = await assessMigration({
      home: fixture.home,
      migration,
      seam: noGitSeam(),
    });
    expect(withoutGit.git).toBe('absent');
    expect(withoutGit.verdict).toBe('complete');
    expect(withoutGit.reasons.join('\n')).toMatch(/git is not on this PATH/);

    const entry = withoutGit.repositories[0];
    expect(entry?.verdict).toBe('complete');
    expect(entry?.conversion).not.toBe('missing');
    expect(entry?.conversion).toBe('unknown');
    expect(entry?.currentHead).toBeNull();
    expect(entry?.backup.bundleVerifies).toBeNull();
    expect(entry?.worktree).toBe('unknown');
    // The facts that need no Git are still answered: the retained manifest,
    // the fence, the inventory hash and the identity fingerprint.
    expect(entry?.backup.hashMatches).toBe(true);
    expect(entry?.backup.items).toBeGreaterThan(0);
    expect(entry?.fence.present).toBe(false);
  });

  it('still answers for a stopped migration, and rests no verdict on a branch it cannot read', async () => {
    const fixture = await legacyRepository();
    const { id } = await migrationStoppedAt(fixture, 'backed-up');
    const migration = findMigration(fixture.home, id);

    const withoutGit = await assessMigration({
      home: fixture.home,
      migration,
      seam: noGitSeam(),
    });
    expect(withoutGit.git).toBe('absent');
    expect(withoutGit.verdict).toBe('resumable');
    expect(withoutGit.repositories[0]?.reasons.join('\n')).toMatch(/cannot be read without git/);
    // And nothing was written while it looked: diagnostics read, only.
    expect(existsSync(join(fixture.home, 'state.sqlite3'))).toBe(false);
  });
});
