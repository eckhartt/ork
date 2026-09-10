import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, type BigIntStats } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  fenceRefusal,
  readFence,
  repoFencePath,
  type MaintenanceFence,
  type MigrationPhase,
  type MigrationScope,
} from './fence.js';
import { findCompletedConversion, type Format3Plan } from './format3.js';
import { directGit, type GitSeam } from './git.js';
import {
  INVENTORY_FILE,
  readInventory,
  repositoryBackupDir,
  type BackupInventory,
} from './migrationBackup.js';
import { readJournal, type MigrationJournal, type RepositoryCheckpoint } from './migrationJournal.js';
import { readCutoverRecord, type CutoverRecord } from './cutoverRecord.js';
import { ORK_MIGRATION_INCOMPLETE, type RepoIncarnation } from './protocol.js';
import {
  LOCAL_STATE_FILE,
  fsyncDirectory,
  fsyncFile,
  localStatePath,
  migrationDirPath,
  migrationsRoot,
  readServiceDiagnostics,
  writeDurableDocument,
} from './service.js';
import { OrkError } from './types.js';

/**
 * The operator's view of a migration, computed from files and nothing else.
 *
 * Decision 9 ends on a sentence this module exists to satisfy: "Expose
 * migration status, resume, and recovery inspection **without normal graph
 * admission**." Two constraints follow from it, and they are why none of this
 * lives in the daemon:
 *
 * - **It must answer while the home is in maintenance.** A cutover that
 *   stopped between checkpoints keeps the home there across restarts, and the
 *   operator asking what happened is refused every ordinary request by
 *   definition.
 * - **It must answer while `state.sqlite3` cannot open.** A local-state
 *   database that is corrupt makes the daemon record a startup-failure marker
 *   and exit (decision 6), so there is no service to ask at all — and the
 *   migration journal is "a separate retained manifest [that] permits recovery
 *   when the database cannot open" precisely for this case.
 *
 * So every reader here is a file read: the cutover record, the checkpoint
 * journal, the immutable inventories, the maintenance fences, and Git itself.
 * SQLite is never imported on this path and no daemon is ever started by it.
 *
 * What this module does **not** do is mutate a live repository under its own
 * authority. Resume runs inside the elected owner, which holds the home lock
 * and each repository lock; what is computed here is the comparison an
 * operator reads and the refusal that stops one. The one exception is
 * `restoreRepository`, which is a separately named explicit action that
 * captures the current state before it writes — and it refuses while any
 * service is alive at the home, so the owner is nobody.
 */

/** The refusal a recovery command answers with when it will not do the thing asked. */
export const ORK_RECOVERY_REFUSED = 'ORK_RECOVERY_REFUSED';

/** Where explicit recovery stages what it recovers: never beside live data. */
export const RECOVERY_DIR = 'recovery';

/** The report a staging run leaves behind, inside the staging directory. */
export const RECOVERY_REPORT_FILE = 'recovery.json';

export function recoveryRoot(home: string): string {
  return join(home, RECOVERY_DIR);
}

/**
 * One staging location, named for the migration it recovers and the moment it
 * was staged.
 *
 * Two stagings of the same migration are two directories on purpose: an
 * operator working a problem stages more than once, and a second run that
 * overwrote the first would destroy the evidence of what the repository looked
 * like an hour ago.
 */
export function recoveryDirPath(home: string, migration: string, stamp: string): string {
  return join(recoveryRoot(home), `${migration}-${stamp}`);
}

/** A timestamp that sorts, in the same shape a migration ID uses. */
export function recoveryStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[-:.]/g, '').slice(0, 15);
}

// ── what is on disk ─────────────────────────────────────────────────────

/** Which machine wrote this migration directory, and what it was doing. */
export type MigrationKind = 'cutover' | 'repository' | 'local-state';

/** One repository inside a migration, as the retained manifest records it. */
export interface MigrationRepositoryView {
  registration: string;
  commonDir: string;
  /**
   * The migration directory holding this repository's checkpoint journal and
   * its recovery set.
   *
   * Usually the migration's own directory — and, for the initial cutover,
   * usually not. A cutover converts each repository through the same
   * per-repository machine a later import uses, and that machine mints a
   * migration ID of its own for each one: the cutover's directory holds the
   * whole-home record, and every backup and journal lives in a directory
   * beside it. So the view carries where its evidence actually is.
   */
  dir: string;
  /** The checkout the conversion ran against, where the journal recorded one. */
  checkout: string | null;
  branch: string;
  /**
   * How far this repository got, or null where the migration recorded no
   * checkpoint for it at all.
   *
   * Null is a real state and not an absence of information: the initial
   * cutover declares its targets before it converts any of them, so a
   * repository can be *named* by a migration, be carrying that migration's
   * fence, and have no journal entry — which is precisely the "unrecognized
   * partial state" decision 9 stops on.
   */
  phase: RepositoryCheckpoint['phase'] | null;
  sourceHead: string;
  resultHead: string | null;
  inventoryHash: string | null;
  publishedAt: string | null;
  fenceRemovedAt: string | null;
  error: string | null;
}

/** A migration directory under `<home>/migrations/`, read whole. */
export interface MigrationSummary {
  id: string;
  dir: string;
  kind: MigrationKind;
  /** The home that owns it, where the documents name one. */
  home: string | null;
  scope: MigrationScope | null;
  /**
   * How far it got, in the vocabulary of whichever record it is: a cutover's
   * state, a repository conversion's least advanced checkpoint, or a
   * local-state record's phase.
   */
  state: string;
  /** True where nothing more is expected of it. */
  finished: boolean;
  /** Why it stopped, where it stopped. */
  error: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  repositories: MigrationRepositoryView[];
  /** The whole cutover record, for the initial batch. */
  cutover: CutoverRecord | null;
  /** The whole checkpoint journal, where one was written. */
  journal: MigrationJournal | null;
  /** A local-state migration's own record, read leniently for reporting. */
  localState: LocalStateNote | null;
}

/**
 * A local-state record as a *reporter* reads it.
 *
 * The daemon's own reader (`state/record.ts`) parses this document strictly
 * and refuses a shape it does not know, because it gates admission on it.
 * This one answers with what it can see and null for the rest: a status
 * command that died on a record it could not parse would be useless in exactly
 * the situation it exists for.
 */
export interface LocalStateNote {
  kind: string | null;
  phase: string | null;
  completedAt: string | null;
  error: string | null;
  backup: { file: string; hash: string } | null;
  source: string[] | null;
  target: string[] | null;
}

const LOCAL_STATE_RECORD_FILE = 'local-state.json';

function readLocalStateNote(dir: string): LocalStateNote | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(dir, LOCAL_STATE_RECORD_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  const backup = doc.backup;
  return {
    kind: typeof doc.kind === 'string' ? doc.kind : null,
    phase: typeof doc.phase === 'string' ? doc.phase : null,
    completedAt: typeof doc.completedAt === 'string' ? doc.completedAt : null,
    error: typeof doc.error === 'string' ? doc.error : null,
    backup:
      typeof backup === 'object' && backup !== null
        ? {
            file: String((backup as Record<string, unknown>).file ?? ''),
            hash: String((backup as Record<string, unknown>).hash ?? ''),
          }
        : null,
    source: Array.isArray(doc.source) ? (doc.source as string[]) : null,
    target: Array.isArray(doc.target) ? (doc.target as string[]) : null,
  };
}

/** The order the phases advance in, so "least advanced" has a meaning. */
const PHASE_ORDER: readonly RepositoryCheckpoint['phase'][] = [
  'prepared',
  'backed-up',
  'graph-converted',
  'published',
  'complete',
];

function leastAdvanced(entries: readonly RepositoryCheckpoint[]): string {
  let lowest = PHASE_ORDER.length - 1;
  for (const entry of entries) {
    const index = PHASE_ORDER.indexOf(entry.phase);
    if (index >= 0 && index < lowest) lowest = index;
  }
  return entries.length === 0 ? 'prepared' : (PHASE_ORDER[lowest] as string);
}

function viewOf(entry: RepositoryCheckpoint, dir: string): MigrationRepositoryView {
  return {
    registration: entry.registration,
    commonDir: entry.commonDir,
    dir,
    checkout: entry.checkout ?? null,
    branch: entry.branch,
    phase: entry.phase,
    sourceHead: entry.sourceHead,
    resultHead: entry.resultHead,
    inventoryHash: entry.inventoryHash,
    publishedAt: entry.publishedAt,
    fenceRemovedAt: entry.fenceRemovedAt,
    error: entry.error,
  };
}

/** Read one migration directory, whatever kind of migration it holds. */
export function readMigrationDir(dir: string, id: string): MigrationSummary | null {
  const cutover = readCutoverRecord(dir);
  const journal = readJournal(dir);
  const localState = readLocalStateNote(dir);
  if (cutover === null && journal === null && localState === null) return null;
  const repositories = (journal?.repositories ?? []).map((entry) => viewOf(entry, dir));
  if (cutover !== null) {
    // A cutover's targets are its declared repositories, and its journal only
    // holds the ones a conversion has already begun. Both belong in the view:
    // a declared repository with no checkpoint and a fence of this migration's
    // on it is a state a resume has to answer for.
    const known = new Set(repositories.map((view) => view.commonDir));
    for (const declared of cutover.repositories) {
      if (!declared.available || declared.commonDir === null) continue;
      if (known.has(declared.commonDir)) continue;
      repositories.push({
        registration: '',
        commonDir: declared.commonDir,
        dir,
        checkout: declared.checkout,
        branch: '',
        phase: null,
        sourceHead: '',
        resultHead: null,
        inventoryHash: null,
        publishedAt: null,
        fenceRemovedAt: null,
        error: null,
      });
    }
    return {
      id,
      dir,
      kind: 'cutover',
      home: cutover.home,
      scope: 'initial',
      state: cutover.state,
      // "`ready` is the only finished state": a cutover that stopped for
      // explicit recovery is *unfinished*, because decision 2's table says a
      // maintenance that fails stays in maintenance until an operator says
      // otherwise. That is what makes it something a command can still act on.
      finished: cutover.state === 'ready',
      error: cutover.error,
      startedAt: cutover.startedAt,
      updatedAt: cutover.updatedAt,
      repositories,
      cutover,
      journal,
      localState,
    };
  }
  if (journal !== null) {
    const state = leastAdvanced(journal.repositories);
    return {
      id,
      dir,
      kind: 'repository',
      home: journal.home,
      scope: journal.scope,
      state,
      finished: journal.repositories.length > 0 && state === 'complete',
      error: journal.repositories.map((entry) => entry.error).find((value) => value !== null) ?? null,
      startedAt: journal.startedAt,
      updatedAt: journal.updatedAt,
      repositories,
      cutover: null,
      journal,
      localState,
    };
  }
  const note = localState as LocalStateNote;
  return {
    id,
    dir,
    kind: 'local-state',
    home: null,
    scope: null,
    state: note.phase ?? 'unknown',
    // The phase alone cannot say finished — `complete` is written durably
    // before the complete phase's work — so the terminal marker is the one
    // the daemon's own resume uses (decision 6).
    finished: note.completedAt !== null,
    error: note.error,
    startedAt: null,
    updatedAt: null,
    repositories: [],
    cutover: null,
    journal: null,
    localState: note,
  };
}

/** Every migration this home has recorded, newest first. */
export function listMigrations(home: string): MigrationSummary[] {
  const root = migrationsRoot(home);
  let names: string[] = [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const found: MigrationSummary[] = [];
  for (const name of names.sort().reverse()) {
    const summary = readMigrationDir(join(root, name), name);
    if (summary !== null) found.push(summary);
  }
  return linkCutoverConversions(found);
}

/**
 * Point each of a cutover's declared repositories at the conversion that ran
 * for it.
 *
 * The initial cutover converts every declared repository through the same
 * per-repository machine a later import uses, and that machine mints its own
 * migration ID for each one. So the whole-home record and the per-repository
 * evidence are in different directories, and a reader that looked only inside
 * the cutover's own would report a cutover whose repositories had never been
 * touched — which is a resume it would recommend running over a conversion
 * that already happened.
 *
 * `found` is newest first, so the first entry for a common directory is the
 * most recent conversion of it. Only conversions of the initial batch are
 * adopted: a *later* import of the same repository, run long after the cutover
 * finished, is a different migration and says nothing about this one.
 */
function linkCutoverConversions(found: MigrationSummary[]): MigrationSummary[] {
  const initial = new Map<string, MigrationRepositoryView>();
  for (const summary of found) {
    if (summary.kind !== 'repository' || summary.scope !== 'initial') continue;
    for (const view of summary.repositories) {
      if (!initial.has(view.commonDir)) initial.set(view.commonDir, view);
    }
  }
  if (initial.size === 0) return found;
  for (const summary of found) {
    if (summary.kind !== 'cutover') continue;
    summary.repositories = summary.repositories.map((view) =>
      view.phase === null ? (initial.get(view.commonDir) ?? view) : view,
    );
  }
  return found;
}

/**
 * One migration by ID, or by an unambiguous prefix of one.
 *
 * A migration ID is a timestamp and eight hex characters, which is not
 * something an operator retypes accurately from a terminal. A prefix that
 * names exactly one is that one; a prefix that names several is a refusal
 * listing them, never a guess.
 */
export function findMigration(home: string, id: string): MigrationSummary {
  const all = listMigrations(home);
  const exact = all.find((summary) => summary.id === id);
  if (exact !== undefined) return exact;
  const matches = all.filter((summary) => summary.id.startsWith(id));
  if (matches.length === 1) return matches[0] as MigrationSummary;
  if (matches.length > 1) {
    throw new OrkError(
      `'${id}' names ${matches.length} migrations under ${home}: ` +
        `${matches.map((summary) => summary.id).join(', ')}. name one of them whole`,
      ORK_RECOVERY_REFUSED,
    );
  }
  throw new OrkError(
    `no migration '${id}' is recorded under ${home}. ` +
      (all.length === 0
        ? 'this home has no migration directories at all'
        : `this home records ${all.map((summary) => summary.id).join(', ')}`),
    ORK_RECOVERY_REFUSED,
  );
}

// ── the comparison a resume is entitled to make ─────────────────────────

/** What the fence at a repository says, and whether this home may act on it. */
export interface FenceView {
  path: string;
  present: boolean;
  unreadable: string | null;
  owner: string | null;
  ownedHere: boolean;
  phase: MigrationPhase | null;
  migration: string | null;
  fence: MaintenanceFence | null;
}

/**
 * The owning home of a fence, and whether it is available to recover through.
 *
 * "An unavailable owning home requires explicit recovery inspection, not fence
 * deletion or fresh registration." Answering *whether* it is available is the
 * first half of that sentence; the refusals below are the second.
 */
export interface OwningHomeView {
  home: string;
  /** The directory is there and holds something that looks like an Ork home. */
  present: boolean;
  /** Its service diagnostics, where they can be read without SQLite. */
  service: { state: string; pid: number | null; alive: boolean } | null;
  available: boolean;
  why: string;
}

export function inspectOwningHome(home: string): OwningHomeView {
  const present = existsSync(home);
  if (!present) {
    return {
      home,
      present: false,
      service: null,
      available: false,
      why: `nothing is at ${home}: the ork home that owns this fence is not on this machine any more`,
    };
  }
  const diagnostics = readServiceDiagnostics(home);
  const pid = diagnostics?.pid ?? null;
  const alive = pid === null ? false : processAlive(pid);
  const service =
    diagnostics === null ? null : { state: String(diagnostics.state), pid, alive };
  return {
    home,
    present: true,
    service,
    available: true,
    why:
      service === null
        ? `${home} is there and no service of it is recorded: recover through that home`
        : `${home} is there and its service last recorded '${service.state}'` +
          `${service.alive ? ' and is running' : ''}: recover through that home`,
  };
}

/** A signal of zero: is this PID a live process? Never sends anything. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readFenceView(commonDir: string, home: string): FenceView {
  const path = repoFencePath(commonDir);
  const reading = readFence(commonDir);
  if (reading.kind === 'none') {
    return {
      path,
      present: false,
      unreadable: null,
      owner: null,
      ownedHere: false,
      phase: null,
      migration: null,
      fence: null,
    };
  }
  if (reading.kind === 'unreadable') {
    return {
      path,
      present: true,
      unreadable: reading.reason,
      owner: null,
      ownedHere: false,
      phase: null,
      migration: null,
      fence: null,
    };
  }
  const fence = reading.fence;
  return {
    path,
    present: true,
    unreadable: null,
    owner: fence.home,
    ownedHere: fence.home === home,
    phase: fence.phase,
    migration: fence.migration,
    fence,
  };
}

/** A commit above the migration, as the report names it. */
export interface PostMigrationCommit {
  sha: string;
  subject: string;
}

/** What a resume of one repository would find, and whether it may proceed. */
export interface RepositoryAssessment {
  registration: string;
  commonDir: string;
  branch: string;
  /** Where Git was asked: the data worktree if it is there, else the repository. */
  gitDir: string;
  fence: FenceView;
  /** The head the conversion was planned against. */
  recordedHead: string | null;
  /** What the branch is at now. */
  currentHead: string | null;
  /** The migration commit, as the journal recorded it. */
  recordedResultHead: string | null;
  /** The migration commit, as it is actually found in the branch's history. */
  foundCommit: string | null;
  conversion: 'not-started' | 'committed' | 'missing' | 'unknown';
  postMigration: PostMigrationCommit[];
  worktree: 'clean' | 'dirty' | 'absent' | 'unknown';
  identity: { recorded: RepoIncarnation | null; actual: RepoIncarnation | null; matches: boolean | null };
  backup: {
    dir: string;
    inventory: boolean;
    /** The inventory hashes to what the fence or the journal recorded. */
    hashMatches: boolean | null;
    items: number;
    bundle: string | null;
    bundleVerifies: boolean | null;
  };
  published: boolean;
  phase: RepositoryCheckpoint['phase'] | null;
  verdict: 'resumable' | 'complete' | 'stop';
  reasons: string[];
}

/** The whole assessment: what the manifest says, and what the world says. */
export interface MigrationAssessment {
  migration: MigrationSummary;
  home: string;
  ownedHere: boolean;
  /** This home's service, read from diagnostics without SQLite or Git. */
  service: { state: string; pid: number | null; alive: boolean; stopReason: string | null } | null;
  /** Whether `state.sqlite3` is there at all. Never opened here. */
  localStateFile: 'present' | 'absent';
  /**
   * Whether Git could be run at all, probed once per assessment.
   *
   * "Diagnostics remain available without importing SQLite or opening Git"
   * (specification `01M21RJYQP`, decision 2) — and *available* has to mean
   * more than "returns something". Every Git question this assessment asks is
   * wrapped in a catch, so on a machine with no Git on PATH each one answered
   * with its failure value: the conversion commit read as *missing*, the
   * bundle read as *not verifying*, and a finished migration reported
   * `verdict stop` — telling an operator whose PATH is broken that their
   * conversion is unrecoverable. Absent Git is an absence of evidence, so it
   * is recorded here and every Git-derived field reads `null`/`unknown`
   * instead of `false`.
   */
  git: 'present' | 'absent';
  repositories: RepositoryAssessment[];
  verdict: 'resumable' | 'complete' | 'stop' | 'owned-elsewhere';
  reasons: string[];
}

function incarnationOf(dir: string): RepoIncarnation | null {
  let stats: BigIntStats;
  try {
    stats = statSync(dir, { bigint: true });
  } catch {
    return null;
  }
  const birth = stats.birthtimeNs;
  if (birth === undefined || birth <= 0n) return null;
  return { device: String(stats.dev), inode: String(stats.ino), birth: String(birth) };
}

function sameIncarnation(a: RepoIncarnation, b: RepoIncarnation): boolean {
  return a.device === b.device && a.inode === b.inode && a.birth === b.birth;
}

/** The plan a resume verifies against, rebuilt from the immutable inventory. */
function planFromInventory(dataDir: string, branch: string, inventory: BackupInventory): Format3Plan {
  const record = inventory.conversion;
  return {
    dataDir,
    branch,
    format: record.format,
    head: record.sourceHead,
    nodes: record.nodes,
    retainedUnmigrated: record.retainedUnmigrated,
    // Names, never contents. Nothing on this path writes a node file, and a
    // reconstructed content is exactly the thing a resume must not have.
    writes: record.writes.map((file) => ({ file, content: '' })),
    removals: [...record.removals],
    expectedTree: record.expectedTree,
    marker: record.marker,
    noop: false,
  };
}

/** Where to run Git for this repository: the data worktree, else the repository. */
function gitDirFor(commonDir: string, inventory: BackupInventory | null): string {
  const dataDir = inventory?.repository.dataDir ?? join(commonDir, 'ork', 'worktree');
  return existsSync(dataDir) ? dataDir : commonDir;
}

/**
 * Compare what the manifest recorded with what is actually there.
 *
 * "Interrupted migration resumes under exclusive ownership by comparing actual
 * heads, backup hashes, source fingerprints, and journal checkpoints ... Any
 * unexpected head, dirty worktree, changed identity, or unrecognized partial
 * state stops for explicit recovery."
 *
 * This is that comparison, and it is deliberately only the comparison: it
 * takes no lock, opens no store and writes nothing, so it can be run against a
 * home in maintenance, a database that will not open, or a repository another
 * home has fenced. The *authority* for a resume is the same comparison made
 * again inside the elected owner, under the locks; what a stop here buys is
 * that the operator never launches one that was going to refuse.
 */
export async function assessMigration(input: {
  home: string;
  migration: MigrationSummary;
  seam?: GitSeam;
}): Promise<MigrationAssessment> {
  const seam = input.seam ?? directGit;
  const { home, migration } = input;
  const ownedHere = migration.home === null || migration.home === home;
  const diagnostics = readServiceDiagnostics(home);
  const pid = diagnostics?.pid ?? null;
  const service =
    diagnostics === null
      ? null
      : {
          state: String(diagnostics.state),
          pid,
          alive: pid === null ? false : processAlive(pid),
          stopReason: diagnostics.stop?.reason ?? null,
        };

  // One probe, before any repository question is asked. `git --version` needs
  // no repository and touches nothing; what it separates is "Git said no" from
  // "Git never ran", which every catch below would otherwise conflate.
  const git = (await seam.gitOk(home, '--version')) ? 'present' : 'absent';

  const repositories: RepositoryAssessment[] = [];
  for (const view of migration.repositories) {
    repositories.push(await assessRepository({ home, migration, view, seam, git }));
  }

  const reasons: string[] = [];
  let verdict: MigrationAssessment['verdict'];
  if (!ownedHere) {
    verdict = 'owned-elsewhere';
    reasons.push(
      `migration ${migration.id} is owned by the ork home ${migration.home}, not by ${home}. ` +
        'only the owning home may resume it',
    );
  } else if (repositories.some((entry) => entry.verdict === 'stop')) {
    verdict = 'stop';
    for (const entry of repositories) {
      if (entry.verdict === 'stop') reasons.push(...entry.reasons.map((why) => `${entry.commonDir}: ${why}`));
    }
  } else if (migration.finished && repositories.every((entry) => entry.verdict === 'complete')) {
    verdict = 'complete';
    reasons.push(`migration ${migration.id} is ${migration.state} and every repository is admitted`);
  } else {
    verdict = 'resumable';
    if (migration.error !== null) {
      reasons.push(`it stopped with: ${migration.error}`);
    }
    for (const entry of repositories) {
      if (entry.verdict === 'resumable') reasons.push(...entry.reasons.map((why) => `${entry.commonDir}: ${why}`));
    }
  }

  return {
    migration,
    home,
    ownedHere,
    service,
    localStateFile: existsSync(localStatePath(home)) ? 'present' : 'absent',
    git,
    repositories,
    verdict,
    reasons: git === 'present'
      ? reasons
      : [
          ...reasons,
          'git is not on this PATH: the heads, the conversion commits, the bundles and the ' +
            'worktrees below are unknown rather than absent, and no verdict here rests on them',
        ],
  };
}

async function assessRepository(input: {
  home: string;
  migration: MigrationSummary;
  view: MigrationRepositoryView;
  seam: GitSeam;
  /** Whether Git can be run at all; see `MigrationAssessment.git`. */
  git: 'present' | 'absent';
}): Promise<RepositoryAssessment> {
  const { home, migration, view, seam } = input;
  const hasGit = input.git === 'present';
  const commonDir = view.commonDir;
  const fence = readFenceView(commonDir, home);
  const backupDir = repositoryBackupDir(view.dir, view.registration);
  const inventory = await readInventory(backupDir).catch(() => null);
  const gitDir = gitDirFor(commonDir, inventory);
  const reasons: string[] = [];

  // The branch and the head this repository is measured against. The journal
  // is the first source and the fence is the second: a repository the cutover
  // declared but never checkpointed has no journal entry, and everything known
  // about it is in the fence its conversion left behind.
  const branch = view.branch !== '' ? view.branch : (fence.fence?.branch ?? '');
  const recordedHead = view.sourceHead !== '' ? view.sourceHead : (fence.fence?.head ?? null);
  const gone = !existsSync(commonDir);
  const currentHead =
    gone || branch === '' || !hasGit
      ? null
      : await seam.git(gitDir, 'rev-parse', branch).catch(() => null);

  // The recovery set, and whether it is still the one that was recorded.
  const bundle = inventory?.items.find((item) => item.kind === 'bundle')?.stored ?? null;
  const inventoryText = await readFile(join(backupDir, INVENTORY_FILE), 'utf8').catch(() => null);
  const expectedHash = fence.fence?.inventory?.hash ?? view.inventoryHash;
  const hashMatches =
    inventoryText === null || expectedHash === null || expectedHash === ''
      ? null
      : createHash('sha256').update(inventoryText, 'utf8').digest('hex') === expectedHash;
  // `null` where Git could not run: a bundle nothing verified is not a bundle
  // that failed to verify, and rendering it as failure is how an absent Git
  // used to read as a corrupt recovery set.
  const bundleVerifies =
    bundle === null || !existsSync(bundle) || gone || !hasGit
      ? null
      : await seam.gitOk(gitDir, 'bundle', 'verify', bundle);

  // The identity: the fingerprint the fence froze against the one the
  // directory carries now. A replaced common directory is a changed identity
  // and never something to convert around.
  const recordedIdentity = fence.fence?.fingerprint ?? null;
  const actualIdentity = gone ? null : incarnationOf(commonDir);
  const identityMatches =
    recordedIdentity === null || actualIdentity === null
      ? null
      : sameIncarnation(recordedIdentity, actualIdentity);

  // The worktree, where there is one. "A dirty worktree stops for explicit
  // recovery": the lock excludes another ork, not the operator's own editor.
  let worktree: RepositoryAssessment['worktree'] = 'unknown';
  const dataDir = inventory?.repository.dataDir ?? join(commonDir, 'ork', 'worktree');
  if (!existsSync(dataDir)) worktree = 'absent';
  else if (hasGit) {
    const status = await seam.git(dataDir, 'status', '--porcelain').catch(() => null);
    worktree = status === null ? 'unknown' : status.trim() === '' ? 'clean' : 'dirty';
  }

  // Did this exact conversion already commit? The marker and the recorded
  // diff answer it, and answering it is what keeps a resume from clearing
  // claims a second time over work created since.
  let conversion: RepositoryAssessment['conversion'] = 'unknown';
  let foundCommit: string | null = null;
  if (inventory !== null && !gone && hasGit) {
    const completed = await findCompletedConversion(planFromInventory(dataDir, branch, inventory), {
      seam,
    }).catch(() => null);
    if (completed !== null) {
      conversion = 'committed';
      foundCommit = completed.commit;
    } else if (view.resultHead !== null) {
      conversion = 'missing';
    } else {
      conversion = 'not-started';
    }
  }

  // The work that happened above the migration commit. Reported, never
  // touched: "explicit recovery ... reports source and current heads plus any
  // post-migration work".
  const postMigration: PostMigrationCommit[] = [];
  const above = foundCommit ?? view.resultHead;
  if (hasGit && above !== null && currentHead !== null && above !== currentHead) {
    const log = await seam
      .git(gitDir, 'log', '--format=%H%x1f%s', `${above}..${currentHead}`)
      .catch(() => '');
    for (const line of log.split('\n')) {
      if (line === '') continue;
      const [sha, subject] = line.split('\x1f');
      postMigration.push({ sha: sha as string, subject: subject ?? '' });
    }
  }

  // ── the verdict ──────────────────────────────────────────────────────
  let verdict: RepositoryAssessment['verdict'] = 'resumable';
  const stop = (why: string): void => {
    verdict = 'stop';
    reasons.push(why);
  };

  if (gone) {
    stop(`${commonDir} is not there any more: the repository this conversion fenced is gone`);
  } else if (fence.unreadable !== null) {
    stop(`its maintenance fence cannot be read (${fence.unreadable}) and an unreadable fence is not an absent one`);
  } else if (fence.present && !fence.ownedHere) {
    stop(`its maintenance fence is owned by ${fence.owner}, and only that home may resume it`);
  } else if (identityMatches === false) {
    stop('the common directory has been replaced since this conversion was fenced: its incarnation fingerprint no longer matches');
  } else if (hashMatches === false) {
    stop(`the recovery set at ${backupDir} no longer hashes to what the fence records`);
  } else if (conversion === 'missing') {
    stop(
      `the journal records the migration commit ${view.resultHead} and it is not in the branch's ` +
        'history: a conversion that recorded a commit it does not have is not one a resume may make again',
    );
  } else if (view.phase === 'complete' && !fence.present) {
    verdict = 'complete';
    reasons.push('its fence is gone and its journal says complete: this repository is admitted');
  } else if (conversion === 'committed') {
    reasons.push(
      `the migration commit ${foundCommit?.slice(0, 9)} is already in the branch and will be ` +
        'recognized rather than made again' +
        (postMigration.length === 0
          ? ''
          : `; ${postMigration.length} commit${postMigration.length === 1 ? '' : 's'} of work ` +
            'happened above it and stay untouched'),
    );
  } else if (currentHead !== null && recordedHead !== null && currentHead !== recordedHead) {
    stop(
      `the data branch moved while it was fenced at '${fence.phase ?? view.phase ?? 'prepared'}': ` +
        `the manifest records ${recordedHead} and the branch is at ${currentHead}`,
    );
  } else if (worktree === 'dirty') {
    stop('its data worktree has uncommitted changes: the conversion will not commit work it did not plan');
  } else if (view.phase === null && !fence.present) {
    reasons.push('this migration declared it and no conversion of it has begun');
  } else if (!hasGit) {
    reasons.push(
      `it stopped at '${view.phase ?? fence.phase ?? 'prepared'}'; where its branch stands now ` +
        'cannot be read without git',
    );
  } else {
    reasons.push(
      `it stopped at '${view.phase ?? fence.phase ?? 'prepared'}' and the branch is where the manifest left it`,
    );
  }

  return {
    registration: view.registration,
    commonDir,
    branch,
    gitDir,
    fence,
    recordedHead,
    currentHead,
    recordedResultHead: view.resultHead,
    foundCommit,
    conversion,
    postMigration,
    worktree,
    identity: { recorded: recordedIdentity, actual: actualIdentity, matches: identityMatches },
    backup: {
      dir: backupDir,
      inventory: inventory !== null,
      hashMatches,
      items: inventory?.items.length ?? 0,
      bundle,
      bundleVerifies,
    },
    published: view.publishedAt !== null,
    phase: view.phase,
    verdict,
    reasons,
  };
}

// ── explicit recovery: staging, and changing nothing live ───────────────

/** One repository staged out of its retained backups. */
export interface StagedRepositoryRecovery {
  registration: string;
  commonDir: string;
  branch: string;
  /** Where the recovered history is: a bare clone of the retained bundle. */
  clone: string | null;
  /** Byte copies of everything else the inventory saved. */
  files: string[];
  sourceHead: string | null;
  currentHead: string | null;
  resultHead: string | null;
  postMigration: PostMigrationCommit[];
  /** The fence, as it stands. Recovery never removes one. */
  fence: FenceView;
  notes: string[];
}

export interface RecoveryStaging {
  ork: 'recovery';
  version: 1;
  migration: string;
  home: string;
  stagedAt: string;
  /** The migration directory the retained backups were read from. */
  from: string;
  /** Where everything was staged. Never inside a live repository or home file. */
  dir: string;
  repositories: StagedRepositoryRecovery[];
  /** A retained local-state backup, copied out where the record names one. */
  localState: { source: string; stored: string; hash: string | null } | null;
  notes: string[];
}

/**
 * Stage this migration's retained backups into a recovery location, and report
 * what the world looks like beside them.
 *
 * "Explicit recovery stages retained backups into a separate recovery location
 * and reports the source and current heads plus any post-migration work,
 * changing nothing live."
 *
 * Every word of that is a constraint here. The backups are *copied*, never
 * moved, so the immutable inventory the fence names is still the one the fence
 * names when this returns. The history is restored into a **bare clone** of
 * the retained bundle, which is a repository an operator can read with `git
 * log` and which no ork registration points at. And nothing writes into the
 * repository being recovered: not the branch, not the worktree, and above all
 * not the fence, whose removal is never a remedy.
 */
export async function stageRecovery(input: {
  home: string;
  migration: MigrationSummary;
  assessment: MigrationAssessment;
  stamp?: string;
  seam?: GitSeam;
}): Promise<RecoveryStaging> {
  const seam = input.seam ?? directGit;
  const { home, migration } = input;
  const stamp = input.stamp ?? recoveryStamp();
  const dir = recoveryDirPath(home, migration.id, stamp);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const notes: string[] = [];
  const repositories: StagedRepositoryRecovery[] = [];

  for (const entry of input.assessment.repositories) {
    const target = join(dir, 'repositories', entry.registration);
    await mkdir(target, { recursive: true });
    const inventory = await readInventory(entry.backup.dir).catch(() => null);
    const files: string[] = [];
    const repoNotes: string[] = [];
    let clone: string | null = null;

    if (inventory === null) {
      repoNotes.push(
        `no immutable inventory at ${entry.backup.dir}: this migration recorded no recovery set ` +
          'for this repository, or it has been moved. nothing was staged for it',
      );
    } else {
      // Byte copies first, inventory included: what is staged has to be
      // readable on its own terms without the migration directory beside it.
      const copied = await copyInto(join(entry.backup.dir, INVENTORY_FILE), join(target, INVENTORY_FILE));
      if (copied !== null) files.push(copied);
      for (const item of inventory.items) {
        const stored = join(target, relativeStored(entry.backup.dir, item.stored));
        const saved = await copyInto(item.stored, stored);
        if (saved !== null) files.push(saved);
        else repoNotes.push(`${item.stored} is named in the inventory and is not there any more`);
      }
      const bundle = entry.backup.bundle;
      if (bundle !== null && existsSync(bundle)) {
        clone = join(target, 'data.git');
        await rm(clone, { recursive: true, force: true });
        // Bare, and out of the way. A bare clone is a repository to read, not
        // a checkout anything could mistake for the live one, and it carries
        // exactly the format the backup carried — so nothing here hands an old
        // binary a format-3 branch to write.
        const cloned = await seam
          .gitOk(target, 'clone', '--bare', '--quiet', bundle, clone)
          .catch(() => false);
        if (!cloned) {
          repoNotes.push(`the retained bundle ${bundle} would not clone; the bytes are still staged beside it`);
          clone = null;
        }
      }
    }

    repositories.push({
      registration: entry.registration,
      commonDir: entry.commonDir,
      branch: entry.branch,
      clone,
      files,
      sourceHead: entry.recordedHead,
      currentHead: entry.currentHead,
      resultHead: entry.foundCommit ?? entry.recordedResultHead,
      postMigration: entry.postMigration,
      fence: entry.fence,
      notes: repoNotes,
    });
  }

  // A retained local-state backup, where the migration made one. The cutover
  // makes none — there was no database before it — and a schema-only upgrade
  // makes exactly one.
  let localState: RecoveryStaging['localState'] = null;
  const backup = migration.localState?.backup ?? null;
  if (backup !== null && backup.file !== '') {
    const source = join(migration.dir, backup.file);
    const stored = join(dir, 'local-state', basename(backup.file));
    const saved = await copyInto(source, stored);
    if (saved === null) notes.push(`the retained local-state backup ${source} is not there any more`);
    else localState = { source, stored: saved, hash: backup.hash === '' ? null : backup.hash };
  }

  if (repositories.some((entry) => entry.fence.present)) {
    notes.push(
      'the maintenance fences are still in place, which is what keeps every writer out of these ' +
        'repositories. recovery never removes one: a fence is removed by a resume that verified ' +
        'publication, and by nothing else',
    );
  }

  const staging: RecoveryStaging = {
    ork: 'recovery',
    version: 1,
    migration: migration.id,
    home,
    stagedAt: new Date().toISOString(),
    from: migration.dir,
    dir,
    repositories,
    localState,
    notes,
  };
  writeDurableDocument(join(dir, RECOVERY_REPORT_FILE), JSON.stringify(staging, null, 2) + '\n');
  return staging;
}

/** The stored path relative to its backup directory, so the layout survives the copy. */
function relativeStored(backupDir: string, stored: string): string {
  return stored.startsWith(backupDir + '/') ? stored.slice(backupDir.length + 1) : basename(stored);
}

async function copyInto(source: string, target: string): Promise<string | null> {
  if (!existsSync(source)) return null;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  fsyncFile(target);
  return target;
}

// ── the separately explicit action: restoring over live data ────────────

/** What a restore captured before it wrote, and what it then wrote. */
export interface RestoreReport {
  migration: string;
  /** The recovery staging this restore was made from. */
  from: string;
  /** Where the state that was live a moment ago now is. */
  captured: string;
  target: string;
  kind: 'repository' | 'local-state';
  /** The head the branch was at, and the head it is at now. */
  previousHead?: string | null;
  head?: string | null;
  /** Files the capture copied out before anything was overwritten. */
  capturedFiles: string[];
  notes: string[];
}

/**
 * Put a retained backup back over a live repository, after capturing what is
 * live now.
 *
 * "Restoring over an existing repository/database requires a separately
 * explicit restore action after capturing the current state; never
 * automatically reset or downgrade live data."
 *
 * Three properties make that sentence true rather than aspirational:
 *
 * - **It is its own verb.** No failure path reaches it, no resume calls it,
 *   and nothing here is wired to a recovery stop. The existing migrator's
 *   unconditional reset-and-clean rollback is not reused and not imitated:
 *   what happens automatically on a failure is that everything is preserved.
 * - **The capture happens first, and a failed capture is a refusal.** The
 *   current branch is bundled and the current layout documents are copied out
 *   before a single ref moves, so an operator who restores the wrong migration
 *   has the thing they just overwrote.
 * - **The fence stays.** A restored repository is not an admitted one. If it
 *   carried a fence it still carries it, and the way out is a resume that
 *   verifies publication — never a deletion.
 */
export async function restoreRepository(input: {
  home: string;
  staging: RecoveryStaging;
  repository: StagedRepositoryRecovery;
  /** The live data worktree, where there is one; else the repository itself. */
  seam?: GitSeam;
}): Promise<RestoreReport> {
  const seam = input.seam ?? directGit;
  const { repository } = input;
  const commonDir = repository.commonDir;
  if (!existsSync(commonDir)) {
    throw new OrkError(
      `${commonDir} is not there: a restore puts a backup back over a repository, and this one ` +
        'is gone. the staged recovery set is still at ' + input.staging.dir,
      ORK_RECOVERY_REFUSED,
    );
  }
  const refused = liveServiceRefusal(input.home);
  if (refused !== null) throw refused;

  const staged = join(input.staging.dir, 'repositories', repository.registration);
  const bundle = join(staged, 'data-branch.bundle');
  if (!existsSync(bundle)) {
    throw new OrkError(
      `the staged recovery set at ${staged} holds no data-branch bundle, so there is no history ` +
        'to put back. stage the recovery again, or name the migration whose backups you mean',
      ORK_RECOVERY_REFUSED,
    );
  }

  const dataDir = existsSync(join(commonDir, 'ork', 'worktree'))
    ? join(commonDir, 'ork', 'worktree')
    : commonDir;
  const previousHead = await seam.git(dataDir, 'rev-parse', repository.branch).catch(() => null);

  // A dirty data worktree is refused. The capture below is of the *branch* —
  // a bundle of what is committed, and the layout documents — and the reset
  // that follows would discard an uncommitted node body and the index
  // without either being in it. A dirty worktree is itself a reason a
  // migration stops for recovery, so it is exactly the state a restore is
  // likely to meet; it is the operator's to commit or stash first, and this
  // says so rather than reporting a capture it did not make.
  if (dataDir !== commonDir) {
    const dirty = await seam
      .git(dataDir, 'status', '--porcelain', '--untracked-files=all')
      .catch(() => '');
    if (dirty.trim() !== '') {
      throw new OrkError(
        `the data worktree at ${dataDir} has uncommitted changes, and a restore's capture ` +
          'holds only what is committed — resetting the branch would discard them. commit or ' +
          'stash them first, then restore. nothing was restored',
        ORK_RECOVERY_REFUSED,
      );
    }
  }

  // ── the capture, before anything moves ───────────────────────────────
  const captured = join(input.staging.dir, 'captured', repository.registration);
  await mkdir(captured, { recursive: true });
  const capturedFiles: string[] = [];
  const capture = join(captured, 'data-branch.bundle');
  await rm(capture, { force: true });
  await seam.git(dataDir, 'bundle', 'create', capture, repository.branch);
  fsyncFile(capture);
  if (!(await seam.gitOk(dataDir, 'bundle', 'verify', capture))) {
    throw new OrkError(
      `the capture of ${commonDir} at ${capture} does not verify, so the state that is live now ` +
        'is not safely saved. nothing was restored',
      ORK_RECOVERY_REFUSED,
    );
  }
  capturedFiles.push(capture);
  const layoutDir = join(dataDir, 'layout');
  if (existsSync(layoutDir)) {
    for (const name of readdirSync(layoutDir)) {
      const saved = await copyInto(join(layoutDir, name), join(captured, 'layout', name));
      if (saved !== null) capturedFiles.push(saved);
    }
  }
  await writeFile(
    join(captured, 'captured.json'),
    JSON.stringify(
      { commonDir, branch: repository.branch, head: previousHead, capturedAt: new Date().toISOString() },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  fsyncDirectory(captured);

  // ── and only now, the restore ────────────────────────────────────────
  //
  // The bundle's objects come in under a ref of recovery's own before the
  // branch is touched, so a failure between the two leaves the branch where it
  // was and the objects merely present.
  const recoveryRef = `refs/ork-recovery/${input.staging.migration}/${repository.branch}`;
  await seam.git(dataDir, 'fetch', '--quiet', bundle, `+${repository.branch}:${recoveryRef}`);
  const restoredHead = await seam.git(dataDir, 'rev-parse', recoveryRef);
  if (dataDir === commonDir) {
    // No worktree to refresh: the ref is the whole of it.
    await seam.git(dataDir, 'update-ref', `refs/heads/${repository.branch}`, restoredHead);
  } else {
    // The data worktree has this branch checked out, so the ref and the files
    // move together. This is the operator's named restore and its capture is
    // already on disk; it is not the migrator's automatic rollback, which this
    // codebase does not have and must not grow.
    await seam.git(dataDir, 'reset', '--hard', '--quiet', restoredHead);
  }
  const head = await seam.git(dataDir, 'rev-parse', repository.branch).catch(() => null);

  const notes: string[] = [];
  const fence = readFenceView(commonDir, input.home);
  if (fence.present) {
    notes.push(
      `the maintenance fence at ${fence.path} is still in place and this restore did not touch ` +
        'it: a restored repository is not an admitted one',
    );
  }
  notes.push(
    `the state that was live a moment ago is captured at ${capture} and can be put back the same way`,
  );
  return {
    migration: input.staging.migration,
    from: staged,
    captured,
    target: commonDir,
    kind: 'repository',
    previousHead,
    head,
    capturedFiles,
    notes,
  };
}

/**
 * Put a retained local-state backup back over `state.sqlite3`, after capturing
 * the one that is there.
 *
 * The same three properties as the repository restore, plus one that belongs
 * only to SQLite: the sidecars travel with the file. A database whose `-wal`
 * holds committed frames is not the file alone, so the capture copies every
 * sidecar and the restore removes every sidecar of the file it replaces —
 * leaving a `-wal` from the old database beside the restored one would be a
 * database made of two.
 */
export async function restoreLocalState(input: {
  home: string;
  staging: RecoveryStaging;
}): Promise<RestoreReport> {
  const backup = input.staging.localState;
  if (backup === null) {
    throw new OrkError(
      `the staged recovery set at ${input.staging.dir} holds no local-state backup. the initial ` +
        'cutover makes none — there was no database before it — and only a schema upgrade does',
      ORK_RECOVERY_REFUSED,
    );
  }
  const refused = liveServiceRefusal(input.home);
  if (refused !== null) throw refused;

  const target = localStatePath(input.home);
  const captured = join(input.staging.dir, 'captured', 'local-state');
  await mkdir(captured, { recursive: true });
  const capturedFiles: string[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const saved = await copyInto(`${target}${suffix}`, join(captured, `${LOCAL_STATE_FILE}${suffix}`));
    if (saved !== null) capturedFiles.push(saved);
  }
  fsyncDirectory(captured);

  // Every sidecar of the file being replaced goes, or the restored database
  // would be read with another database's write-ahead log in front of it.
  for (const suffix of ['-wal', '-shm']) await rm(`${target}${suffix}`, { force: true });
  await copyFile(backup.stored, target);
  fsyncFile(target);
  fsyncDirectory(dirname(target));

  return {
    migration: input.staging.migration,
    from: backup.stored,
    captured,
    target,
    kind: 'local-state',
    capturedFiles,
    notes: [
      capturedFiles.length === 0
        ? `there was no ${LOCAL_STATE_FILE} at ${target} to capture: the restore put one there`
        : `the database that was live a moment ago, and its sidecars, are captured at ${captured}`,
      'the service reads the restored database on its next start, and classifies its ledger before it admits anything',
    ],
  };
}

/**
 * A live service at this home refuses a restore.
 *
 * Restoring over live data while the owner holds it open would be two writers
 * of one database, and the ownership contract has no takeover in it. The
 * remedy is the operator's: stop the service, restore, start again.
 */
function liveServiceRefusal(home: string): OrkError | null {
  const diagnostics = readServiceDiagnostics(home);
  const pid = diagnostics?.pid ?? null;
  if (pid === null || !processAlive(pid)) return null;
  return new OrkError(
    `the ork service for ${home} is running (pid ${pid}, ${String(diagnostics?.state)}) and a ` +
      'restore replaces data it is holding. stop it first (`ork daemon stop`), restore, and ' +
      'start it again — a restore never takes a repository or a database away from a live owner',
    ORK_RECOVERY_REFUSED,
  );
}

// ── prune ───────────────────────────────────────────────────────────────

export interface PruneCandidate {
  id: string;
  dir: string;
  kind: MigrationKind;
  removed: boolean;
  /** Why it was kept, where it was kept. */
  why: string;
  bytes: number;
}

export interface PruneReport {
  home: string;
  removed: PruneCandidate[];
  kept: PruneCandidate[];
}

/**
 * Remove retained recovery sets, on the operator's explicit say-so, and never
 * the last one.
 *
 * "Retain indefinitely until an explicit operator prune; never prune the last
 * recovery set automatically." Nothing in this codebase prunes on a schedule,
 * at a threshold, or on the way to somewhere else: this function has exactly
 * one caller and it is a command an operator types. Even then it keeps:
 *
 * - **the last recovery set**, whatever is asked for, because a home with no
 *   recovery set is a home whose next mistake has nothing behind it;
 * - **every unfinished migration**, whose backups are the record its own
 *   resume verifies against;
 * - **every migration a live fence names**, for the same reason at the
 *   repository's scale.
 */
export async function pruneRecoverySets(input: {
  home: string;
  /** Prune only these; default is everything eligible. */
  ids?: readonly string[];
  /** Keep this many of the newest eligible sets. At least one, always. */
  keep?: number;
}): Promise<PruneReport> {
  const home = input.home;
  const keep = Math.max(1, input.keep ?? 1);
  const all = listMigrations(home);
  // The recovery sets are the migrations that hold backups at all: a
  // local-state record with no backup is a note, not a recovery set.
  const sets = all.filter((summary) => hasRecoverySet(summary));
  const named = input.ids === undefined ? null : new Set(input.ids);

  const removed: PruneCandidate[] = [];
  const kept: PruneCandidate[] = [];
  const candidateOf = (summary: MigrationSummary, removedFlag: boolean, why: string): PruneCandidate => ({
    id: summary.id,
    dir: summary.dir,
    kind: summary.kind,
    removed: removedFlag,
    why,
    bytes: directoryBytes(summary.dir),
  });

  // Newest first, which is the order `listMigrations` answers in, so "the
  // newest `keep`" is the first `keep` of what is left after the refusals.
  const eligible: MigrationSummary[] = [];
  for (const summary of sets) {
    if (named !== null && !named.has(summary.id)) {
      kept.push(candidateOf(summary, false, 'it was not named'));
      continue;
    }
    if (!summary.finished) {
      kept.push(
        candidateOf(
          summary,
          false,
          `it is unfinished (${summary.state}): its backups are what its own resume verifies against`,
        ),
      );
      continue;
    }
    // The ids a fence may carry and still be *this* migration's: its own, and
    // the per-repository conversions a cutover ran under ids of their own.
    const ids = new Set<string>([summary.id, ...summary.repositories.map((view) => basename(view.dir))]);
    const fenced = summary.repositories.filter((view) => {
      const fence = readFenceView(view.commonDir, home);
      return fence.present && (fence.migration === null || ids.has(fence.migration));
    });
    if (fenced.length > 0) {
      kept.push(
        candidateOf(summary, false, `${fenced.length} of its repositories still carry a maintenance fence naming it`),
      );
      continue;
    }
    eligible.push(summary);
  }

  for (const [index, summary] of eligible.entries()) {
    if (index < keep) {
      // `keep` is clamped to at least one above, so the newest eligible set is
      // always kept — even when it is the one the operator named. That is the
      // whole of "never prune the last recovery set".
      kept.push(
        candidateOf(
          summary,
          false,
          index === 0 && kept.length === 0
            ? 'it is the last recovery set this home has'
            : 'it is among the newest kept',
        ),
      );
      continue;
    }
    // Sized before it is removed, or the report would say every prune freed
    // nothing.
    const candidate = candidateOf(summary, true, 'pruned on an explicit operator request');
    await rm(summary.dir, { recursive: true, force: true });
    removed.push(candidate);
  }
  return { home, removed, kept };
}

function hasRecoverySet(summary: MigrationSummary): boolean {
  if (summary.kind === 'local-state') return summary.localState?.backup !== null;
  return true;
}

function directoryBytes(dir: string): number {
  let total = 0;
  const walk = (path: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(path, { withFileTypes: true }) as unknown as import('node:fs').Dirent[];
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else {
        try {
          total += statSync(child).size;
        } catch {
          /* a file that vanished under the walk is not a size */
        }
      }
    }
  };
  walk(dir);
  return total;
}

// ── the refusals that are not remedies ──────────────────────────────────

/**
 * What an operator is told about a fence whose owning home is not this one.
 *
 * "An unavailable owning home requires explicit recovery inspection, not fence
 * deletion or fresh registration." Both halves are here: the inspection is the
 * report, and the two things that look like remedies are named as refusals so
 * that nobody has to discover by experiment that they are not offered.
 */
export interface ForeignFenceInspection {
  commonDir: string;
  fence: FenceView;
  owner: OwningHomeView | null;
  refusal: string;
  refusedPaths: string[];
}

export function inspectForeignFence(commonDir: string, home: string): ForeignFenceInspection {
  const fence = readFenceView(commonDir, home);
  const reading = readFence(commonDir);
  const refusal = fenceRefusal(reading, home);
  const owner = fence.owner === null ? null : inspectOwningHome(fence.owner);
  return {
    commonDir,
    fence,
    owner,
    refusal:
      refusal?.message ??
      `${commonDir} carries no maintenance fence: nothing is holding it for a migration`,
    refusedPaths: [
      `deleting ${fence.path} — a fence is removed by a resume that verified publication, and by nothing else. ` +
        'deleting it admits ordinary writers to a repository whose conversion never finished',
      'registering the repository afresh — a second registration of a half-converted repository is a ' +
        'second live authority over the same graph, which is the thing the fence exists to prevent',
    ],
  };
}

/** The refusal an operator gets for asking a recovery command to do one of those. */
export function refusedRemedy(what: 'delete-fence' | 'register-afresh', commonDir: string): OrkError {
  const detail =
    what === 'delete-fence'
      ? `deleting the maintenance fence at ${repoFencePath(commonDir)} is not a remedy. it is the ` +
        'only thing keeping ordinary writers out of a repository whose conversion did not finish, ' +
        'and removing it does not finish the conversion'
      : `registering ${commonDir} afresh is not a remedy. the fence denies admission whatever the ` +
        'registration says, and a second registration of a half-converted repository would be a ' +
        'second live authority over the same graph';
  return new OrkError(
    `${detail}. if the owning home is unavailable, inspect it: \`ork migrate recover --repo ${commonDir}\` ` +
      'stages what can be recovered and reports both heads, and changes nothing live',
    ORK_MIGRATION_INCOMPLETE,
  );
}
