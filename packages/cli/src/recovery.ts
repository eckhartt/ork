import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
  ORK_MIGRATION_INCOMPLETE,
  ORK_RECOVERY_REFUSED,
  OrkError,
  assessMigration,
  directGit,
  findMigration,
  inspectForeignFence,
  inspectOwningHome,
  listMigrations,
  localStatePath,
  pruneRecoverySets,
  readFenceView,
  refusedRemedy,
  restoreLocalState,
  restoreRepository,
  stageRecovery,
  type MigrationAssessment,
  type MigrationSummary,
  type RecoveryStaging,
  type RepositoryAssessment,
} from '@ork/core';

import { connectHomeService, openClient } from './open.js';
import { SocketClient } from './socket-client.js';
import { fail, printJson } from './ui.js';

/**
 * `ork migrate status`, `resume`, `recover`, `restore` and `prune`: the
 * operator's commands for a migration that did not finish.
 *
 * These are the commands decision 9 ends on — "expose migration status, resume
 * and recovery inspection **without normal graph admission**" — and the
 * constraint in that sentence is what shapes this file.
 *
 * **Status reads files and starts nothing.** Not the daemon, not SQLite, not
 * even a repository lock. A home whose cutover stopped refuses every ordinary
 * request by definition, and a home whose `state.sqlite3` is corrupt has no
 * service at all: the daemon records a startup-failure marker and exits
 * (decision 6). The retained external manifest — the cutover record, the
 * checkpoint journal, the hashed inventories, the fences — is the thing that
 * still answers, and status is a reader of it.
 *
 * **Resume answers from the same manifest, and acts through the owner.** The
 * comparison it prints is computed here from files; the conversion itself runs
 * inside the elected service, which holds the home lock and each repository
 * lock, because "interrupted migration resumes under exclusive ownership" and
 * a second writer taking a repository mid-conversion is the exact failure the
 * whole design exists to prevent. Where no service can start — a local-state
 * database that will not open being the case that matters — resume still
 * *answers*: it prints what the manifest says and refuses, naming recovery,
 * rather than hanging or guessing.
 *
 * **Nothing here rolls anything back.** The existing migrator's unconditional
 * reset-and-clean is not reused and not imitated. `recover` copies backups
 * into a location of its own and changes nothing live; `restore` is a
 * separately named action that captures the current state before it writes and
 * refuses while a service is alive; `prune` is explicit and keeps the last
 * recovery set whatever it is asked for.
 */

// ── shared rendering ────────────────────────────────────────────────────

const out = (): NodeJS.WriteStream => process.stdout;

function shortSha(sha: string | null): string {
  return sha === null ? '—' : sha.slice(0, 9);
}

function renderSummaryLine(summary: MigrationSummary): string {
  const scope = summary.scope === null ? summary.kind : `${summary.kind}/${summary.scope}`;
  return `${summary.id}  ${summary.state.padEnd(15)} ${scope}${summary.finished ? '' : '  (unfinished)'}`;
}

function renderRepository(entry: RepositoryAssessment): void {
  const stream = out();
  stream.write(`  ${entry.commonDir}\n`);
  stream.write(
    `    checkpoint  ${entry.phase ?? 'none'}${entry.published ? ', published' : ''}` +
      `${entry.fence.present ? `, fenced (${entry.fence.phase ?? 'unreadable'})` : ', unfenced'}\n`,
  );
  stream.write(
    `    heads       source ${shortSha(entry.recordedHead)} → recorded ${shortSha(entry.recordedResultHead)}` +
      `, branch now ${shortSha(entry.currentHead)}\n`,
  );
  if (entry.conversion === 'committed') {
    stream.write(`    conversion  committed as ${shortSha(entry.foundCommit)}, verified against its record\n`);
  } else if (entry.conversion === 'missing') {
    stream.write('    conversion  RECORDED AND NOT FOUND in the branch history\n');
  } else if (entry.conversion === 'not-started') {
    stream.write('    conversion  not committed\n');
  }
  if (entry.postMigration.length > 0) {
    stream.write(`    since       ${entry.postMigration.length} commits above the migration:\n`);
    for (const commit of entry.postMigration.slice(0, 5)) {
      stream.write(`                  ${shortSha(commit.sha)}  ${commit.subject}\n`);
    }
    if (entry.postMigration.length > 5) {
      stream.write(`                  … and ${entry.postMigration.length - 5} more\n`);
    }
  }
  stream.write(
    `    backups     ${entry.backup.inventory ? `${entry.backup.items} items` : 'no inventory'}` +
      `${entry.backup.hashMatches === null ? '' : entry.backup.hashMatches ? ', hash matches' : ', HASH DOES NOT MATCH'}` +
      `${entry.backup.bundleVerifies === null ? '' : entry.backup.bundleVerifies ? ', bundle verifies' : ', BUNDLE DOES NOT VERIFY'}\n`,
  );
  stream.write(
    `    worktree    ${entry.worktree}` +
      `    identity  ${entry.identity.matches === null ? 'unrecorded' : entry.identity.matches ? 'unchanged' : 'CHANGED'}\n`,
  );
  for (const reason of entry.reasons) stream.write(`    ${entry.verdict === 'stop' ? 'stop' : 'note'}: ${reason}\n`);
}

function renderAssessment(assessment: MigrationAssessment): void {
  const stream = out();
  const summary = assessment.migration;
  stream.write(`${renderSummaryLine(summary)}\n`);
  stream.write(`  home        ${summary.home ?? assessment.home}${assessment.ownedHere ? '' : '  (NOT THIS HOME)'}\n`);
  if (summary.error !== null) stream.write(`  stopped     ${summary.error}\n`);
  stream.write(
    `  service     ${assessment.service === null ? 'no diagnostics' : `${assessment.service.state}${assessment.service.alive ? `, pid ${assessment.service.pid} alive` : ', not running'}`}` +
      `${assessment.service?.stopReason ? ` — ${assessment.service.stopReason}` : ''}\n`,
  );
  stream.write(`  local state ${assessment.localStateFile}\n`);
  // Said once, at the top, because it changes how every line under it reads:
  // without git the heads, conversions, bundles and worktrees are unknown, not
  // absent (`MigrationAssessment.git`).
  if (assessment.git === 'absent') stream.write('  git         NOT ON THIS PATH\n');
  for (const entry of assessment.repositories) renderRepository(entry);
  stream.write(`  verdict     ${assessment.verdict}\n`);
  for (const reason of assessment.reasons) stream.write(`    ${reason}\n`);
}

// ── status ──────────────────────────────────────────────────────────────

/**
 * What this home's migrations are, and what one of them is holding.
 *
 * Files only. A status command that needed the service could not report the
 * one thing an operator asks it for — why the service will not start.
 */
export async function migrationStatusCommand(opts: {
  home: string;
  id: string | null;
  repo: string | null;
  json: boolean;
}): Promise<void> {
  try {
    // A repository, rather than a migration: what is fencing this checkout,
    // and whose fence it is. The answer for a fence owned by a home that is
    // not here is an inspection, never a way to remove it.
    if (opts.repo !== null) {
      const commonDir = await commonDirOf(opts.repo);
      const fence = readFenceView(commonDir, opts.home);
      const owner = fence.owner === null ? null : inspectOwningHome(fence.owner);
      const inspection = inspectForeignFence(commonDir, opts.home);
      if (opts.json) {
        printJson({ commonDir, fence, owner, refusal: inspection.refusal, refused: inspection.refusedPaths });
        return;
      }
      const stream = out();
      stream.write(`${commonDir}\n`);
      if (!fence.present) {
        stream.write('  no maintenance fence: nothing is holding this repository for a migration\n');
        return;
      }
      stream.write(
        `  fence       ${fence.unreadable === null ? `${fence.migration} at '${fence.phase}'` : 'unreadable'}\n`,
      );
      stream.write(`  owner       ${fence.owner ?? 'unknown'}${fence.ownedHere ? '  (this home)' : ''}\n`);
      if (owner !== null) stream.write(`  that home   ${owner.available ? 'available' : 'UNAVAILABLE'} — ${owner.why}\n`);
      stream.write(`  ${inspection.refusal}\n`);
      if (!fence.ownedHere) {
        stream.write('  these are not remedies:\n');
        for (const refused of inspection.refusedPaths) stream.write(`    - ${refused}\n`);
      }
      return;
    }

    if (opts.id === null) {
      const all = listMigrations(opts.home);
      if (opts.json) {
        printJson({ home: opts.home, migrations: all.map(summaryJson) });
        return;
      }
      if (all.length === 0) {
        out().write(`${opts.home} records no migrations\n`);
        return;
      }
      for (const summary of all) out().write(`${renderSummaryLine(summary)}\n`);
      const unfinished = all.filter((summary) => !summary.finished);
      if (unfinished.length > 0) {
        out().write(
          `\n${unfinished.length} unfinished. \`ork migrate status <id>\` reads one whole; ` +
            '`ork migrate resume <id>` continues it\n',
        );
      }
      return;
    }

    const migration = findMigration(opts.home, opts.id);
    const assessment = await assessMigration({ home: opts.home, migration });
    if (opts.json) {
      printJson(assessmentJson(assessment));
      return;
    }
    renderAssessment(assessment);
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

function summaryJson(summary: MigrationSummary): unknown {
  return {
    id: summary.id,
    dir: summary.dir,
    kind: summary.kind,
    scope: summary.scope,
    home: summary.home,
    state: summary.state,
    finished: summary.finished,
    error: summary.error,
    repositories: summary.repositories,
  };
}

function assessmentJson(assessment: MigrationAssessment): unknown {
  return {
    migration: summaryJson(assessment.migration),
    home: assessment.home,
    ownedHere: assessment.ownedHere,
    service: assessment.service,
    localStateFile: assessment.localStateFile,
    repositories: assessment.repositories,
    verdict: assessment.verdict,
    reasons: assessment.reasons,
  };
}

// ── resume ──────────────────────────────────────────────────────────────

/**
 * Continue a migration that stopped, under the ownership that makes it safe.
 *
 * The order is the contract. The comparison comes first and is made from
 * files, so a resume that was going to refuse refuses *before* a service is
 * started and before a lock is taken. Only a `resumable` verdict reaches the
 * service, and the service makes the same comparison again under its locks —
 * that one is the authority, because between this process reading a head and
 * the owner acting on it anything could have moved.
 */
export async function migrationResumeCommand(opts: {
  home: string;
  id: string;
  json: boolean;
}): Promise<void> {
  let client: SocketClient | null = null;
  try {
    const migration = findMigration(opts.home, opts.id);
    const assessment = await assessMigration({ home: opts.home, migration });
    if (!opts.json) renderAssessment(assessment);

    if (assessment.verdict === 'complete') {
      if (opts.json) printJson({ ...(assessmentJson(assessment) as object), resumed: false });
      else out().write('\nnothing to resume: this migration is finished\n');
      return;
    }
    if (assessment.verdict === 'owned-elsewhere') {
      throw new OrkError(
        `migration ${migration.id} is owned by the ork home ${migration.home}. only that home may ` +
          'resume it: run this there. if it is gone, `ork migrate recover` inspects what is left ' +
          'and stages it, and neither deleting a fence nor registering afresh is a remedy',
        ORK_MIGRATION_INCOMPLETE,
      );
    }
    if (assessment.verdict === 'stop') {
      throw new OrkError(
        `migration ${migration.id} stops for explicit recovery and will not be resumed:\n` +
          assessment.reasons.map((why) => `  - ${why}`).join('\n') +
          '\nevery file is preserved and every fence is still in place. `ork migrate recover ' +
          `${migration.id}\` stages the retained backups and reports both heads, changing nothing live`,
        ORK_MIGRATION_INCOMPLETE,
      );
    }

    // ── through the owner ────────────────────────────────────────────
    if (migration.kind === 'local-state') {
      throw new OrkError(
        `migration ${migration.id} is a local-state migration (${migration.localState?.kind ?? 'unknown'}) ` +
          `stopped at '${migration.state}'. those resume when the service starts, under the record ` +
          'they wrote: start it (`ork daemon start`) and read `ork daemon status`. a failed step ' +
          'stays in maintenance until its own explicit recovery',
        ORK_RECOVERY_REFUSED,
      );
    }

    if (migration.kind === 'cutover') {
      client = await connectService(opts.home);
      await client.openSession();
      const response = await client.send('cutover.start', [{ resume: true }]);
      if (!response.ok) {
        fail(response.error.message, opts.json, response.error.code);
        return;
      }
      const result = response.result as { state: string; resumed: boolean; published: unknown };
      if (opts.json) printJson({ migration: migration.id, ...(result as object) });
      else out().write(`\nresumed: the cutover of ${opts.home} is ${result.state}\n`);
      return;
    }

    // A later batch: one repository, converted inside the ready service that
    // already holds its lock. The checkout comes off the journal, because a
    // recovery command is run from wherever the operator happens to be.
    const target = migration.repositories.find((entry) => entry.phase !== 'complete') ?? migration.repositories[0];
    if (target === undefined) {
      throw new OrkError(
        `migration ${migration.id} records no repositories, so there is nothing to resume`,
        ORK_RECOVERY_REFUSED,
      );
    }
    const checkout = target.checkout ?? target.commonDir;
    const repoClient = await openClient(checkout, { maintenance: true });
    try {
      if (!(repoClient instanceof SocketClient)) {
        throw new OrkError('a resume runs inside the ork service, and this client is not talking to one', 'ORK_NO_DAEMON');
      }
      const response = await repoClient.send('migration.start', []);
      if (!response.ok) {
        fail(response.error.message, opts.json, response.error.code);
        return;
      }
      const result = response.result as { commit: string | null; resumed: boolean; recognized: boolean };
      if (opts.json) printJson({ migration: migration.id, ...(result as object) });
      else {
        out().write(
          `\nresumed: ${target.commonDir} is converted` +
            `${result.recognized ? ' (its migration commit was recognized, not made again)' : ''}\n`,
        );
      }
    } finally {
      await repoClient.close().catch(() => {});
    }
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * The elected service, or a refusal that says why there is not one.
 *
 * The case this exists for is a local-state database that will not open: the
 * service records a startup-failure marker and exits, so a resume that simply
 * propagated "did not answer" would leave the operator staring at a socket
 * error. The marker's own reason is what they need, and it is in the
 * diagnostics the failed start already wrote.
 */
async function connectService(home: string): Promise<SocketClient> {
  try {
    return await connectHomeService(process.cwd());
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'ORK_SERVICE_STARTING';
    throw new OrkError(
      `${(err as Error).message}\n` +
        'a resume runs inside the elected service, because that is what holds the home lock and ' +
        'every repository lock. this one will not start, so nothing was attempted and nothing ' +
        `was changed. what the manifest says is above; \`ork migrate recover\` stages the retained ` +
        `backups out of ${join(home, 'migrations')} and changes nothing live` +
        (existsSync(localStatePath(home))
          ? `. if ${localStatePath(home)} is the problem, that file is still there and untouched`
          : ''),
      code,
    );
  }
}

// ── recover ─────────────────────────────────────────────────────────────

/**
 * Stage what is retained, and report what is there — changing nothing live.
 *
 * Two forms, and the second is the answer to a question decision 9 asks
 * directly. With a migration ID, this home's own backups are staged into
 * `<home>/recovery/`. With `--repo` alone, there is nothing here to stage:
 * the fence belongs to another home, and what an operator needs is the
 * inspection plus the two things that are not remedies.
 */
export async function migrationRecoverCommand(opts: {
  home: string;
  id: string | null;
  repo: string | null;
  deleteFence: boolean;
  registerAfresh: boolean;
  json: boolean;
}): Promise<void> {
  try {
    if (opts.deleteFence || opts.registerAfresh) {
      const commonDir = opts.repo === null ? opts.home : await commonDirOf(opts.repo);
      throw refusedRemedy(opts.deleteFence ? 'delete-fence' : 'register-afresh', commonDir);
    }
    if (opts.id === null) {
      if (opts.repo === null) {
        throw new OrkError(
          'ork migrate recover takes a migration id, or --repo to inspect the fence on one ' +
            'repository. `ork migrate status` lists what this home recorded',
          'ORK_USAGE',
        );
      }
      const commonDir = await commonDirOf(opts.repo);
      const inspection = inspectForeignFence(commonDir, opts.home);
      if (opts.json) {
        printJson(inspection);
        return;
      }
      const stream = out();
      stream.write(`${commonDir}\n`);
      stream.write(`  ${inspection.refusal}\n`);
      if (inspection.owner !== null) {
        stream.write(`  owning home ${inspection.owner.available ? 'available' : 'UNAVAILABLE'} — ${inspection.owner.why}\n`);
      }
      stream.write('  these are not remedies:\n');
      for (const refused of inspection.refusedPaths) stream.write(`    - ${refused}\n`);
      return;
    }

    const migration = findMigration(opts.home, opts.id);
    const assessment = await assessMigration({ home: opts.home, migration });
    const staging = await stageRecovery({ home: opts.home, migration, assessment });
    if (opts.json) {
      printJson({ ...staging, assessment: assessmentJson(assessment) });
      return;
    }
    renderStaging(staging);
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

function renderStaging(staging: RecoveryStaging): void {
  const stream = out();
  stream.write(`recovery: ${staging.migration} staged into ${staging.dir}\n`);
  stream.write('nothing live was changed: no branch moved, no fence was removed, no file was deleted\n');
  for (const entry of staging.repositories) {
    stream.write(`  ${entry.commonDir}\n`);
    stream.write(
      `    heads       source ${shortSha(entry.sourceHead)}, migration ${shortSha(entry.resultHead)}, branch now ${shortSha(entry.currentHead)}\n`,
    );
    if (entry.postMigration.length > 0) {
      stream.write(`    since       ${entry.postMigration.length} commits above the migration:\n`);
      for (const commit of entry.postMigration.slice(0, 5)) {
        stream.write(`                  ${shortSha(commit.sha)}  ${commit.subject}\n`);
      }
    } else {
      stream.write('    since       no work above the migration commit\n');
    }
    stream.write(`    staged      ${entry.files.length} files${entry.clone === null ? '' : `, history at ${entry.clone}`}\n`);
    stream.write(`    fence       ${entry.fence.present ? `still in place (${entry.fence.owner})` : 'none'}\n`);
    for (const note of entry.notes) stream.write(`    note: ${note}\n`);
  }
  if (staging.localState !== null) {
    stream.write(`  local state staged at ${staging.localState.stored}\n`);
  }
  for (const note of staging.notes) stream.write(`  note: ${note}\n`);
  stream.write(
    '\nto put one of these back over the live repository — which is a separate, explicit action ' +
      `that captures the current state first: \`ork migrate restore ${staging.migration} --repo <path>\`\n`,
  );
}

// ── restore ─────────────────────────────────────────────────────────────

/**
 * Put a retained backup back over live data, having captured the live data
 * first.
 *
 * A verb of its own, deliberately: nothing calls it, no failure reaches it,
 * and it is the only thing in this system that writes a backup over something
 * that is there. What makes it safe is not a confirmation prompt — it is that
 * the state it replaces is bundled and hashed into the recovery location
 * before a single ref moves, and that a live service refuses it outright.
 */
export async function migrationRestoreCommand(opts: {
  home: string;
  id: string;
  repo: string | null;
  localState: boolean;
  json: boolean;
}): Promise<void> {
  try {
    if (opts.repo === null && !opts.localState) {
      throw new OrkError(
        'ork migrate restore names what to restore: --repo <path> for a repository, or ' +
          '--local-state for this home\'s database. it never restores everything it can find',
        'ORK_USAGE',
      );
    }
    const migration = findMigration(opts.home, opts.id);
    const assessment = await assessMigration({ home: opts.home, migration });
    // Staged fresh, every time. A restore reads from a staging directory it
    // made itself, so what goes back is a copy of the retained backup and the
    // immutable inventory the fence names is never the thing being read out of.
    const staging = await stageRecovery({ home: opts.home, migration, assessment });

    if (opts.localState) {
      const report = await restoreLocalState({ home: opts.home, staging });
      if (opts.json) printJson(report);
      else {
        out().write(`restored ${report.target} from ${report.from}\n`);
        out().write(`  captured    ${report.captured}\n`);
        for (const note of report.notes) out().write(`  note: ${note}\n`);
      }
      return;
    }

    const commonDir = await commonDirOf(opts.repo as string);
    const repository = staging.repositories.find((entry) => entry.commonDir === commonDir);
    if (repository === undefined) {
      throw new OrkError(
        `migration ${migration.id} recorded no backup for ${commonDir}. it covers ` +
          `${staging.repositories.map((entry) => entry.commonDir).join(', ') || 'no repositories'}`,
        ORK_RECOVERY_REFUSED,
      );
    }
    const report = await restoreRepository({ home: opts.home, staging, repository });
    if (opts.json) printJson(report);
    else {
      out().write(`restored ${report.target} from ${report.from}\n`);
      out().write(`  head        ${shortSha(report.previousHead ?? null)} → ${shortSha(report.head ?? null)}\n`);
      out().write(`  captured    ${report.captured}\n`);
      for (const note of report.notes) out().write(`  note: ${note}\n`);
    }
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

// ── prune ───────────────────────────────────────────────────────────────

/** Remove retained recovery sets on an explicit request, never the last one. */
export async function migrationPruneCommand(opts: {
  home: string;
  ids: readonly string[];
  keep: number;
  json: boolean;
}): Promise<void> {
  try {
    const report = await pruneRecoverySets({
      home: opts.home,
      ...(opts.ids.length > 0 ? { ids: opts.ids } : {}),
      keep: opts.keep,
    });
    if (opts.json) {
      printJson(report);
      return;
    }
    const stream = out();
    for (const candidate of report.removed) {
      stream.write(`pruned  ${candidate.id}  ${(candidate.bytes / 1024).toFixed(0)} KiB  ${candidate.dir}\n`);
    }
    for (const candidate of report.kept) {
      stream.write(`kept    ${candidate.id}  ${candidate.why}\n`);
    }
    if (report.removed.length === 0) stream.write('nothing was pruned\n');
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

// ── the repository a --repo flag names ──────────────────────────────────

/**
 * The common directory of a checkout, resolved with Git and nothing else.
 *
 * Not through the daemon: every command in this file has to work on a
 * repository the daemon refuses, and asking the service which repository this
 * is would be asking the thing that will not answer. A path that is already a
 * common directory answers as itself, so an operator can paste the path the
 * fence refusal printed.
 */
async function commonDirOf(path: string): Promise<string> {
  const target = isAbsolute(path) ? path : resolve(process.cwd(), path);
  if (!existsSync(target)) {
    throw new OrkError(`nothing is at ${target}`, ORK_RECOVERY_REFUSED);
  }
  const common = await directGit.git(target, 'rev-parse', '--git-common-dir').catch(() => null);
  if (common === null) {
    throw new OrkError(
      `${target} is not a git checkout and not a git directory, so it names no repository`,
      ORK_RECOVERY_REFUSED,
    );
  }
  const absolute = isAbsolute(common) ? common : resolve(target, common);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}
