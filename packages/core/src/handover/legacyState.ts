import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalJson } from '../remote/canonical.js';
import { homeLockPath, localStatePath, migrationsRoot } from '../service.js';
import { acquirePermanentLock, lockHeld } from '../supervised/lock.js';
import { OrkError } from '../types.js';
import {
  readOpenEntry,
  readPreferences,
  readPresentation,
  readSnapshot,
  type GlobalPreferences,
  type GraphPresentation,
  type OpenEntry,
  type TabSnapshot,
} from '../viewState.js';

/**
 * A consistent read of a stopped legacy daemon's device state (specification
 * `01M44SZ5ZZ` §8: "Before daemon retirement, perform a one-time versioned
 * device-state conversion from a consistent stopped-daemon state read …
 * Keep the old database recoverable").
 *
 * **Stopped.** The read holds the home's election lock (`service.lock`) for
 * its whole duration, so no daemon is running and none can be elected while
 * it reads; a held lock refuses. An open desktop window (`ui.lock`) refuses
 * too — its in-memory drafts have not been flushed, and it could elect a
 * daemon the moment the lock is let go. An unfinished local-state migration
 * record refuses: the database is mid-change.
 *
 * **Consistent and untouched.** The database is never opened in place. Its
 * main file and any WAL are copied into a private scratch directory under the
 * lock, the copy is opened, checked (`integrity_check`, the exact supported
 * schema ledger) and read in one transaction. The original's bytes are hashed
 * before the copy and again after the read: a difference refuses, because the
 * conversion would no longer describe a stopped state. Nothing is written to
 * the original, its WAL or its directory, ever — it stays where it is as the
 * recoverable source.
 *
 * **Validated, never reset.** Preferences are read with the same tolerant
 * reader the daemon uses (missing fields take defaults); open entries, tab
 * snapshots and presentations with the core validators. Anything the
 * validators refuse is kept, verbatim, as refused input in the snapshot — so
 * the conversion can preserve it as unavailable historical state rather than
 * dropping it.
 */

export const ORK_HANDOVER_WRITER_ACTIVE = 'ORK_HANDOVER_WRITER_ACTIVE';
export const ORK_HANDOVER_STATE = 'ORK_HANDOVER_STATE';

/**
 * The local-state schema this conversion reads: the daemon's ladder, exactly.
 * Unchanged since the shipped `main` build (a7ed88c) through this one; a
 * test holds it equal to the daemon's own `LADDER`. A newer ledger is a newer
 * build's database, refused rather than guessed at.
 */
export const LEGACY_STATE_LEDGER: readonly string[] = [
  '0001_repository_registrations',
  '0002_application_state',
  '0003_repository_views',
  '0004_tethers',
  '0005_migration_journal',
  '0006_cutover_staging',
];

export interface LegacyRegistration {
  id: string;
  commonDir: string;
  lastCheckout: string;
  displayName: string;
  availability: string;
}

export interface LegacyView {
  registrationId: string;
  tabs: TabSnapshot | null;
  /** Why stored tabs were refused, with the stored JSON kept verbatim. */
  tabsRefused: { reason: string; stored: string } | null;
  /** Any quarantined snapshot the daemon itself had set aside, verbatim. */
  quarantined: string | null;
  presentation: GraphPresentation;
  presentationStored: boolean;
  updatedAt: string;
}

export interface LegacyTether {
  agentSessionId: string;
  registrationId: string;
  node: string;
  createdAt: string;
}

export interface LegacyRecent {
  id: string;
  checkoutPath: string;
  displayName: string;
  recordedOrder: number;
}

export interface LegacyDeviceSnapshot {
  format: 'ork-legacy-device-snapshot-v1';
  home: string;
  source: {
    path: string;
    sha256: string;
    size: number;
    wal: { sha256: string; size: number } | null;
    ledger: string[];
    integrity: 'ok';
  };
  readAt: string;
  application: {
    stored: boolean;
    open: OpenEntry[];
    /** Open entries the validator refused, verbatim. */
    openRefused: Array<{ value: unknown; reason: string }>;
    selected: OpenEntry | null;
    preferences: GlobalPreferences;
    /** The stored preferences JSON, verbatim, beside the validated form. */
    preferencesStored: string | null;
    globalSeedCompleted: boolean;
  };
  registrations: LegacyRegistration[];
  legacyRecents: LegacyRecent[];
  views: LegacyView[];
  tethers: LegacyTether[];
}

const sha256File = (path: string): { sha256: string; size: number } => {
  const bytes = readFileSync(path);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
};

/** The original's bytes, main file and WAL: what must not change while it is read. */
function fingerprint(path: string): { main: { sha256: string; size: number }; wal: { sha256: string; size: number } | null } {
  const wal = `${path}-wal`;
  return { main: sha256File(path), wal: existsSync(wal) ? sha256File(wal) : null };
}

const refuse = (reason: string, message: string, code = ORK_HANDOVER_STATE): OrkError =>
  Object.assign(new OrkError(`device-state read refused (${reason}): ${message}; nothing was read or changed`, code), { reason });

/** Unfinished local-state migration records under `<home>/migrations/`. */
function unfinishedMigrations(home: string): string[] {
  const root = migrationsRoot(home);
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, 'local-state.json');
    if (!existsSync(path)) continue;
    let completed: unknown = null;
    try {
      completed = (JSON.parse(readFileSync(path, 'utf8')) as { completedAt?: unknown }).completedAt;
    } catch {
      completed = null;
    }
    if (typeof completed !== 'string') found.push(path);
  }
  return found;
}

/** The SHA-256 of a snapshot's canonical JSON: the identity a conversion records. */
export function snapshotDigest(snapshot: LegacyDeviceSnapshot): string {
  // When it was read is not what was read: the same stopped state digests the same.
  const { readAt: _readAt, ...state } = snapshot;
  return createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(state)))).digest('hex');
}

/**
 * Read a stopped daemon's device state, holding the home's election lock for
 * the whole read. `hold` runs with the lock still held, so a caller (the
 * conversion) can write its result before any daemon could start again.
 */
export function readStoppedLegacyState<T>(home: string, hold: (snapshot: LegacyDeviceSnapshot) => T): T {
  const dbPath = localStatePath(home);
  if (!existsSync(dbPath)) throw refuse('no-local-state', `${dbPath} does not exist`);
  if (!lstatSync(dbPath).isFile()) throw refuse('not-a-file', `${dbPath} is not a regular file`);
  const lock = acquirePermanentLock(homeLockPath(home), (path) =>
    refuse('daemon-running', `the home's election lock ${path} is held: an Ork daemon (or a process it left) is running; stop it with \`ork daemon stop\` first`, ORK_HANDOVER_WRITER_ACTIVE),
  );
  const scratch = mkdtempSync(join(tmpdir(), 'ork-legacy-state-'));
  try {
    if (lockHeld(join(home, 'ui.lock'))) {
      throw refuse('window-open', 'an Ork desktop window is open on this home; flush its drafts and quit it first', ORK_HANDOVER_WRITER_ACTIVE);
    }
    const unfinished = unfinishedMigrations(home);
    if (unfinished.length > 0) throw refuse('migration-unfinished', `a local-state migration is unfinished (${unfinished[0]})`);

    const before = fingerprint(dbPath);
    const copy = join(scratch, 'state.sqlite3');
    copyFileSync(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
    const copied = fingerprint(copy);
    if (copied.main.sha256 !== before.main.sha256 || copied.wal?.sha256 !== before.wal?.sha256) {
      throw refuse('changed-during-copy', 'the database changed while it was copied');
    }

    const db = new Database(copy, { readwrite: true, create: false });
    let snapshot: Tables;
    try {
      const integrity = db.query<{ integrity_check: string }, []>('pragma integrity_check').all();
      if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') throw refuse('integrity', 'the database copy fails integrity_check');
      const tables = new Set(db.query<{ name: string }, []>("select name from sqlite_master where type = 'table'").all().map((r) => r.name));
      if (!tables.has('ork_schema_ledger')) throw refuse('no-ledger', 'the database has no schema ledger');
      const ledger = db.query<{ name: string }, []>('select name from ork_schema_ledger order by name').all().map((r) => r.name);
      if (ledger.join('\n') !== LEGACY_STATE_LEDGER.join('\n')) {
        throw refuse('schema', `the schema ledger is [${ledger.join(', ')}], and this conversion reads exactly [${LEGACY_STATE_LEDGER.join(', ')}]`);
      }
      snapshot = db.transaction(() => readTables(db))();
    } finally {
      db.close();
    }

    const after = fingerprint(dbPath);
    if (after.main.sha256 !== before.main.sha256 || after.wal?.sha256 !== before.wal?.sha256) {
      throw refuse('changed-during-read', 'the original database changed while it was read');
    }
    const full: LegacyDeviceSnapshot = {
      format: 'ork-legacy-device-snapshot-v1',
      home,
      source: { path: dbPath, sha256: before.main.sha256, size: before.main.size, wal: before.wal, ledger: [...LEGACY_STATE_LEDGER], integrity: 'ok' },
      readAt: new Date().toISOString(),
      ...snapshot,
    };
    return hold(full);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    lock.release();
  }
}

type Tables = Omit<LegacyDeviceSnapshot, 'format' | 'home' | 'source' | 'readAt'>;

function readTables(db: Database): Tables {
  const staged = db.query<{ n: number }, []>('select count(*) as n from cutover_staging').get()!.n;
  const importing = db.query<{ n: number }, []>("select count(*) as n from registrations where import_phase = 'staged'").get()!.n;
  if (staged > 0 || importing > 0) {
    throw refuse('legacy-cutover-unfinished', 'an earlier local cutover is still staged in this database');
  }

  const registrations = db
    .query<{ id: string; common_dir: string; last_checkout: string; display_name: string; availability: string }, []>(
      'select id, common_dir, last_checkout, display_name, availability from registrations order by id',
    )
    .all()
    .map((r) => ({ id: r.id, commonDir: r.common_dir, lastCheckout: r.last_checkout, displayName: r.display_name, availability: r.availability }));

  const app = db
    .query<{ open_entries: string; selected_kind: string | null; selected_id: string | null; preferences: string; global_seed_completed: number }, []>(
      "select open_entries, selected_kind, selected_id, preferences, global_seed_completed from application_state where id = 'singleton'",
    )
    .get();
  const open: OpenEntry[] = [];
  const openRefused: Array<{ value: unknown; reason: string }> = [];
  let preferences: GlobalPreferences = readPreferences(undefined);
  let preferencesStored: string | null = null;
  let selected: OpenEntry | null = null;
  if (app !== null) {
    let entries: unknown;
    try {
      entries = JSON.parse(app.open_entries);
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries)) openRefused.push({ value: app.open_entries, reason: 'open entries are not a JSON array' });
    else {
      for (const value of entries) {
        const entry = readOpenEntry(value);
        if (typeof entry === 'string') openRefused.push({ value, reason: entry });
        else if (!open.some((o) => o.kind === entry.kind && o.id === entry.id)) open.push(entry);
      }
    }
    preferencesStored = app.preferences;
    let parsed: unknown;
    try {
      parsed = JSON.parse(app.preferences);
    } catch {
      parsed = undefined;
    }
    preferences = readPreferences(parsed);
    if (app.selected_kind !== null && app.selected_id !== null) {
      const entry = readOpenEntry({ kind: app.selected_kind, id: app.selected_id });
      selected = typeof entry === 'string' ? null : entry;
    }
  }

  const legacyRecents = db
    .query<{ id: string; checkout_path: string; display_name: string; recorded_order: number }, []>(
      'select id, checkout_path, display_name, recorded_order from legacy_recents order by recorded_order, id',
    )
    .all()
    .map((r) => ({ id: r.id, checkoutPath: r.checkout_path, displayName: r.display_name, recordedOrder: r.recorded_order }));

  const views = db
    .query<{ registration_id: string; tab_snapshot: string | null; tab_snapshot_quarantine: string | null; presentation: string | null; updated_at: string }, []>(
      'select registration_id, tab_snapshot, tab_snapshot_quarantine, presentation, updated_at from repository_views order by registration_id',
    )
    .all()
    .map((r): LegacyView => {
      let tabs: TabSnapshot | null = null;
      let tabsRefused: LegacyView['tabsRefused'] = null;
      if (r.tab_snapshot !== null) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(r.tab_snapshot);
        } catch {
          parsed = Symbol.for('unparseable');
        }
        const read = typeof parsed === 'symbol' ? { ok: false as const, reason: 'stored tabs are not JSON' } : readSnapshot(parsed);
        if (read.ok) tabs = read.snapshot;
        else tabsRefused = { reason: read.reason, stored: r.tab_snapshot };
      }
      let presentationValue: unknown;
      try {
        presentationValue = r.presentation === null ? undefined : JSON.parse(r.presentation);
      } catch {
        presentationValue = undefined;
      }
      return {
        registrationId: r.registration_id,
        tabs,
        tabsRefused,
        quarantined: r.tab_snapshot_quarantine,
        presentation: readPresentation(presentationValue),
        presentationStored: r.presentation !== null,
        updatedAt: r.updated_at,
      };
    });

  const tethers = db
    .query<{ agent_session_id: string; registration_id: string; node: string; created_at: string }, []>(
      'select agent_session_id, registration_id, node, created_at from tethers order by agent_session_id',
    )
    .all()
    .map((r) => ({ agentSessionId: r.agent_session_id, registrationId: r.registration_id, node: r.node, createdAt: r.created_at }));

  // The daemon's own invariant, kept: a selection outside the open set is not a selection.
  if (selected !== null && !open.some((o) => o.kind === selected!.kind && o.id === selected!.id)) selected = null;

  return {
    application: { stored: app !== null, open, openRefused, selected, preferences, preferencesStored, globalSeedCompleted: app?.global_seed_completed === 1 },
    registrations,
    legacyRecents,
    views,
    tethers,
  };
}
