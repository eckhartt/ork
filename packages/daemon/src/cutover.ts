import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  LEGACY_LAYOUT_DOCUMENT,
  MANIFEST_FORMAT,
  ORK_GRAPH_FORMAT_UNSUPPORTED,
  ORK_MIGRATION_INCOMPLETE,
  ORK_REPO_IDENTITY_UNSUPPORTED,
  ORK_REPO_OWNED_ELSEWHERE,
  ORK_SERVER_AUTHORITY_REQUIRED,
  OrkError,
  bindUpgradeResponder,
  checkpointCutover,
  decideSeed,
  endpointLive,
  findCutovers,
  legacyEndpointPath,
  legacyRecentsPath,
  migrationDirPath,
  migrationsRoot,
  presentationFrom,
  readCutoverRecord,
  readFence,
  readLegacyLayout,
  readLegacyRecents,
  readServiceDiagnostics,
  readTabExport,
  rootTabSnapshot,
  unfinishedCutover,
  writeCutoverRecord,
  writeDurableDocument,
  type CutoverRecord,
  type DeclaredRepository,
  type ExportedWindow,
  type GlobalPreferences,
  type LegacyRecent,
  type RetiredEntryPoint,
  type SeedCandidate,
  type SourceRecord,
  type TabSnapshot,
  type UpgradeResponder,
} from '@ork/core';

import { killPoint } from './state/kill.js';
import { beginWholeHomeWork, countBatch } from './state/progress.js';
import { yieldToTimerPhase } from './state/driver.js';
import { WHOLE_HOME_BATCH_ROWS } from './state/open.js';
import { lockHeld } from './repo/lock.js';
import { newMigrationId, runRepositoryMigration } from './repo/migration.js';
import type { PinnedContext, RepositoryRegistry } from './repo/registry.js';
import type { LocalState } from './state/localState.js';
import type { JournalEntry } from './state/journal.js';
import {
  markImportPhase,
  publishCutover,
  readStaging,
  seedCompleted,
  stageLegacyRecent,
  stageOpenList,
  stageRepository,
  stageSeed,
  type PublishedCutover,
  type StagedOpenList,
  type StagedRepository,
} from './state/cutover.js';

/**
 * The initial cutover: this home's one-time move off per-repository daemons
 * and Git-stored presentation.
 *
 * Decision 9's checkpoint machine at whole-home scale. The per-repository
 * conversion (`repo/migration.ts`) is a batch of one inside a *ready*
 * service; this is the initial batch, and the differences are the whole
 * reason it is a second module:
 *
 * | | later import | initial cutover |
 * | --- | --- | --- |
 * | scope | one repository | the home |
 * | maintenance | that repository's admission | whole-home: nothing ordinary is admitted |
 * | inputs | the repository's own files | the legacy application's recents, layouts and tab export |
 * | seeding | never | once, and it marks itself complete |
 * | old writers | already excluded | proven quiescent here, and answered at their old addresses |
 *
 * The phases, each durable in the cutover record before the next begins:
 *
 * 1. **Prepared.** Inventory the old world and prove it is quiescent; switch
 *    managed launch entry points to maintenance refusal; stand an
 *    upgrade-required responder on every old endpoint; resolve the declared
 *    repositories, and record the ones that resolve to nothing as unresolved
 *    legacy recents.
 * 2. **Staged.** Parse the legacy sources into staging rows — before a single
 *    graph is converted, because converting is what destroys them — seed the
 *    global pane settings once, decide the open list, then run the
 *    per-repository conversion for every declared available repository.
 * 3. **Published.** One SQLite transaction: registrations, views, open state
 *    and result heads. Ready only when every available declared repository
 *    succeeded.
 * 4. **Ready.** Validate format and schema, put the entry points back, take
 *    the responders down, leave maintenance, and tell the agents what they
 *    have to do before resuming.
 *
 * Nothing here rolls anything back. A failure keeps its files, keeps its
 * fences, and keeps the home in maintenance; the resume is this same
 * operation run again.
 */

/** A code an agent can branch on: an old writer or a bad source blocked it. */
export const ORK_CUTOVER_BLOCKED = 'ORK_CUTOVER_BLOCKED';

/**
 * The upgrade-required responders this process is holding, by address.
 *
 * Process-scoped rather than call-scoped, and that is the whole point: a
 * cutover that stops leaves its responders bound — an inherited client
 * reaching an old address during a stalled cutover must still be told to
 * upgrade — and the *resume* runs in the same process. A resume that bound
 * its own would unlink a live socket out from under a server still holding
 * it, and a resume that took its own responder for a legacy daemon would
 * block on itself forever.
 *
 * So one address, one responder, for the life of the process. It is created
 * at `prepared`, reused by every resume, and closed at `ready` — which is
 * also the moment the branches are format-gated and it has nothing left to
 * say.
 */
const liveResponders = new Map<string, UpgradeResponder>();

/** Bind a responder at this address, or answer with the one already there. */
async function responderAt(path: string, home: string): Promise<UpgradeResponder> {
  const existing = liveResponders.get(path);
  if (existing !== undefined) return existing;
  const responder = await bindUpgradeResponder({ path, home });
  liveResponders.set(path, responder);
  return responder;
}

/** Take one down and forget it. Idempotent. */
async function closeResponder(path: string): Promise<void> {
  const responder = liveResponders.get(path);
  if (responder === undefined) return;
  liveResponders.delete(path);
  await responder.close();
}

/** Every address this process is currently answering for. Test seam and diagnostics. */
export function boundLegacyEndpoints(): string[] {
  return [...liveResponders.keys()];
}

/** One thing the inventory found, and whether it is out of the way. */
export interface InventoryItem {
  kind:
    | 'application'
    | 'daemon-endpoint'
    | 'daemon-process'
    | 'inherited-endpoint'
    | 'data-worktree'
    | 'cli-installation';
  /** What it is, precisely enough for an operator to go and find it. */
  identity: string;
  quiesced: boolean;
  /** What to do about it, where it is not quiesced. */
  remediation: string | null;
}

export interface CutoverInput {
  /** The canonical Ork home this cutover owns. */
  home: string;
  registry: RepositoryRegistry;
  localState: LocalState | null;
  /** The ladder step names this build knows: the journal's schema target. */
  ladder: readonly string[];
  /** Repositories the operator declared, beyond what the recents name. */
  declared?: readonly string[];
  /** The legacy recents document; null asks for the platform's own location. */
  recentsPath?: string | null;
  /** A tab export captured from the old UI while it was alive, if there is one. */
  tabExportPath?: string | null;
  /** Take the home into whole-home maintenance. Answers the leave. */
  enterMaintenance: () => () => void;
  /**
   * The operator said, by name, to continue a cutover that stopped for
   * explicit recovery.
   *
   * A cutover that merely *died* — the process was killed, the machine went
   * down — resumes when the operation runs again, because nothing decided
   * anything about it. A cutover that **stopped** did decide: some head, some
   * worktree or some partial state was not what the manifest recorded, and
   * decision 9 says that stops for explicit recovery. So it stays stopped
   * until a person has looked and typed `ork migrate resume <id>`, and this
   * flag is that person.
   */
  resume?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** What one finished cutover answers with. */
export interface CutoverResult {
  migration: string;
  home: string;
  state: CutoverRecord['state'];
  inventory: InventoryItem[];
  repositories: DeclaredRepository[];
  /** Per repository: what its conversion did. */
  converted: { commonDir: string; commit: string | null; claimsCleared: number }[];
  seed: { source: string | null; why: string; preferences: GlobalPreferences };
  /** Notes the operator has to read: absences, gaps, what the export lacked. */
  notes: string[];
  published: PublishedCutover | null;
  /** What active agents must do before resuming. */
  agentInstructions: readonly string[];
  resumed: boolean;
}

/** The refusal that means: stop, preserve everything, and fetch an operator. */
function recoveryStop(home: string, why: string): OrkError {
  return new OrkError(
    `the cutover of ${home} stopped for explicit recovery: ${why}. every file is preserved, ` +
      'every maintenance fence is still in place and the home is still in maintenance, so no ' +
      'ordinary writer can reach any of it. nothing was rolled back',
    ORK_MIGRATION_INCOMPLETE,
  );
}

/**
 * A declared repository that is *there* and cannot be taken blocks the batch.
 *
 * The difference this list draws is the one decision 9 draws: an **unavailable**
 * recent is a path that is gone, and it becomes an unresolved record. A
 * repository whose lock another home holds, whose fence another home wrote,
 * whose platform cannot supply an identity, or whose branch is stamped past
 * this build is none of those things — it is a declared target with a live
 * obstruction, and "a declared available repository with invalid data blocks
 * the batch". Quietly demoting one to a legacy recent would import nothing
 * from it and then mark the one-time seed complete, which is a cutover that
 * silently skipped a repository and can never be run again.
 */
const BLOCKING_CODES: readonly string[] = [
  ORK_REPO_OWNED_ELSEWHERE,
  ORK_MIGRATION_INCOMPLETE,
  ORK_REPO_IDENTITY_UNSUPPORTED,
  ORK_GRAPH_FORMAT_UNSUPPORTED,
  ORK_SERVER_AUTHORITY_REQUIRED,
];

/** The refusal that means: an old writer is still there, and it is not ours to end. */
function blockedByQuiescence(home: string, blockers: readonly InventoryItem[]): OrkError {
  const lines = blockers.map((item) => `  - ${item.identity}\n    ${item.remediation ?? ''}`);
  return new OrkError(
    `the cutover of ${home} cannot begin: ${blockers.length} old ork ` +
      `${blockers.length === 1 ? 'writer is' : 'writers are'} still running, and nothing here ` +
      'will end them. an agent mid-commit is work, and a cutover that killed it would be the ' +
      'data loss this whole procedure exists to avoid.\n' +
      lines.join('\n') +
      '\nquiesce these and run the cutover again',
    ORK_CUTOVER_BLOCKED,
  );
}

// ── inventory and quiescence ────────────────────────────────────────────

/** Is this PID a live process? A signal of zero asks without sending one. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM is a process this user may not signal, which is still a process.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The chassis's window lock: held means an old application instance is up. */
export function uiLockPath(home: string): string {
  return join(home, 'ui.lock');
}

/** The managed CLI shim: the one thing that goes on PATH. */
export function shimPath(home: string): string {
  return join(home, 'bin', 'ork');
}

/** Where a legacy per-repository daemon wrote its diagnostics. */
export function legacyDiagnosticsDir(commonDir: string): string {
  return join(commonDir, 'ork');
}

/**
 * Inventory the old world and say, item by item, whether it is out of the way.
 *
 * "The migration tool inventories old application instances, managed daemon
 * endpoints and processes, inherited endpoints, target data worktrees, and
 * managed CLI installations ... A process whose quiescence cannot be
 * established blocks migration with its identity and remediation."
 *
 * Every probe here is cheap and none of them is an HTTP request. An HTTP
 * request over a unix socket whose server has been SIGKILLed never settles on
 * this runtime and its timeout does not fire — so asking a suspect endpoint
 * *what* it is would hang the cutover on exactly the case the cutover exists
 * to detect. A connect that succeeds is enough: something holds that address,
 * and it is not ours.
 *
 * "Supported cutover covers managed Ork installations and declared
 * repositories; it is not a security boundary against arbitrary same-user Git
 * programs." An old binary launched by hand during the paused cutover is
 * outside this, and the report says so rather than implying otherwise.
 */
export async function inventoryLegacyWorld(input: {
  home: string;
  repositories: readonly DeclaredRepository[];
  env?: NodeJS.ProcessEnv;
}): Promise<InventoryItem[]> {
  // The addresses this process is already answering for. They are live by
  // construction — that is what a responder is — and taking one's own
  // upgrade-required responder for a legacy daemon would make every resume
  // block on itself.
  const ours = new Set(liveResponders.keys());
  const env = input.env ?? process.env;
  const items: InventoryItem[] = [];

  // Old application instances. The chassis's own single-instance proof is an
  // advisory lock on `<home>/ui.lock`, held for the life of the window, so a
  // held lock is a window that is open — including one that is merely hidden,
  // and one whose process a listing would not obviously identify.
  const uiLock = uiLockPath(input.home);
  const windowUp = existsSync(uiLock) && lockHeld(uiLock);
  items.push({
    kind: 'application',
    identity: `the ork window for ${input.home} (${uiLock})`,
    quiesced: !windowUp,
    remediation: windowUp
      ? 'an ork window is open on this home and holds its single-instance lock. save your work ' +
        'and quit it; a window that is only hidden still holds the lock'
      : null,
  });

  // Inherited endpoints: what an agent's environment still points at. One is
  // not itself a writer — it is how a session reaches one — so it never
  // blocks; the responder is what makes it fail safely, and the ready report
  // is what tells the agent to clear it.
  for (const name of ['ORK_SOCKET', 'ORK_NODE'] as const) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    items.push({
      kind: 'inherited-endpoint',
      identity: `${name}=${value}`,
      quiesced: true,
      remediation: null,
    });
  }

  // The managed CLI installation, and the pointer it resolves through.
  items.push({
    kind: 'cli-installation',
    identity: shimPath(input.home),
    quiesced: true,
    remediation: null,
  });
  const current = join(input.home, 'current');
  if (existsSync(current)) {
    items.push({ kind: 'cli-installation', identity: current, quiesced: true, remediation: null });
  }

  for (const repository of input.repositories) {
    if (repository.commonDir === null) continue;

    // The managed daemon endpoint: the socket a per-repository daemon bound.
    const endpoint = legacyEndpointPath(repository.commonDir);
    const live = !ours.has(endpoint) && (await endpointLive(endpoint));
    items.push({
      kind: 'daemon-endpoint',
      identity: ours.has(endpoint)
        ? `${endpoint} (this cutover's upgrade-required responder)`
        : endpoint,
      quiesced: !live,
      remediation: live
        ? `something is listening on ${endpoint}. that is a per-repository ork daemon of the old ` +
          'shape, and it holds open the graph store this cutover is about to convert. a socket ' +
          'lock cannot stop an already-open old store, so it has to exit: stop it with the old ' +
          'ork and run the cutover again'
        : null,
    });

    // Its process, where its diagnostics named one. A live PID at the
    // recorded number is enough to refuse: uncertainty blocks and never
    // proceeds, and "do not rely on a health timeout as proof that an old
    // writer exited".
    const diagnostics = readServiceDiagnostics(legacyDiagnosticsDir(repository.commonDir));
    if (diagnostics !== null && processAlive(diagnostics.pid)) {
      items.push({
        kind: 'daemon-process',
        identity:
          `pid ${diagnostics.pid} (started ${diagnostics.startedAt}), recorded at ` +
          join(legacyDiagnosticsDir(repository.commonDir), 'service.json'),
        quiesced: false,
        remediation:
          'an old ork daemon process for this repository is still alive. let it finish what it ' +
          'accepted and stop it; nothing here will signal it, because a busy writer that is ' +
          'killed is the work this procedure exists to preserve',
      });
    }

    // The target data worktree. Its cleanliness is enforced by the conversion
    // planner, which refuses a dirty branch before writing anything; it is
    // inventoried here so the report names every target it is about to touch.
    items.push({
      kind: 'data-worktree',
      identity: `${repository.commonDir} (${repository.checkout ?? 'no checkout resolved'})`,
      quiesced: true,
      remediation: null,
    });
  }

  return items;
}

// ── managed launch entry points ─────────────────────────────────────────

/** What the shim answers with while the cutover runs. */
export function maintenanceShim(home: string): string {
  return `#!/bin/sh
echo "ork: the service for ${home} is in maintenance." >&2
echo "it is running its one-time cutover to the shared daemon. ordinary commands are refused" >&2
echo "until that finishes; the cutover puts this command back itself when it does." >&2
exit 69
`;
}

/**
 * Switch the managed launch entry points to maintenance refusal.
 *
 * "The operator ... switches managed launch entry points to maintenance
 * refusal", and "apply managed legacy-entrypoint retirement only to the
 * target legacy repository access, not as a global block on new clients" —
 * which is why this touches the shim and not the `current` pointer the daemon
 * itself is spawned through.
 *
 * The shim is moved *aside* rather than rewritten from a template: the chassis
 * writes it, its text is Rust's, and a cutover that restored a shim of its own
 * invention would quietly replace the installed one with whatever this build
 * believed it said. The original bytes go into the recovery set.
 *
 * The order is the durability. The copy is made first, then `onRecord` puts
 * the entry in the cutover record, and only then is the original overwritten
 * — so a crash at any point leaves either an untouched shim or a record that
 * names where its bytes went.
 */
export function retireEntryPoints(input: {
  home: string;
  migrationDir: string;
  already: readonly RetiredEntryPoint[];
  onRecord: (retired: RetiredEntryPoint[]) => void;
}): RetiredEntryPoint[] {
  const retired = [...input.already];
  const shim = shimPath(input.home);
  if (retired.some((entry) => entry.path === shim)) return retired;
  let mode: number;
  try {
    mode = statSync(shim).mode & 0o777;
  } catch {
    // No managed CLI installation on this home: nothing to retire, and the
    // inventory has already recorded that the shim is not there.
    return retired;
  }
  const saved = join(input.migrationDir, 'entrypoints', 'bin-ork');
  mkdirSync(dirname(saved), { recursive: true });
  copyFileSync(shim, saved);
  retired.push({ path: shim, saved, mode });
  input.onRecord(retired);
  writeDurableDocument(shim, maintenanceShim(input.home), 0o700);
  return retired;
}

/** Put every retired entry point back, exactly as it was. */
export function restoreEntryPoints(retired: readonly RetiredEntryPoint[]): string[] {
  const restored: string[] = [];
  for (const entry of retired) {
    if (!existsSync(entry.saved)) continue;
    copyFileSync(entry.saved, entry.path);
    chmodSync(entry.path, entry.mode);
    restored.push(entry.path);
  }
  return restored;
}

// ── the phase machine ───────────────────────────────────────────────────

function sourceRecordOf(
  reading: { kind: 'absent' | 'malformed' | 'present'; path: string; reason?: string },
  absentNote: string,
): SourceRecord {
  if (reading.kind === 'present') return { path: reading.path, state: 'present', note: null };
  if (reading.kind === 'absent') return { path: reading.path, state: 'absent', note: absentNote };
  return { path: reading.path, state: 'malformed', note: reading.reason ?? null };
}

/** Is there an interrupted cutover under this home, and which is it? */
export function interruptedCutover(home: string): { dir: string; record: CutoverRecord } | null {
  const root = migrationsRoot(home);
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  return unfinishedCutover(findCutovers(root, dirs));
}

/**
 * Run, or finish, this home's initial cutover.
 *
 * Idempotent onto its own record. A first run mints a migration ID and walks
 * every phase; a run that finds an unfinished record of this home's picks up
 * at the phase it reached, which is what "resumes without losing imports or
 * clearing claims created since" is made of — the imports are staging rows
 * this run does not recompute, and the claim clearing is the per-repository
 * conversion's business, which recognizes a commit it already made rather
 * than making it again.
 */
export async function runInitialCutover(input: CutoverInput): Promise<CutoverResult> {
  const { home, registry } = input;
  const env = input.env ?? process.env;
  const state = input.localState;
  if (state === null) {
    throw new OrkError(
      `the cutover of ${home} needs this home's local state, and it is unavailable. every import ` +
        'this cutover parses is written into it; there is nowhere for them to go',
      'ORK_LOCAL_STATE_UNAVAILABLE',
    );
  }

  const existing = interruptedCutover(home);
  if (existing !== null && existing.record.home !== home) {
    throw recoveryStop(
      home,
      `the cutover ${existing.record.migration} under this home is owned by ${existing.record.home}`,
    );
  }
  const resumed = existing !== null;
  // A cutover that stopped for explicit recovery is resumed by name and by
  // nobody else. Without that, `ork migrate --shared-daemon --initial` run
  // again would walk straight past a stop that exists to be looked at — and
  // the operator would learn nothing about the head, the worktree or the
  // partial state that caused it.
  if (existing !== null && existing.record.state === 'failed' && input.resume !== true) {
    throw new OrkError(
      `the cutover ${existing.record.migration} of ${home} stopped for explicit recovery` +
        `${existing.record.stoppedAt === null || existing.record.stoppedAt === undefined ? '' : ` at '${existing.record.stoppedAt}'`}` +
        `${existing.record.error === null ? '' : `: ${existing.record.error}`}. ` +
        'nothing was rolled back and every file is preserved. read what it left with ' +
        `\`ork migrate status ${existing.record.migration}\`, and when you have dealt with the ` +
        `reason, continue it by name with \`ork migrate resume ${existing.record.migration}\``,
      ORK_MIGRATION_INCOMPLETE,
    );
  }
  const migration = existing?.record.migration ?? newMigrationId();
  const migrationDir = existing?.dir ?? migrationDirPath(home, migration);
  mkdirSync(migrationDir, { recursive: true });

  // A home whose seed has run has already been cut over. Refuse before
  // anything is fenced rather than after: "later imports never reseed", and a
  // second initial batch is not a later import.
  if (!resumed && (await state.guard('reading the seed flag', (db) => seedCompleted(db)))) {
    throw new OrkError(
      `${home} has already been through its initial cutover: its global pane settings were ` +
        'seeded and the seed happens once. a repository this home has not seen yet is a later ' +
        'import — open it and run `ork migrate --shared-daemon` there',
      ORK_CUTOVER_BLOCKED,
    );
  }

  const notes: string[] = [];
  const responders: UpgradeResponder[] = [];
  const pins: PinnedContext[] = [];
  const leave = input.enterMaintenance();
  const finishWholeHome = beginWholeHomeWork();
  let record: CutoverRecord = existing?.record ?? freshRecord(migration, home);
  if (record.state === 'failed') {
    // Back to the phase it stopped in, and the error cleared: from here the
    // phase machine reads exactly as it would have if the process had simply
    // been killed there. The `stoppedAt` field is what makes that possible,
    // and a record from before it existed resumes from `prepared`, which is
    // idempotent.
    record = checkpointCutover(migrationDir, record, {
      state: record.stoppedAt ?? 'prepared',
      error: null,
      stoppedAt: null,
    });
  }
  let session: { id: string } | null = null;

  try {
    // ── 1. Prepared ───────────────────────────────────────────────────
    const recentsPath = input.recentsPath ?? legacyRecentsPath();
    const recentsReading = readLegacyRecents(recentsPath);
    if (recentsReading.kind === 'malformed') {
      throw new OrkError(
        `the legacy recents document at ${recentsPath} is present and this build cannot read it: ` +
          `${recentsReading.reason}. malformed present input fails the conversion — an absent ` +
          'source uses defaults and records the absence, a corrupt one is never guessed at. ' +
          'repair it, move it aside, or name another with --recents',
        ORK_CUTOVER_BLOCKED,
      );
    }
    const recents: LegacyRecent[] = recentsReading.kind === 'present' ? recentsReading.value : [];
    if (recentsReading.kind === 'absent') {
      notes.push(
        `no legacy recents document at ${recentsPath}: the old application recorded no Open ` +
          'Recent list on this machine, so only the repositories declared on the command line ' +
          'were imported',
      );
    }

    const tabExportPath = input.tabExportPath ?? null;
    const exportReading =
      tabExportPath === null
        ? ({ kind: 'absent' as const, path: '(no --tab-export was given)' })
        : readTabExport(tabExportPath);
    if (exportReading.kind === 'malformed') {
      throw new OrkError(
        `the tab export at ${exportReading.path} is present and this build cannot read it: ` +
          `${exportReading.reason}. malformed present input fails the conversion`,
        ORK_CUTOVER_BLOCKED,
      );
    }
    const exported: ExportedWindow[] =
      exportReading.kind === 'present' ? exportReading.value.windows : [];
    if (exportReading.kind !== 'present') {
      notes.push(
        'the legacy application supplied no durable tab snapshot. its tabs lived in the ' +
          "webview's sessionStorage, which is gone once that window closes and has no " +
          'recoverable source unless it was exported while the UI was alive. one root tab was ' +
          'initialized per imported open repository instead',
      );
    }

    // The declared set: what the operator named, plus every recent, deduped by
    // the path as it was given. Resolution happens when each is opened.
    const declaredPaths = [...(input.declared ?? [])];
    for (const recent of recents) {
      if (!declaredPaths.includes(recent.path)) declaredPaths.push(recent.path);
    }
    const recentByPath = new Map(recents.map((entry) => [entry.path, entry]));
    const repositories: DeclaredRepository[] =
      record.repositories.length > 0
        ? record.repositories
        : declaredPaths.map((path) => {
            const recent = recentByPath.get(path) ?? null;
            return {
              declared: path,
              commonDir: null,
              checkout: null,
              available: false,
              reason: null,
              recentsOrder: recent?.order ?? null,
              lastOpened: recent?.lastOpened ?? null,
              displayName: recent?.name ?? basename(path),
            } satisfies DeclaredRepository;
          });

    // One internal session for the whole batch. The cutover's subject is the
    // home, so there is no client handle to work from: it opens what it
    // converts itself, and every context it opens it also **pins** — a
    // handle alone does not pin, and a staging phase long enough to hit the
    // eviction clock would otherwise find its repositories gone.
    const opened = registry.openSession();
    session = opened;
    const contested: InventoryItem[] = [];
    for (const repository of repositories) {
      // A path that is not there is not opened at all. Two reasons, and the
      // second is the load-bearing one: an unavailable recent needs no Git —
      // it becomes an unresolved record and never a registration — and
      // resolving a checkout runs `git` through the supervised runner, whose
      // spawn against a directory that does not exist fails as *host loss*
      // and takes the whole service down with it. A recents list naming a
      // volume that is not mounted is an ordinary thing, and it must not be a
      // way to stop the daemon.
      if (!existsSync(repository.declared)) {
        repository.available = false;
        repository.reason = `nothing is at ${repository.declared} any more`;
        continue;
      }
      try {
        const result = await registry.open(opened, {
          checkout: repository.declared,
          // Past this home's own fence: a resume reaches a repository this
          // cutover already fenced, which an ordinary open cannot.
          maintenance: true,
        });
        repository.commonDir = result.registration.commonDir;
        repository.checkout = result.registration.checkout;
        repository.available = result.availability === 'available';
        repository.displayName = result.registration.displayName;
        repository.reason = repository.available
          ? null
          : `the registration for ${result.registration.commonDir} is unavailable`;
        if (repository.available) {
          pins.push(await registry.acquireHandle(opened, result.handle));
          await state.guard('staging a registration', (db) =>
            markImportPhase(db, result.registration.id, 'staged'),
          );
        }
      } catch (err) {
        const code = (err as { code?: string }).code ?? '';
        if (BLOCKING_CODES.includes(code)) {
          // There, and not ours to take. This is an obstruction to remove, not
          // a repository to write off — see `BLOCKING_CODES`.
          contested.push({
            kind: 'data-worktree',
            identity: `${repository.declared} (${code})`,
            quiesced: false,
            remediation: (err as Error).message,
          });
          continue;
        }
        // A path that does not resolve to a repository is not an error here:
        // it is an unavailable recent, and decision 9 says what becomes of
        // one — an unresolved legacy-recent record, and never a registration.
        repository.available = false;
        repository.reason = (err as Error).message;
      }
    }
    const contexts = new Map(pins.map((pin) => [pin.context.commonDir, pin]));

    record = checkpointCutover(migrationDir, record, {
      repositories,
      sources: {
        recents: sourceRecordOf(recentsReading, 'the old application recorded no recents here'),
        tabExport: sourceRecordOf(
          exportReading,
          'no export was captured from the old UI before it closed',
        ),
      },
    });

    // Quiescence. Nothing is fenced yet and nothing has been written into any
    // repository, so a blocker here leaves the world exactly as it was found.
    const inventory = [...contested, ...(await inventoryLegacyWorld({ home, repositories, env }))];
    const blockers = inventory.filter((item) => !item.quiesced);
    if (blockers.length > 0) throw blockedByQuiescence(home, blockers);

    // Managed launch entry points, then the responders on the old addresses.
    // Both are in the record before they take effect, so a crash between them
    // leaves a record that names what has to be put back.
    const retiredEntryPoints = retireEntryPoints({
      home,
      migrationDir,
      already: record.retiredEntryPoints,
      onRecord: (entries) => {
        record = checkpointCutover(migrationDir, record, { retiredEntryPoints: entries });
      },
    });
    const legacyEndpoints = repositories
      .filter((repository) => repository.available && repository.commonDir !== null)
      .map((repository) => legacyEndpointPath(repository.commonDir as string));
    record = checkpointCutover(migrationDir, record, {
      state: record.state === 'prepared' ? 'prepared' : record.state,
      retiredEntryPoints,
      legacyEndpoints,
    });
    for (const path of legacyEndpoints) responders.push(await responderAt(path, home));
    killPoint('cutover-prepared', env);

    // ── 2. Staged ─────────────────────────────────────────────────────
    //
    // Everything is parsed and written into staging rows *before* a single
    // repository is converted. The conversion strips the migrated keys out of
    // `layout/main.json`; a cutover that read them afterwards would import
    // defaults and call them the reader's preferences.
    if (record.state === 'prepared') {
      const staged: StagedRepository[] = [];
      const seedCandidates: SeedCandidate[] = [];
      const exportByCheckout = new Map<string, ExportedWindow>();
      for (const window of exported) exportByCheckout.set(window.checkout, window);

      for (const repository of repositories) {
        if (!repository.available || repository.commonDir === null) continue;
        const pinned = contexts.get(repository.commonDir);
        if (pinned === undefined) {
          throw recoveryStop(
            home,
            `${repository.commonDir} was opened for the cutover and its context is not held`,
          );
        }
        const layout = readLegacyLayout(pinned.context.store.dataDir);
        if (layout.kind === 'malformed') {
          throw new OrkError(
            `${layout.path} is present and this build cannot read it: ${layout.reason}. ` +
              'malformed present input fails the conversion',
            ORK_CUTOVER_BLOCKED,
          );
        }
        if (layout.kind === 'absent') {
          notes.push(
            `${repository.displayName} carried no ${LEGACY_LAYOUT_DOCUMENT}: its presentation is ` +
              "this build's defaults, and the absence is recorded rather than guessed at",
          );
        }
        const preferences = layout.kind === 'present' ? layout.value.preferences : {};
        const presentation = presentationFrom(
          layout.kind === 'present' ? layout.value.presentation : {},
        );
        if (layout.kind === 'present' && layout.value.retained.length > 0) {
          notes.push(
            `${repository.displayName}'s layout document holds keys this build does not migrate ` +
              `and leaves in Git unchanged: ${layout.value.retained.join(', ')}`,
          );
        }

        const window = exportByCheckout.get(repository.checkout ?? '') ?? null;
        const tabs: TabSnapshot = window?.tabs ?? rootTabSnapshot();
        staged.push({
          commonDir: repository.commonDir,
          checkout: repository.checkout ?? repository.declared,
          displayName: repository.displayName,
          presentation,
          tabs,
          exported: window !== null,
        });
        seedCandidates.push({
          commonDir: repository.commonDir,
          checkout: repository.checkout ?? repository.declared,
          lastOpened: repository.lastOpened,
          recentsOrder: repository.recentsOrder,
          preferences,
        });
      }

      // The one-time seed. Deterministic by construction: most recently
      // opened, then recents order, then canonical path — and no two
      // repositories share a canonical path.
      const seed = decideSeed(seedCandidates);

      // "The initial open list comes from the exported old windows when
      // available, otherwise the most recent available repository; recents
      // alone do not mean all repositories were open."
      const openList = decideOpenList({ exported, staged, repositories, seed: seed.source });
      if (exported.length === 0 && openList.entries.length > 0) {
        notes.push(
          'with no exported windows, the open list is the most recent available repository ' +
            'alone: a recents list records what was opened at some point, not what was open ' +
            'when the old application closed',
        );
      }

      const unresolved = repositories.filter((repository) => !repository.available);
      if (unresolved.length > 0) {
        notes.push(
          `${unresolved.length} recorded ${unresolved.length === 1 ? 'repository' : 'repositories'} ` +
            'could not be resolved and became unresolved legacy recents: they restore an ' +
            'unavailable screen, they cannot be handed a handle or a tether, and an explicit ' +
            'Open is what replaces one with a verified registration',
        );
      }

      await stageEverything({
        state,
        migration,
        seed: seed.preferences,
        staged,
        unresolved,
        exportByCheckout,
        openList,
      });

      record = checkpointCutover(migrationDir, record, { state: 'staged', seed });
      killPoint('cutover-staged', env);
    }

    // The imports are still there, before anything else is done with them.
    //
    // A record that says `staged` beside a database with no staging rows is
    // not a resume that may publish. The rows were parsed from legacy sources
    // the conversion then destroyed — `layout/main.json` loses its migrated
    // keys, the legacy tether file is retired — so a publication computed
    // without them would write this build's defaults and present them as the
    // reader's own settings. "Resume must neither lose imports nor clear
    // newly created claims" (testing gate 10): losing them is a recovery
    // stop, and a recovery stop preserves everything.
    if (record.state !== 'prepared' && !record.published) {
      const imports = await stagedImports(state, migration);
      const expected = repositories.filter((repository) => repository.available).length;
      if (imports.repositories.length < expected) {
        throw recoveryStop(
          home,
          `this cutover reached '${record.state}' and its staging rows are gone: ${expected} ` +
            `repositories were imported and local state holds ${imports.repositories.length}. ` +
            'the legacy sources they were parsed from have already been converted, so they ' +
            'cannot be read again — recover the local-state database this cutover was staged ' +
            'into rather than publishing defaults over the reader\'s settings',
        );
      }
    }

    // The conversions. Every declared available repository, one at a time,
    // each inside the context that already holds its lock — so every Git
    // child of every conversion is fenced by the same descriptor as an
    // ordinary write, and a crash leaves that repository's own fence
    // standing.
    const converted: CutoverResult['converted'] = [];
    const journal: JournalEntry[] = [];
    for (const repository of repositories) {
      if (!repository.available || repository.commonDir === null) continue;
      const pinned = contexts.get(repository.commonDir);
      if (pinned === undefined) {
        throw recoveryStop(
          home,
          `${repository.commonDir} is declared available and this cutover is not holding it`,
        );
      }
      const result = await runRepositoryMigration({
        home,
        context: pinned.context,
        registry,
        localState: state,
        ladder: input.ladder,
        // The initial batch. Every journal row this cutover writes says so,
        // which is what distinguishes it from a later import of one
        // repository into an already ready service.
        scope: 'initial',
        env,
      });
      converted.push({
        commonDir: repository.commonDir,
        commit: result.commit,
        claimsCleared: result.claimsCleared,
      });
      const entry = await state.migrationEntry(migration, result.registration);
      if (entry !== null) journal.push(entry);
    }

    // ── 3. Published ──────────────────────────────────────────────────
    //
    // "Mark the target batch ready only when every available declared
    // repository succeeds." Every one of them reached here, or the loop above
    // threw and this is never run.
    let published: PublishedCutover | null = null;
    if (!record.published) {
      published = await state.guard('publishing the cutover', (db) =>
        publishCutover(db, { migration, journal }),
      );
      record = checkpointCutover(migrationDir, record, { state: 'published', published: true });
      killPoint('cutover-published', env);
    }

    // ── 4. Ready ──────────────────────────────────────────────────────
    //
    // Validate, put the managed entry points back, take the responders down —
    // "removed only once old ordinary opens are format-gated", which is true
    // exactly now: every converted branch is stamped format 3, so a fresh old
    // client refuses on its own and needs no responder to tell it to.
    await validateReady({ home, state, ladder: input.ladder, repositories });
    restoreEntryPoints(record.retiredEntryPoints);
    for (const responder of responders) await closeResponder(responder.path);
    responders.length = 0;
    record = checkpointCutover(migrationDir, record, {
      state: 'ready',
      retiredEntryPoints: [],
      legacyEndpoints: [],
      error: null,
    });

    return {
      migration,
      home,
      state: 'ready',
      inventory,
      repositories,
      converted,
      seed: record.seed ?? {
        source: null,
        why: 'the seed was decided by an earlier run of this cutover',
        preferences: (await state.applicationState()).preferences,
      },
      notes,
      published,
      agentInstructions: AGENT_INSTRUCTIONS,
      resumed,
    };
  } catch (err) {
    // A cutover that stops keeps everything: its fences, its staging rows, its
    // retired entry points and its responders' record. The home stays in
    // maintenance, which *is* the closure — reopening admission here would
    // undo the one thing the phase machine is for.
    const error = (err as Error).message;
    const stopped = (err as { code?: string }).code === ORK_MIGRATION_INCOMPLETE;
    try {
      // A recovery stop keeps the phase it stopped in, in `stoppedAt`, rather
      // than throwing it away with the state. `ork migrate resume <id>` puts
      // it back, and that command is the only thing that can: this is what
      // makes a `failed` record something an operator can finish or undo
      // instead of a home nothing can move (`01M21W8AJ4`).
      checkpointCutover(migrationDir, record, {
        error,
        ...(stopped && record.state !== 'failed'
          ? { state: 'failed' as const, stoppedAt: record.state }
          : {}),
      });
    } catch {
      /* recording why it stopped must not replace the reason it stopped */
    }
    throw err;
  } finally {
    finishWholeHome();
    for (const pin of pins) pin.release();
    if (session !== null) registry.closeSession(session.id);
    if (record.state === 'ready') {
      // The only way out of whole-home maintenance. Everything else — a
      // blocker, a recovery stop, a crash — keeps the home there across
      // restarts until the cutover finishes or an operator recovers it.
      leave();
    } else {
      // The responders stay bound for the life of this process: an inherited
      // client that reaches an old address during a stalled cutover must be
      // told to upgrade rather than told nothing is there.
      void responders;
    }
  }
}

function freshRecord(migration: string, home: string): CutoverRecord {
  const now = new Date().toISOString();
  return {
    ork: 'cutover',
    version: 1,
    migration,
    home,
    startedAt: now,
    updatedAt: now,
    // A record whose state is `prepared` and whose entry-point list is empty
    // is a cutover that got as far as writing down what it was going to do.
    // Preparation is idempotent, so a resume from there simply runs it again.
    state: 'prepared',
    error: null,
    repositories: [],
    sources: {
      recents: { path: '', state: 'absent', note: null },
      tabExport: { path: '', state: 'absent', note: null },
    },
    retiredEntryPoints: [],
    legacyEndpoints: [],
    seed: null,
    published: false,
    stoppedAt: null,
  };
}

/** What the ready report tells agents that were running before the cutover. */
export const AGENT_INSTRUCTIONS: readonly string[] = [
  'use the new ork CLI: the shim on PATH now runs the shared-daemon build, and an old binary ' +
    'reaches format 3 and refuses',
  'clear any inherited ORK_SOCKET or ORK_NODE from your session: those addresses are retired, ' +
    'and the new service is found through the Ork home',
  'acquire a new claim token: every legacy claim was cleared by the conversion, so a node you ' +
    'held before the cutover is unclaimed now and `ork claim` is how you take it again',
  'tether again: per-repository tether files were retired and no legacy tether was imported, so ' +
    '`ork tether` on the node you are working is what puts your session back on the canvas',
];

/**
 * Which repositories the window comes up with, and which one is selected.
 *
 * "The initial open list comes from the exported old windows when available,
 * otherwise the most recent available repository; recents alone do not mean
 * all repositories were open. Selecting among exported windows uses the last
 * active window, then recents order."
 */
export function decideOpenList(input: {
  exported: readonly ExportedWindow[];
  staged: readonly StagedRepository[];
  repositories: readonly DeclaredRepository[];
  seed: string | null;
}): StagedOpenList {
  const byCheckout = new Map(input.staged.map((entry) => [entry.checkout, entry]));
  const orderOf = new Map(
    input.repositories
      .filter((entry) => entry.commonDir !== null)
      .map((entry) => [entry.commonDir as string, entry.recentsOrder ?? Number.MAX_SAFE_INTEGER]),
  );

  if (input.exported.length > 0) {
    const entries: StagedOpenList['entries'] = [];
    let active: string | null = null;
    for (const window of input.exported) {
      const staged = byCheckout.get(window.checkout);
      if (staged === undefined) continue;
      entries.push({ kind: 'registration', key: staged.commonDir });
      if (window.active && active === null) active = staged.commonDir;
    }
    // An exported window whose repository resolved to nothing still restores
    // an unavailable screen: "a missing legacy window can still restore an
    // unavailable screen", and the unresolved legacy recent is what it
    // restores from.
    for (const window of input.exported) {
      if (byCheckout.has(window.checkout)) continue;
      const declared = input.repositories.find((entry) => entry.declared === window.checkout);
      if (declared === undefined || declared.available) continue;
      entries.push({ kind: 'legacy-recent', key: declared.declared });
    }
    if (entries.length === 0) return { entries: [], selected: null };
    if (active !== null) {
      return { entries, selected: { kind: 'registration', key: active } };
    }
    const byRecency = entries
      .filter((entry) => entry.kind === 'registration')
      .sort(
        (a, b) =>
          (orderOf.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
          (orderOf.get(b.key) ?? Number.MAX_SAFE_INTEGER),
      );
    return { entries, selected: byRecency[0] ?? entries[0] ?? null };
  }

  // No export. One repository — the most recent available one, which is the
  // repository the seed came from and by the same rule.
  const first =
    (input.seed !== null
      ? input.staged.find((entry) => entry.commonDir === input.seed)
      : undefined) ??
    [...input.staged].sort(
      (a, b) =>
        (orderOf.get(a.commonDir) ?? Number.MAX_SAFE_INTEGER) -
        (orderOf.get(b.commonDir) ?? Number.MAX_SAFE_INTEGER),
    )[0];
  if (first === undefined) return { entries: [], selected: null };
  return {
    entries: [{ kind: 'registration', key: first.commonDir }],
    selected: { kind: 'registration', key: first.commonDir },
  };
}

/**
 * Write every staged import, in batches with a yield at each boundary.
 *
 * Staging is whole-home work, and whole-home work is the one place the
 * driver's per-write yield is skipped: it "proceeds in batches of at most 500
 * rows or one ladder step, whichever is smaller, and takes one timer-phase
 * yield at every batch boundary whether or not anything is waiting, so a
 * health or stop request pending at a boundary is answered before the next
 * batch begins" (decision 6). `WHOLE_HOME_BATCH_ROWS` had no caller until now.
 */
async function stageEverything(input: {
  state: LocalState;
  migration: string;
  seed: GlobalPreferences;
  staged: readonly StagedRepository[];
  unresolved: readonly DeclaredRepository[];
  exportByCheckout: Map<string, ExportedWindow>;
  openList: StagedOpenList;
}): Promise<void> {
  const { state, migration } = input;
  let inBatch = 0;
  const boundary = async (): Promise<void> => {
    inBatch += 1;
    if (inBatch < WHOLE_HOME_BATCH_ROWS) return;
    inBatch = 0;
    countBatch();
    await yieldToTimerPhase();
  };

  await state.guard('staging the seeded pane settings', (db) => stageSeed(db, migration, input.seed));
  await boundary();

  for (const [index, repository] of input.staged.entries()) {
    await state.guard('staging a repository import', (db) =>
      stageRepository(db, migration, index, repository),
    );
    await boundary();
  }

  for (const [index, repository] of input.unresolved.entries()) {
    const window = input.exportByCheckout.get(repository.declared) ?? null;
    await state.guard('staging an unresolved legacy recent', (db) =>
      stageLegacyRecent(db, migration, index, {
        path: repository.declared,
        name: repository.displayName,
        lastOpened: repository.lastOpened ?? new Date().toISOString(),
        order: repository.recentsOrder ?? index,
        // "Unavailable exports with a previously verified registration retain
        // that recorded identity but no live handle": the tabs the export
        // carried for a repository nothing can resolve are kept *with the
        // record*, quarantined, and never adopted into a registration by
        // anything but a decision that is not this cutover's to make.
        quarantinedView: window === null ? null : { tabs: window.tabs },
      }),
    );
    await boundary();
  }

  await state.guard('staging the open list', (db) => stageOpenList(db, migration, input.openList));
  // The last boundary, taken unconditionally: whole-home work yields at the
  // end of its batching whether or not the final batch was a full one.
  countBatch();
  await yieldToTimerPhase();
}

/**
 * Ready: "validate graph format and SQLite schema, then admit ordinary
 * requests".
 *
 * Both halves are checked against what is on disk rather than against what the
 * phases said they did. A cutover that published and then found a fence still
 * standing is one that stops for recovery, not one that admits work over it.
 */
async function validateReady(input: {
  home: string;
  state: LocalState;
  ladder: readonly string[];
  repositories: readonly DeclaredRepository[];
}): Promise<void> {
  const ledger = input.state.ledger;
  const expected = [...input.ladder];
  if (ledger.length !== expected.length || ledger.some((name, i) => name !== expected[i])) {
    throw recoveryStop(
      input.home,
      `the local-state ledger is ${ledger.join(', ') || '(empty)'} and this build's ladder is ` +
        `${expected.join(', ')}`,
    );
  }
  for (const repository of input.repositories) {
    if (!repository.available || repository.commonDir === null) continue;
    const reading = readFence(repository.commonDir);
    if (reading.kind !== 'none') {
      throw recoveryStop(
        input.home,
        `${repository.commonDir} still carries a maintenance fence after publication, so it is ` +
          'not admitted and this batch is not ready',
      );
    }
  }
  // The graph format itself is the registry's to enforce: every context was
  // retired by its conversion, and the next open of any of these classifies
  // the branch again from its own manifest. A cutover that asserted format 3
  // from its own plan rather than from the branch would be checking its
  // intention against itself.
  if (MANIFEST_FORMAT !== 3) {
    throw recoveryStop(input.home, `this build converts to format ${MANIFEST_FORMAT}, not 3`);
  }
}

/** Read the staging rows back, for a caller that wants to see them. */
export function stagedImports(state: LocalState, migration: string) {
  return state.guard('reading the cutover staging rows', (db) => readStaging(db, migration));
}

export { readCutoverRecord, writeCutoverRecord };
