import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bodyVersion, canonicalBody } from '../body.js';
import type { ClientPersistence, RecordReader } from '../clientPersistence/store.js';
import { OrkError } from '../types.js';

/**
 * Old-application drafts, flushed through the durable client interface
 * (specification `01M44SZ5ZZ` §8: "Flush current in-memory drafts through
 * the new persistence interface before closing the old application; do not
 * assume copying its database captures them").
 *
 * A legacy desktop window keeps its body drafts in page memory, keyed by the
 * daemon registration it has open; the daemon's database never held them.
 * Before that window closes for the handover, every buffer it holds — pending
 * text, held text and in-memory recovery copies — is written here, one
 * ClientPersistence record per node and checkout: owner-only, temp file,
 * fsync, atomic rename, directory fsync, compare-and-swap under the device
 * lock. A capture is durable only when its write returned; the window's quit
 * waits for that, never for the network or the daemon.
 *
 * A legacy draft is keyed by the checkout and node, not by a service graph:
 * at capture time the graph's server identity may not exist yet, and a
 * checkout with no association never gets one. The conversion maps a
 * captured draft onto a durable `DraftRecord` only through an explicit
 * association; everything else stays here, durable and listed, as
 * unavailable historical state. Nothing here is ever sent anywhere.
 *
 * A second capture of the same node never loses the first: differing earlier
 * text is kept as a recovery copy of the newer capture.
 */

export const LEGACY_DRAFT_KIND = 'legacy-draft';
export const LEGACY_DRAFT_VERSION = 1;

export interface LegacyDraftRecovery {
  text: string;
  /** Why the legacy window kept it, as it said. */
  reason: string;
  code: string | null;
}

export interface LegacyDraft {
  v: typeof LEGACY_DRAFT_VERSION;
  /** The checkout the legacy window had open, realpath'd. */
  checkout: string;
  /** The daemon registration the window keyed it by. */
  registration: string;
  nodeId: string;
  /** Exact pending text, or null when only recovery copies were held. */
  text: string | null;
  /** The body the text was typed against, where the window knew it. */
  base: { body: string; bodyVersion: string } | null;
  recoveries: LegacyDraftRecovery[];
  /** The window's own status word at capture: local, held, error, unknown … */
  status: string;
  capturedAt: string;
  captureId: string;
}

const LINE = /^[^\u0000-\u001f\u007f]{1,4096}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const readLegacyDraft: RecordReader<LegacyDraft> = (value) => {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!isRecord(value)) return bad('a legacy draft is not an object');
  const allowed = ['v', 'checkout', 'registration', 'nodeId', 'text', 'base', 'recoveries', 'status', 'capturedAt', 'captureId'];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) return bad(`'${key}' is not a legacy draft field`);
  if (value.v !== LEGACY_DRAFT_VERSION) return bad(`legacy draft version ${String(value.v)} is not ${LEGACY_DRAFT_VERSION}`);
  for (const key of ['checkout', 'registration', 'nodeId', 'status', 'capturedAt', 'captureId'] as const) {
    if (typeof value[key] !== 'string' || !LINE.test(value[key] as string)) return bad(`'${key}' is not a non-empty single line`);
  }
  if (!(value.checkout as string).startsWith('/')) return bad('the checkout is not an absolute path');
  if (value.text !== null && typeof value.text !== 'string') return bad('the text is neither a string nor null');
  if (value.base !== null) {
    if (!isRecord(value.base) || typeof value.base.body !== 'string' || typeof value.base.bodyVersion !== 'string') return bad('the base is not a body and version');
    if (canonicalBody(value.base.body) !== value.base.body || bodyVersion(value.base.body) !== value.base.bodyVersion) {
      return bad('the base version does not describe its canonical body');
    }
  }
  if (!Array.isArray(value.recoveries)) return bad('recoveries are not a list');
  for (const r of value.recoveries) {
    if (!isRecord(r) || typeof r.text !== 'string' || typeof r.reason !== 'string' || (r.code !== null && typeof r.code !== 'string')) {
      return bad('a recovery copy is not text, reason and code');
    }
  }
  if (value.text === null && value.recoveries.length === 0) return bad('a legacy draft holds no text at all');
  return { ok: true, value: value as unknown as LegacyDraft };
};

export function legacyDraftKey(checkout: string, nodeId: string): string {
  return `${checkout}\u0000${nodeId}`;
}

/**
 * Durably capture one legacy draft. Returns once it is on disk; throws
 * (`ORK_DEVICE_STATE_*`) when it is not — the caller must not report it saved.
 */
export function captureLegacyDraft(store: ClientPersistence, input: Omit<LegacyDraft, 'v'>): { revision: number; draft: LegacyDraft } {
  const draft: LegacyDraft = { v: LEGACY_DRAFT_VERSION, ...input };
  const checked = readLegacyDraft(draft);
  if (!checked.ok) throw new OrkError(checked.reason, 'ORK_DEVICE_STATE_BAD_PATCH');
  const key = legacyDraftKey(draft.checkout, draft.nodeId);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const current = store.readRecord(LEGACY_DRAFT_KIND, key, readLegacyDraft);
    if (current.state === 'refused') throw new OrkError(`the captured draft for ${draft.nodeId} is unreadable (${current.reason}); left as it is`, current.code);
    let next = draft;
    if (current.state === 'ok') {
      // Never lose an earlier capture: its texts ride along as recovery copies.
      const kept = [...draft.recoveries];
      const add = (text: string | null, reason: string) => {
        if (text === null || text === draft.text || kept.some((k) => k.text === text)) return;
        kept.push({ text, reason, code: null });
      };
      add(current.value.text, 'earlier-capture');
      for (const r of current.value.recoveries) add(r.text, r.reason);
      next = { ...draft, recoveries: kept };
    }
    const wrote = store.casRecord(LEGACY_DRAFT_KIND, key, current.revision, next, readLegacyDraft);
    if (wrote.ok) return { revision: wrote.revision, draft: wrote.value };
  }
  throw new OrkError('the captured draft kept changing; nothing was saved', 'ORK_DEVICE_STATE_CONFLICT');
}

/** Every captured legacy draft on this device, through the validated record path. */
export function listLegacyDrafts(store: ClientPersistence): { drafts: Array<{ revision: number; draft: LegacyDraft }>; refused: Array<{ file: string; reason: string }> } {
  const dir = join(store.root, 'records', LEGACY_DRAFT_KIND);
  const drafts: Array<{ revision: number; draft: LegacyDraft }> = [];
  const refused: Array<{ file: string; reason: string }> = [];
  if (!existsSync(dir)) return { drafts, refused };
  for (const name of readdirSync(dir).sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let key: unknown;
    try {
      key = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { key?: unknown }).key;
    } catch {
      key = undefined;
    }
    if (typeof key !== 'string') {
      refused.push({ file: name, reason: 'not a readable legacy draft record' });
      continue;
    }
    const read = store.readRecord(LEGACY_DRAFT_KIND, key, readLegacyDraft);
    if (read.state === 'ok') drafts.push({ revision: read.revision, draft: read.value });
    else refused.push({ file: name, reason: read.state === 'refused' ? read.reason : 'the record is not filed under its own key' });
  }
  return { drafts, refused };
}
