import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import {
  MANIFEST_FORMAT,
  ORK_MIGRATION_INCOMPLETE,
  OrkError,
  applyFormat3,
  backUpRepository,
  checkpoint,
  classifyFormat,
  fenceRefusal,
  findCompletedConversion,
  inventoryHashMatches,
  migrationDirPath,
  planFormat3,
  readFence,
  readInventory,
  readJournal,
  removeFence,
  repositoryBackupDir,
  retireLegacySources,
  verifyFormat3,
  writeFence,
  writeJournal,
  type BackupInventory,
  type Format3Plan,
  type MaintenanceFence,
  type MigrationJournal,
  type MigrationPhase,
  type MigrationScope,
  type RepositoryCheckpoint,
} from '@ork/core';

import type { LocalState } from '../state/localState.js';
import type { JournalEntry } from '../state/journal.js';
import { killPoint } from '../state/kill.js';
import type { RepositoryContext } from './context.js';
import type { RepositoryRegistry } from './registry.js';

/**
 * One repository's conversion to graph format 3, run as repository-scoped
 * maintenance inside the already elected ready service.
 *
 * This is decision 9's ordered checkpoint machine for a **later** batch of
 * one: "the existing service owner runs maintenance inside itself, closes
 * admission for only the target batch, drains that batch, and acquires its
 * repository locks; the home lock is retained, never reacquired by a competing
 * helper. The service keeps unrelated ready repositories available."
 *
 * The lock is not acquired here because it is already held: the context this
 * runs against took it at acquisition and holds its descriptor for its whole
 * life. Running inside that context is what makes every Git child of the
 * conversion a supervised child of the repository it is converting, fenced by
 * the same descriptor as every ordinary write.
 *
 * The phases, and what makes each one durable before the next begins:
 *
 * | phase | durable in | what it means |
 * | --- | --- | --- |
 * | prepared | the fence, the journal | the plan holds; the repository is closed |
 * | backed-up | the fence's inventory identity | the recovery set exists and verifies |
 * | graph-converted | the fence, the journal's result head | the one commit exists and matches its record |
 * | published | the fence, the local-state journal row | the result is committed in SQLite |
 * | (fence removed) | the absence of the file | and only now is the repository admitted |
 *
 * Nothing here rolls anything back. "Never reuse the existing migrator's
 * unconditional reset/clean rollback; ambiguity preserves current files for
 * recovery."
 */

/** A migration ID: names a directory under `<home>/migrations/`. */
export function newMigrationId(): string {
  return `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomBytes(4).toString('hex')}`;
}

/** What `migration.status` answers: what this repository is, and what was done to it. */
export interface MigrationStatusResult {
  /** The repository, by the identity that outlives its registration. */
  commonDir: string;
  registration: string;
  branch: string;
  /** The stamp the data branch carries right now. */
  format: unknown;
  /** This build's verdict on that stamp. */
  verdict: 'current' | 'migrate-required' | 'unsupported';
  /** The format a conversion would produce. */
  targetFormat: number;
  /** The fence, if this repository carries one. */
  fence: MaintenanceFence | null;
  /** True where a fence is present and this home is not its owner. */
  fenceOwnedElsewhere: boolean;
  /** The command that converts this repository, or null when none is needed. */
  command: string | null;
  /** Every conversion this home has recorded for this repository, newest first. */
  journal: JournalEntry[];
}

/** What one completed `migration.start` answers with. */
export interface MigrationRunResult {
  migration: string;
  registration: string;
  commonDir: string;
  /** Null when the repository was already at format 3 and nothing was done. */
  commit: string | null;
  sourceHead: string;
  format: { from: unknown; to: number };
  /** Node files whose legacy claim was cleared. */
  claimsCleared: number;
  /** Layout documents left byte-identical and recorded as such. */
  retainedUnmigrated: number;
  /** Where the recovery set is. */
  backupDir: string | null;
  /** True where this run finished a conversion an earlier run had started. */
  resumed: boolean;
  /** True where the graph commit was recognized rather than made again. */
  recognized: boolean;
}

export interface MigrationInput {
  /** The canonical Ork home running this maintenance. */
  home: string;
  context: RepositoryContext;
  registry: RepositoryRegistry;
  localState: LocalState | null;
  /** The ladder step names this build knows: the journal's schema target. */
  ladder: readonly string[];
  scope?: MigrationScope;
  env?: NodeJS.ProcessEnv;
}

export async function migrationStatus(input: {
  home: string;
  context: RepositoryContext;
  localState: LocalState | null;
}): Promise<MigrationStatusResult> {
  const { context, home } = input;
  const commonDir = context.commonDir;
  const reading = readFence(commonDir);
  const fence = reading.kind === 'fence' ? reading.fence : null;
  const stamp = context.store.stamp;
  const verdict = classifyFormat(stamp);
  let journal: JournalEntry[] = [];
  if (input.localState !== null) {
    // A status that could not read local state is still a status: what a
    // fenced repository is holding is a fact about files, and the journal rows
    // are the copy.
    journal = await input.localState.migrationsFor(context.registration.id).catch(() => []);
  }
  return {
    commonDir,
    registration: context.registration.id,
    branch: context.store.branch,
    format: stamp,
    verdict,
    targetFormat: MANIFEST_FORMAT,
    fence,
    fenceOwnedElsewhere: fence !== null && fence.home !== home,
    command: verdict === 'migrate-required' ? 'ork migrate --shared-daemon' : null,
    journal,
  };
}

/** The fence document this conversion writes, at whatever phase it has reached. */
function fenceAt(
  base: Omit<MaintenanceFence, 'phase' | 'at'>,
  phase: MigrationPhase,
): MaintenanceFence {
  return { ...base, phase, at: new Date().toISOString() };
}

/** A journal document for a batch of one. */
function freshJournal(input: {
  migration: string;
  scope: MigrationScope;
  home: string;
  entry: RepositoryCheckpoint;
}): MigrationJournal {
  const now = new Date().toISOString();
  return {
    ork: 'migration-journal',
    version: 1,
    migration: input.migration,
    scope: input.scope,
    home: input.home,
    startedAt: now,
    updatedAt: now,
    targetFormat: MANIFEST_FORMAT,
    repositories: [input.entry],
  };
}

/**
 * Convert one repository, or finish converting it.
 *
 * The whole of it runs with the target's admission closed and its lane
 * drained, and none of that touches any other repository: a second repository
 * open in this same service goes on answering reads, writes and subscriptions
 * throughout, which is the acceptance criterion this shape exists to satisfy.
 */
export async function runRepositoryMigration(input: MigrationInput): Promise<MigrationRunResult> {
  const { context, home, registry } = input;
  const env = input.env ?? process.env;
  const commonDir = context.commonDir;
  const registration = context.registration.id;
  const scope = input.scope ?? 'later';
  // Every Git child of the conversion goes through the context's own seam, so
  // it is a supervised child fenced by the repository lock this context holds.
  const seam = context.store.gitSeam;

  // Whose fence is this? A repository fenced by another home is refused here
  // as it is refused at acquisition: "only the maintenance owner named in the
  // fence may resume automatically".
  const reading = readFence(commonDir);
  if (reading.kind === 'unreadable') {
    const refusal = fenceRefusal(reading, home)!;
    throw new OrkError(refusal.message, refusal.code);
  }
  const resuming = reading.kind === 'fence' ? reading.fence : null;
  if (resuming !== null && resuming.home !== home) {
    const refusal = fenceRefusal(reading, home)!;
    throw new OrkError(refusal.message, refusal.code);
  }

  const migration = resuming?.migration ?? newMigrationId();
  const migrationDir = migrationDirPath(home, migration);
  const backupDir = repositoryBackupDir(migrationDir, registration);

  // Admission for this one repository closes here, and the drain follows it.
  const restore = context.enterMaintenance();
  let fenced = resuming !== null;
  try {
    await context.drain();

    let plan: Format3Plan;
    // False for a plan rebuilt from the inventory, which carries no file
    // contents and must never be applied. See `planFromInventory`.
    let applicable = true;
    let inventory: BackupInventory | null = null;
    let journal: MigrationJournal | null = readJournal(migrationDir);
    let fenceBase: Omit<MaintenanceFence, 'phase' | 'at'>;

    if (resuming === null) {
      // ── 1. Prepared ────────────────────────────────────────────────────
      //
      // The plan is where a dirty worktree, an unreadable node, and a
      // `claimToken` this build does not recognize as a claim all stop the
      // conversion — before anything is written, with every file preserved.
      plan = await planFormat3(context.store.dataDir, context.store.branch, {
        migrationId: migration,
        seam,
      });
      if (plan.noop) {
        restore();
        return {
          migration,
          registration,
          commonDir,
          commit: null,
          sourceHead: plan.head,
          format: plan.format,
          claimsCleared: 0,
          retainedUnmigrated: plan.retainedUnmigrated.length,
          backupDir: null,
          resumed: false,
          recognized: false,
        };
      }
      fenceBase = {
        ork: 'migration',
        version: 1,
        migration,
        home,
        scope,
        fingerprint: context.incarnation,
        branch: context.store.branch,
        head: plan.head,
        inventory: null,
        targetFormat: MANIFEST_FORMAT,
      };
      await mkdir(migrationDir, { recursive: true });
      journal = freshJournal({
        migration,
        scope,
        home,
        entry: {
          registration,
          commonDir,
          // The checkout, so a recovery command that has only this document
          // can point a client at the repository. Deriving one from the
          // common directory is a guess that is wrong for every linked
          // worktree (`01M21W8AJ4`).
          checkout: context.registration.checkout,
          branch: context.store.branch,
          phase: 'prepared',
          sourceHead: plan.head,
          resultHead: null,
          inventoryHash: null,
          publishedAt: null,
          fenceRemovedAt: null,
          error: null,
        },
      });
      writeJournal(migrationDir, journal);
      // The fence goes down before any conversion mutation, and it is fsynced
      // with its parent before this returns.
      writeFence(commonDir, fenceAt(fenceBase, 'prepared'));
      fenced = true;
      killPoint('migration-prepared', env);

      // ── 2. Backed up ───────────────────────────────────────────────────
      const saved = await backUpRepository({
        migrationId: migration,
        migrationDir,
        registration,
        commonDir,
        dataDir: context.store.dataDir,
        branch: context.store.branch,
        head: plan.head,
        plan,
        seam,
      });
      inventory = saved.inventory;
      fenceBase = { ...fenceBase, inventory: { id: migration, hash: saved.hash } };
      writeFence(commonDir, fenceAt(fenceBase, 'backed-up'));
      journal = checkpoint(migrationDir, journal, registration, {
        phase: 'backed-up',
        inventoryHash: saved.hash,
      });
      killPoint('migration-backed-up', env);
    } else {
      // Resuming. The recovery set is the record of what this conversion was
      // permitted to do, so it is read back and its hash checked against the
      // fence: an inventory that no longer hashes to what the fence names is
      // not one this resume may act on.
      fenceBase = {
        ork: 'migration',
        version: 1,
        migration,
        home,
        scope: resuming.scope,
        fingerprint: resuming.fingerprint,
        branch: resuming.branch,
        head: resuming.head,
        inventory: resuming.inventory,
        targetFormat: resuming.targetFormat,
      };
      inventory = await readInventory(backupDir);
      if (resuming.phase === 'prepared') {
        // Nothing was backed up: the fence went down and the process stopped.
        // Back up now, against a freshly checked plan.
        plan = await planFormat3(context.store.dataDir, context.store.branch, {
          migrationId: migration,
          seam,
        });
        if (plan.head !== resuming.head) {
          throw recoveryStop(
            commonDir,
            `the data branch moved while this conversion was fenced at 'prepared': the fence ` +
              `records ${resuming.head} and the branch is at ${plan.head}`,
          );
        }
        const saved = await backUpRepository({
          migrationId: migration,
          migrationDir,
          registration,
          commonDir,
          dataDir: context.store.dataDir,
          branch: context.store.branch,
          head: plan.head,
          plan,
          seam,
        });
        inventory = saved.inventory;
        fenceBase = { ...fenceBase, inventory: { id: migration, hash: saved.hash } };
        writeFence(commonDir, fenceAt(fenceBase, 'backed-up'));
      } else {
        if (inventory === null) {
          throw recoveryStop(
            commonDir,
            `this conversion's recovery set is not at ${backupDir}. it is not the resume's to ` +
              'reconstruct — an operator has to say what happened to it',
          );
        }
        if (
          resuming.inventory !== null &&
          !(await inventoryHashMatches(backupDir, resuming.inventory.hash))
        ) {
          throw recoveryStop(
            commonDir,
            `the recovery set at ${backupDir} no longer hashes to what the fence records. the ` +
              'transformation this conversion committed to is not the one on disk any more',
          );
        }
        if (resuming.phase === 'backed-up') {
          // The recovery set exists. Whether the commit was made is not
          // something the fence can say: Git's commit and the fence's advance
          // are two writes, and a process can die between them. So the
          // recorded transformation is asked for first — its marker above its
          // source head, verified by its recorded diff — and a resume that
          // finds it carries the record forward exactly as a `graph-converted`
          // resume would. Replanning from the files first would see the
          // converted HEAD as a repository that changed under the fence, and
          // refuse its own finished work.
          const recorded = planFromInventory(context.store.dataDir, context.store.branch, inventory);
          if ((await findCompletedConversion(recorded, { seam })) !== null) {
            plan = recorded;
            applicable = false;
          } else {
            // No commit was made. Plan again from the files as they stand,
            // and hold that plan against the record the inventory froze: a
            // plan that no longer matches it is a repository that changed
            // under a fence, which is an explicit-recovery stop and not
            // something to convert around.
            plan = await planFormat3(context.store.dataDir, context.store.branch, {
              migrationId: migration,
              seam,
            });
            const record = inventory.conversion;
            if (
              plan.head !== record.sourceHead ||
              plan.expectedTree !== record.expectedTree ||
              plan.marker !== record.marker
            ) {
              throw recoveryStop(
                commonDir,
                `the repository changed while it was fenced at 'backed-up': the recorded ` +
                  `transformation is ${record.sourceHead} → ${record.expectedTree ?? 'unrecorded'} ` +
                  `and planning it now gives ${plan.head} → ${plan.expectedTree ?? 'unrecorded'}`,
              );
            }
          }
        } else {
          // Past the graph commit. This resume verifies and publishes; it
          // never writes node files, so the plan it carries is the record and
          // not a set of writes.
          plan = planFromInventory(context.store.dataDir, context.store.branch, inventory);
          applicable = false;
        }
      }
      if (journal === null) {
        journal = freshJournal({
          migration,
          scope: resuming.scope,
          home,
          entry: {
            registration,
            commonDir,
            checkout: context.registration.checkout,
            branch: context.store.branch,
            phase: resuming.phase,
            sourceHead: plan.head,
            resultHead: null,
            inventoryHash: resuming.inventory?.hash ?? null,
            publishedAt: null,
            fenceRemovedAt: null,
            error: null,
          },
        });
        writeJournal(migrationDir, journal);
      }
    }

    // ── 3. Graph converted ───────────────────────────────────────────────
    //
    // The resume question first: did this exact conversion already commit? A
    // graph commit that completed before its journal update is recognized by
    // its marker and its recorded diff, and claim clearing is *not* run again
    // — which is what keeps a claim taken since the conversion from being
    // cleared by the resume that finishes it.
    const completed = await findCompletedConversion(plan, { seam });
    let commit: string;
    let recognized = false;
    if (completed !== null) {
      commit = completed.commit;
      recognized = true;
    } else {
      if (!applicable) {
        throw recoveryStop(
          commonDir,
          `the fence says this conversion reached '${resuming?.phase}' and the migration commit ` +
            `${plan.marker} is not in the branch's history above ${plan.head}. a conversion that ` +
            'recorded a commit it does not have is not one a resume may make again',
        );
      }
      // Revalidate immediately before applying: the head, the fingerprint and
      // a clean worktree. The lock excludes another ork; it does not exclude
      // the operator's own `git`.
      context.validate();
      commit = (await applyFormat3(plan, { seam })) as string;
      // The commit is in Git and the fence still says `backed-up`: the
      // boundary a resume recognizes by the marker, not by the fence.
      killPoint('migration-committed', env);
      const verification = await verifyFormat3(plan, commit, { seam });
      if (!verification.ok) {
        throw recoveryStop(
          commonDir,
          `the migration commit ${commit} is not the transformation that was recorded: ` +
            verification.problems.join('; '),
        );
      }
    }
    writeFence(commonDir, fenceAt(fenceBase, 'graph-converted'));
    journal = checkpoint(migrationDir, journal, registration, {
      phase: 'graph-converted',
      resultHead: commit,
    });
    killPoint('migration-converted', env);

    // ── 4. Published ─────────────────────────────────────────────────────
    //
    // The result head and the recovery set, committed in local state. This is
    // a record and not an admission: the repository is still fenced when this
    // returns, and it stays fenced until the file is gone.
    const state = input.localState;
    if (state !== null) {
      await state.recordMigration({
        migration,
        registration,
        scope,
        commonDir,
        schemaTarget: input.ladder,
        formatTarget: MANIFEST_FORMAT,
        sourceHead: plan.head,
        resultHead: commit,
        sourceIdentity: context.incarnation,
        backupDir,
        backupHash: fenceBase.inventory?.hash ?? '',
        checkpoint: 'published',
        error: null,
      });
    }
    writeFence(commonDir, fenceAt(fenceBase, 'published'));
    journal = checkpoint(migrationDir, journal, registration, {
      phase: 'published',
      publishedAt: new Date().toISOString(),
    });
    killPoint('migration-published', env);

    // ── 5. The fence comes off ───────────────────────────────────────────
    if (inventory !== null) await retireLegacySources(inventory);
    killPoint('migration-pre-fence-removal', env);
    removeFence(commonDir);
    killPoint('migration-fence-removed', env);
    journal = checkpoint(migrationDir, journal, registration, {
      phase: 'complete',
      fenceRemovedAt: new Date().toISOString(),
    });
    if (state !== null) {
      await state
        .markMigrationCheckpoint(migration, registration, 'complete')
        .catch(() => {
          /* the journal document already says complete; the row is the copy */
        });
    }

    // The store this ran through was opened as the old format and the branch
    // is not that any more. Retire the context; the next operation through any
    // handle rebuilds it and classifies the repository again — this time as
    // format 3, ready.
    await registry.retire(context);

    return {
      migration,
      registration,
      commonDir,
      commit,
      sourceHead: plan.head,
      format: plan.format,
      claimsCleared: plan.nodes.length,
      retainedUnmigrated: plan.retainedUnmigrated.length,
      backupDir,
      resumed: resuming !== null,
      recognized,
    };
  } catch (err) {
    // A conversion that never fenced anything leaves the repository as it
    // found it. One that did leaves the fence standing: that is the whole
    // mechanism, and reopening admission here would undo it.
    if (!fenced) restore();
    const journal = readJournal(migrationDir);
    if (journal !== null) {
      try {
        checkpoint(migrationDir, journal, registration, { error: (err as Error).message });
      } catch {
        /* recording why it stopped must not replace the reason it stopped */
      }
    }
    throw err;
  }
}

/** The refusal that means: stop, preserve everything, and fetch an operator. */
function recoveryStop(commonDir: string, why: string): OrkError {
  return new OrkError(
    `the conversion of ${commonDir} stopped for explicit recovery: ${why}. every file is ` +
      'preserved and the maintenance fence is still in place, so no ordinary writer can reach ' +
      'this repository. nothing was rolled back',
    ORK_MIGRATION_INCOMPLETE,
  );
}

/**
 * Rebuild the parts of a plan a resume needs from the immutable inventory.
 *
 * Not the whole plan: the file *contents* are absent, deliberately. A resume
 * past the graph-converted boundary never writes node files — it recognizes a
 * commit or it stops — so what it needs is the record to verify against, and
 * reconstructing content it might then write would be reconstructing exactly
 * the thing the conversion has to be prevented from doing twice.
 */
function planFromInventory(
  dataDir: string,
  branch: string,
  inventory: BackupInventory,
): Format3Plan {
  const record = inventory.conversion;
  return {
    dataDir,
    branch,
    format: record.format,
    head: record.sourceHead,
    nodes: record.nodes,
    retainedUnmigrated: record.retainedUnmigrated,
    writes: record.writes.map((file) => ({ file, content: '' })),
    removals: [...record.removals],
    expectedTree: record.expectedTree,
    marker: record.marker,
    noop: false,
  };
}
