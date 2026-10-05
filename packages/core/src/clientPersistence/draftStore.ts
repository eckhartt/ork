import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrkError } from '../types.js';
import { ORK_DEVICE_STATE_CONFLICT, ORK_DEVICE_STATE_INVALID } from './deviceState.js';
import {
  DRAFT_KIND,
  draftKeyString,
  readDraftKey,
  readDraftRecord,
  type DraftKey,
  type DraftRecord,
  type Step,
} from './drafts.js';
import type { ClientPersistence, RecordReader } from './store.js';

/**
 * Drafts on ClientPersistence: one per-draft record under the device lock,
 * moved only by compare-and-swap on its persistence revision.
 *
 * `update` is the one way a draft changes. It reads the record, computes the
 * transition from what is actually there and the revision it is at, and
 * compare-and-swaps that revision. If another writer (a window, the CLI) got
 * there first, it reads again and recomputes from the newer record — so a
 * transition is never applied to a record it did not see. Transitions that
 * care whether their caller was stale (a local save) receive the actual
 * revision and decide for themselves; `drafts.ts` turns a stale save into a
 * retained recovery copy, never an overwrite.
 *
 * Every write is the store's durable write — temp file, fsync, rename,
 * directory fsync — and any failure throws: the caller must not report
 * "saved on this device" for a write that threw.
 */

export type DraftRead =
  | { state: 'absent'; revision: 0 }
  | { state: 'ok'; revision: number; record: DraftRecord }
  | { state: 'refused'; code: string; reason: string };

export interface DraftUpdate<R> {
  /** The record's persistence revision after the update (unchanged where nothing changed). */
  revision: number;
  record: DraftRecord | null;
  result: R;
  /** Whether a durable write happened. */
  wrote: boolean;
}

/**
 * The persistence a draft saver needs: read one draft, update one draft. The
 * file-backed store below is the CLI's and the native desktop bridge's; a
 * test or a bridge proxy can supply another with the same contract.
 */
export interface DraftPersistence {
  read(key: DraftKey): DraftRead;
  update<R>(key: DraftKey, step: (current: DraftRecord | null, revision: number) => Step<R>): DraftUpdate<R>;
}

export interface DraftStore extends DraftPersistence {
  /** Every readable draft on this device, optionally for one service or graph. Refused records are listed separately. */
  list(filter?: { serviceId?: string; graphId?: string }): { drafts: Array<{ revision: number; record: DraftRecord }>; refused: Array<{ file: string; reason: string }> };
}

/** How many times an update re-reads after losing a compare-and-swap before it reports. */
const MAX_ATTEMPTS = 32;

function readerFor(key: DraftKey): RecordReader<DraftRecord> {
  return (value) => {
    const read = readDraftRecord(value);
    if (!read.ok) return read;
    const r = read.value;
    // The record must describe the draft it is filed under — an identical node
    // ID in another graph or service is a different draft.
    if (r.serviceId !== key.serviceId || r.graphId !== key.graphId || r.nodeId !== key.nodeId) {
      return { ok: false, reason: 'draft record names a different draft' };
    }
    return read;
  };
}

function checkedKey(key: DraftKey): DraftKey {
  const read = readDraftKey(key);
  if ('error' in read) throw new OrkError(read.error, 'ORK_DEVICE_STATE_BAD_PATCH');
  return read;
}

export function openDraftStore(persistence: ClientPersistence): DraftStore {
  const read = (input: DraftKey): DraftRead => {
    const key = checkedKey(input);
    const got = persistence.readRecord(DRAFT_KIND, draftKeyString(key), readerFor(key));
    if (got.state === 'absent') return { state: 'absent', revision: 0 };
    if (got.state === 'refused') return { state: 'refused', code: got.code, reason: got.reason };
    return { state: 'ok', revision: got.revision, record: got.value };
  };

  return {
    read,

    update(input, step) {
      const key = checkedKey(input);
      const reader = readerFor(key);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const current = read(key);
        if (current.state === 'refused') {
          throw new OrkError(`the draft record could not be read (${current.reason}); it is left as it is and nothing was saved`, current.code);
        }
        const record = current.state === 'ok' ? current.record : null;
        const { next, result } = step(record, current.revision);
        if (next === null) return { revision: current.revision, record, result, wrote: false };
        const wrote = persistence.casRecord(DRAFT_KIND, draftKeyString(key), current.revision, next, reader);
        if (wrote.ok) return { revision: wrote.revision, record: wrote.value, result, wrote: true };
      }
      throw new OrkError(`the draft kept changing under ${MAX_ATTEMPTS} attempts to save it; nothing was saved`, ORK_DEVICE_STATE_CONFLICT);
    },

    list(filter = {}) {
      const dir = join(persistence.root, 'records', DRAFT_KIND);
      const drafts: Array<{ revision: number; record: DraftRecord }> = [];
      const refused: Array<{ file: string; reason: string }> = [];
      if (!existsSync(dir)) return { drafts, refused };
      for (const name of readdirSync(dir).sort()) {
        if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
        // The envelope names its own key; the store then reads it through its
        // usual validated path, which checks the file is the one that key maps to.
        let key: DraftKey | null = null;
        try {
          const env = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { key?: unknown };
          if (typeof env.key === 'string') {
            const [serviceId, graphId, nodeId, ...rest] = env.key.split('\u0000');
            if (rest.length === 0 && serviceId !== undefined && graphId !== undefined && nodeId !== undefined) {
              const k = readDraftKey({ serviceId, graphId, nodeId });
              if (!('error' in k)) key = k;
            }
          }
        } catch {
          /* reported below */
        }
        if (key === null) {
          refused.push({ file: name, reason: 'not a readable draft record' });
          continue;
        }
        if (filter.serviceId !== undefined && key.serviceId !== filter.serviceId) continue;
        if (filter.graphId !== undefined && key.graphId !== filter.graphId) continue;
        const got = read(key);
        if (got.state === 'ok') drafts.push({ revision: got.revision, record: got.record });
        else if (got.state === 'refused') refused.push({ file: name, reason: got.reason });
        else refused.push({ file: name, reason: `${ORK_DEVICE_STATE_INVALID}: the record is not filed under its own key` });
      }
      return { drafts, refused };
    },
  };
}
