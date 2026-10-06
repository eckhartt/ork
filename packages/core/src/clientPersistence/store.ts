import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OrkError } from '../types.js';
import {
  DEVICE_RECORD_VERSION,
  ORK_DEVICE_STATE_BAD_PATCH,
  ORK_DEVICE_STATE_CONFLICT,
  ORK_DEVICE_STATE_INVALID,
  ORK_DEVICE_STATE_UNSUPPORTED,
  ORK_DEVICE_STATE_WRITE_FAILED,
  applyDeviceStatePatch,
  applyDeviceViewPatch,
  emptyDeviceState,
  emptyDeviceView,
  graphKey,
  readDeviceState,
  readDeviceStatePatch,
  readDeviceView,
  readDeviceViewPatch,
  readGraphRef,
  type DeviceRefusal,
  type DeviceState,
  type DeviceView,
  type GraphRef,
} from './deviceState.js';
import {
  DEVICE_LOCK_TIMEOUT_MS,
  ensurePrivateDir,
  fsyncDir,
  withDeviceLock,
  writePrivateDocument,
  type DurableFaults,
} from './durable.js';

/**
 * ClientPersistence: the device's own durable state, with no daemon.
 *
 * One private directory per Ork home holds the versioned application state
 * document, the previous valid copy of it, and per-record files — one per
 * graph view today, and the per-draft records a later slice adds through the
 * same compare-and-swap primitive. Every read/modify/write runs under one
 * short advisory lock, so the CLI and any number of desktop windows serialize
 * against each other without a service to arbitrate.
 *
 * What this is not: a graph. A record holds whatever its caller validates —
 * a draft's pending text, a view — keyed by opaque identity; nothing here
 * loads, queries or answers for a graph, and nothing here reads the legacy
 * daemon's SQLite local state.
 *
 * Layout under the root:
 *
 *     device.lock               the short advisory lock (never unlinked)
 *     state.json                the application state document
 *     state.previous.json       the last valid document before it
 *     records/<kind>/<sha256>.json
 *     *.refused-<stamp>.json    preserved documents this build refused
 */

/** The directory ClientPersistence keeps under an Ork home. */
export const DEVICE_STATE_DIR = 'device';

export function deviceStateRoot(home: string): string {
  return join(home, DEVICE_STATE_DIR);
}

const STATE_FILE = 'state.json';
const PREVIOUS_FILE = 'state.previous.json';
const LOCK_FILE = 'device.lock';
const RECORDS_DIR = 'records';
const VIEW_KIND = 'view';

/** A record kind is a short machine word; it becomes a directory name. */
const KIND = /^[a-z][a-z0-9-]{0,31}$/;

export type StateRead =
  | { ok: true; state: DeviceState; stored: boolean }
  | (DeviceRefusal & { previousAvailable: boolean });

/** One record, as read: absent, readable, or refused and left in place. */
export type RecordRead<T> =
  | { state: 'absent'; revision: 0 }
  | { state: 'ok'; revision: number; value: T }
  | { state: 'refused'; code: string; reason: string; revision: number | null };

/** The outcome of a compare-and-swap. A conflict carries what is there now. */
export type RecordWrite<T> =
  | { ok: true; revision: number; value: T }
  | { ok: false; code: typeof ORK_DEVICE_STATE_CONFLICT; current: RecordRead<T> };

/** A value validator: the value, or why it is not one. */
export type RecordReader<T> = (value: unknown) => { ok: true; value: T } | { ok: false; reason: string };

export interface ViewRead {
  ref: GraphRef;
  view: DeviceView;
  revision: number;
  /** Why stored tabs were refused, where that is what `tabs: null` means. */
  refusal: string | null;
}

export interface ClientPersistenceOptions {
  lockTimeoutMs?: number;
  faults?: DurableFaults;
}

export interface ClientPersistence {
  readonly root: string;
  /** The application state, or a refusal that leaves the stored bytes alone. */
  readState(): StateRead;
  /**
   * Patch the application state under the lock. Returns the durable result;
   * throws `OrkError` (with an `ORK_DEVICE_STATE_*` code) when nothing was
   * saved — a refused or unsupported stored document is never overwritten.
   */
  patchState(patch: unknown): DeviceState;
  /** The retained previous valid document, if there is one. */
  readPreviousState(): StateRead;
  /**
   * Explicit recovery: move the current document aside and reinstate the
   * retained previous one. Never done implicitly.
   */
  restorePreviousState(): DeviceState;
  readView(ref: GraphRef): ViewRead;
  writeView(ref: GraphRef, patch: unknown): ViewRead;
  /** Read one record of `kind` keyed by an opaque `key`. */
  readRecord<T>(kind: string, key: string, read: RecordReader<T>): RecordRead<T>;
  /**
   * Compare-and-swap one record on its persistence revision (0 for absent).
   * A stale revision is a conflict carrying the current record, never a
   * last-writer-wins replacement.
   */
  casRecord<T>(kind: string, key: string, expectedRevision: number, value: T, read: RecordReader<T>): RecordWrite<T>;
  /**
   * Remove one record at exactly `expectedRevision`: a durable copy is set
   * aside first (`*.removed-<stamp>.json`), then the record is unlinked and
   * its directory synced. A stale revision is a conflict and removes nothing.
   */
  removeRecord<T>(kind: string, key: string, expectedRevision: number, read: RecordReader<T>): RecordRemoval<T>;
}

/** The outcome of a removal. A conflict carries what is there now. */
export type RecordRemoval<T> =
  | { ok: true; removed: boolean; aside: string | null }
  | { ok: false; code: typeof ORK_DEVICE_STATE_CONFLICT; current: RecordRead<T> };

function fail(code: string, message: string): OrkError {
  return new OrkError(message, code);
}

function readJson(path: string): { found: false } | { found: true; text: string; value: unknown } {
  if (!existsSync(path)) return { found: false };
  const text = readFileSync(path, 'utf8');
  try {
    return { found: true, text, value: JSON.parse(text) };
  } catch {
    return { found: true, text, value: Symbol.for('ork.unparseable') };
  }
}

const UNPARSEABLE = Symbol.for('ork.unparseable');

function stamp(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Open the ClientPersistence rooted at `root`. Nothing is created until a write. */
export function openClientPersistence(root: string, options: ClientPersistenceOptions = {}): ClientPersistence {
  const timeout = options.lockTimeoutMs ?? DEVICE_LOCK_TIMEOUT_MS;
  const faults = options.faults ?? {};
  const statePath = join(root, STATE_FILE);
  const previousPath = join(root, PREVIOUS_FILE);

  const checkRoot = (): void => {
    if (existsSync(root) || lstatExists(root)) ensurePrivateDir(root);
  };

  const locked = <T>(fn: () => T): T => {
    ensurePrivateDir(root);
    return withDeviceLock(join(root, LOCK_FILE), fn, timeout);
  };

  /**
   * Keep a refused document for diagnosis by durably *copying* it aside —
   * never moving or deleting it.
   *
   * A copy, not a rename: the document stays exactly where it is until the
   * replacement's own atomic rename lands on top of it. Were it moved first, a
   * replacement write that then failed would leave nothing at the path, and
   * the next read would answer with empty defaults as if nothing had ever
   * been stored there.
   */
  const setAside = (path: string): string => {
    const aside = `${path.replace(/\.json$/, '')}.refused-${stamp()}.json`;
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (err) {
      throw fail(ORK_DEVICE_STATE_WRITE_FAILED, `could not read ${path} to set it aside: ${(err as Error).message}`);
    }
    writePrivateDocument(aside, bytes, faults);
    return aside;
  };

  /** A state read, plus the stored text a write retains as the previous copy. */
  const stateAt = (path: string): StateRead & { text?: string } => {
    const raw = readJson(path);
    if (!raw.found) {
      // No document and no retained predecessor is a device that never wrote
      // one. A missing current beside a retained previous is lost state, and
      // answering it with defaults would let the next write bury it.
      if (path === statePath && existsSync(previousPath)) {
        return {
          ok: false,
          code: ORK_DEVICE_STATE_INVALID,
          reason: `${path} is missing although a previous state document is retained`,
          version: null,
          previousAvailable: true,
        };
      }
      return { ok: true, state: emptyDeviceState(), stored: false };
    }
    if (raw.value === UNPARSEABLE) {
      return {
        ok: false,
        code: ORK_DEVICE_STATE_INVALID,
        reason: `${path} is not readable JSON`,
        version: null,
        previousAvailable: existsSync(previousPath),
      };
    }
    const read = readDeviceState(raw.value);
    if (!read.ok) return { ...read, previousAvailable: existsSync(previousPath) };
    return { ok: true, state: read.state, stored: true, text: raw.text };
  };

  const recordPath = (kind: string, key: string): string => {
    if (!KIND.test(kind)) throw fail(ORK_DEVICE_STATE_BAD_PATCH, `'${kind}' is not a record kind`);
    // File names derive from the opaque identity, never from a title or path.
    const digest = createHash('sha256').update(`${kind}\u0000${key}`).digest('hex');
    return join(root, RECORDS_DIR, kind, `${digest}.json`);
  };

  const recordAt = <T>(
    path: string,
    kind: string,
    key: string,
    read: RecordReader<T>,
  ): RecordRead<T> & { raw?: unknown } => {
    const raw = readJson(path);
    if (!raw.found) return { state: 'absent', revision: 0 };
    const refuse = (code: string, reason: string, revision: number | null = null) =>
      ({ state: 'refused', code, reason, revision }) as const;
    const doc = raw.value;
    if (doc === UNPARSEABLE || typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      return refuse(ORK_DEVICE_STATE_INVALID, `the ${kind} record is not a JSON object`);
    }
    const env = doc as Record<string, unknown>;
    if (env.v !== DEVICE_RECORD_VERSION) {
      return refuse(
        typeof env.v === 'number' ? ORK_DEVICE_STATE_UNSUPPORTED : ORK_DEVICE_STATE_INVALID,
        `the ${kind} record is version ${String(env.v)}, and this build reads ${DEVICE_RECORD_VERSION}`,
      );
    }
    const revision = env.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      return refuse(ORK_DEVICE_STATE_INVALID, `the ${kind} record revision is not a positive whole number`);
    }
    if (env.kind !== kind || env.key !== key) {
      return refuse(ORK_DEVICE_STATE_INVALID, `the ${kind} record file names a different record`, revision);
    }
    const value = read(env.value);
    if (!value.ok) return { ...refuse(ORK_DEVICE_STATE_INVALID, value.reason, revision), raw: env.value };
    return { state: 'ok', revision, value: value.value, raw: env.value };
  };

  const writeRecord = (path: string, kind: string, key: string, revision: number, value: unknown): void => {
    ensurePrivateDir(join(root, RECORDS_DIR));
    ensurePrivateDir(join(root, RECORDS_DIR, kind));
    writePrivateDocument(path, serialize({ v: DEVICE_RECORD_VERSION, kind, key, revision, value }), faults);
  };

  const viewReader: RecordReader<{ view: DeviceView; tabsRefusal: string | null }> = (value) => {
    const read = readDeviceView(value);
    return read.ok ? { ok: true, value: { view: read.view, tabsRefusal: read.tabsRefusal } } : read;
  };

  const ref = (value: GraphRef): GraphRef => {
    const checked = readGraphRef(value);
    if ('error' in checked) throw fail(ORK_DEVICE_STATE_BAD_PATCH, checked.error);
    return checked;
  };

  return {
    root,

    readState() {
      checkRoot();
      const { text: _text, ...read } = stateAt(statePath) as StateRead & { text?: string };
      return read as StateRead;
    },

    readPreviousState() {
      checkRoot();
      if (!existsSync(previousPath)) {
        return {
          ok: false,
          code: ORK_DEVICE_STATE_INVALID,
          reason: 'there is no previous state document',
          version: null,
          previousAvailable: false,
        };
      }
      const { text: _text, ...read } = stateAt(previousPath) as StateRead & { text?: string };
      return read as StateRead;
    },

    patchState(input) {
      const patch = readDeviceStatePatch(input);
      if (!patch.ok) throw fail(patch.code, patch.reason);
      return locked(() => {
        const current = stateAt(statePath);
        if (!current.ok) {
          throw fail(
            current.code,
            `${current.reason}; the stored document is left as it is and nothing was saved` +
              (current.previousAvailable ? ' (a previous valid document is retained for explicit recovery)' : ''),
          );
        }
        const next = applyDeviceStatePatch(current.state, patch.patch);
        if (!next.ok) throw fail(next.code, next.reason);
        // Retain the valid document this write replaces, durably, before it is
        // replaced — so a later damaged or unsupported current has a known-good
        // predecessor to recover to explicitly.
        if (current.stored && current.text !== undefined) {
          writePrivateDocument(previousPath, current.text, faults);
        }
        writePrivateDocument(statePath, serialize(next.state), faults);
        return next.state;
      });
    },

    restorePreviousState() {
      return locked(() => {
        const previous = stateAt(previousPath);
        if (!existsSync(previousPath) || !previous.ok || !previous.stored) {
          throw fail(ORK_DEVICE_STATE_INVALID, 'there is no valid previous state document to restore');
        }
        const current = stateAt(statePath);
        const currentRevision = current.ok ? current.state.revision : 0;
        // Copied aside, then replaced by one atomic rename: a failed restore
        // leaves the current document exactly where it was.
        if (existsSync(statePath)) setAside(statePath);
        // Past every revision either document claimed, so a compare-and-swap
        // naming the set-aside document's revision cannot land on this one.
        const restored: DeviceState = {
          ...previous.state,
          revision: Math.max(previous.state.revision, currentRevision) + 1,
        };
        writePrivateDocument(statePath, serialize(restored), faults);
        return restored;
      });
    },

    readView(graph) {
      checkRoot();
      const checked = ref(graph);
      const read = recordAt(recordPath(VIEW_KIND, graphKey(checked)), VIEW_KIND, graphKey(checked), viewReader);
      if (read.state === 'ok') {
        return { ref: checked, view: read.value.view, revision: read.revision, refusal: read.value.tabsRefusal };
      }
      if (read.state === 'absent') return { ref: checked, view: emptyDeviceView(), revision: 0, refusal: null };
      // A refused view still opens the graph with the defaults; the record
      // stays where it is until a write sets it aside.
      return { ref: checked, view: emptyDeviceView(), revision: read.revision ?? 0, refusal: read.reason };
    },

    writeView(graph, input) {
      const checked = ref(graph);
      const patch = readDeviceViewPatch(input);
      if (!patch.ok) throw fail(patch.code, patch.reason);
      const key = graphKey(checked);
      const path = recordPath(VIEW_KIND, key);
      return locked(() => {
        const current = recordAt(path, VIEW_KIND, key, viewReader);
        let base = emptyDeviceView();
        let rawTabs: unknown = null;
        let revision = current.revision ?? 0;
        if (current.state === 'refused') {
          if (current.code === ORK_DEVICE_STATE_UNSUPPORTED) {
            // A newer build's view is not ours to downgrade.
            throw fail(current.code, `${current.reason}; nothing was saved`);
          }
          // Damaged at a version this build reads: copied aside, then replaced
          // by the fresh record's atomic rename — never removed first.
          setAside(path);
        } else if (current.state === 'ok') {
          base = current.value.view;
          // Refused tabs ride along untouched until a tab write replaces them,
          // and that write sets the whole record aside first.
          if (current.value.tabsRefusal !== null) {
            rawTabs = (current.raw as { tabs?: unknown }).tabs;
            if (patch.patch.tabs !== undefined) {
              setAside(path);
              rawTabs = null;
            }
          }
        }
        const next = applyDeviceViewPatch(base, patch.patch);
        const stored = { tabs: next.tabs ?? rawTabs, presentation: next.presentation };
        revision += 1;
        writeRecord(path, VIEW_KIND, key, revision, stored);
        const refusal = rawTabs !== null && current.state === 'ok' ? current.value.tabsRefusal : null;
        return { ref: checked, view: next, revision, refusal };
      });
    },

    readRecord(kind, key, read) {
      checkRoot();
      const { raw: _raw, ...record } = recordAt(recordPath(kind, key), kind, key, read);
      return record as RecordRead<typeof read extends RecordReader<infer T> ? T : never>;
    },

    casRecord(kind, key, expectedRevision, value, read) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw fail(ORK_DEVICE_STATE_BAD_PATCH, 'the expected revision is not a whole number');
      }
      const checked = read(value);
      if (!checked.ok) throw fail(ORK_DEVICE_STATE_BAD_PATCH, checked.reason);
      const path = recordPath(kind, key);
      return locked(() => {
        const { raw: _raw, ...current } = recordAt(path, kind, key, read) as RecordRead<never> & { raw?: unknown };
        if (current.state === 'refused') {
          throw fail(current.code, `${current.reason}; the record is left as it is and nothing was saved`);
        }
        if (current.revision !== expectedRevision) {
          return { ok: false, code: ORK_DEVICE_STATE_CONFLICT, current };
        }
        const revision = expectedRevision + 1;
        writeRecord(path, kind, key, revision, checked.value);
        return { ok: true, revision, value: checked.value };
      });
    },

    removeRecord(kind, key, expectedRevision, read) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw fail(ORK_DEVICE_STATE_BAD_PATCH, 'the expected revision is not a whole number');
      }
      const path = recordPath(kind, key);
      return locked(() => {
        const { raw: _raw, ...current } = recordAt(path, kind, key, read) as RecordRead<never> & { raw?: unknown };
        if (current.state === 'refused') {
          throw fail(current.code, `${current.reason}; the record is left as it is and nothing was removed`);
        }
        if (current.revision !== expectedRevision) return { ok: false, code: ORK_DEVICE_STATE_CONFLICT, current };
        if (current.state === 'absent') return { ok: true, removed: false, aside: null };
        const aside = `${path.replace(/\.json$/, '')}.removed-${stamp()}.json`;
        writePrivateDocument(aside, readFileSync(path), faults);
        try {
          unlinkSync(path);
        } catch (err) {
          throw fail(ORK_DEVICE_STATE_WRITE_FAILED, `could not remove ${path}: ${(err as Error).message}`);
        }
        fsyncDir(dirname(path), faults);
        return { ok: true, removed: true, aside };
      });
    },
  };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
