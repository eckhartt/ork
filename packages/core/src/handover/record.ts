import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeDurableDocument } from '../service.js';
import { OrkError } from '../types.js';

/**
 * The laptop side's handover record: one document per handover, under
 * `<home>/handover/<handover ID>/handover.json`, written durably *before*
 * each step it records is taken and again once the step is verified — so an
 * interrupted step is visible as an intent, and a resume compares the intent
 * with what is actually on disk instead of guessing.
 *
 * The handover ID is the server's import ID for the graph: one capture, one
 * import, one handover. The record never holds a secret; it names the
 * service, graph, capture digest, the heads the fence moved between, the
 * routing it made and the conversion it ran.
 *
 * It is not a rollback journal. Before the server activates, the one way
 * back is `resume-original`, which needs the server's own proof that it
 * never activated. After activation there is no way back through this
 * record at all: recovery is the manual procedure in the runbook, and it
 * never restarts this laptop's copy as a writer.
 */

export const HANDOVER_DIR = 'handover';
export const HANDOVER_FILE = 'handover.json';

export type HandoverPhase = 'fencing' | 'fenced' | 'routed' | 'converted' | 'resuming-original' | 'resumed-original';

export interface FenceFacts {
  /** The data branch head the capture recorded, and which the fence moved away from. */
  sourceHead: string;
  /** The fence commit: the source head plus only the format-4 manifest. */
  fencedHead: string;
  /** Provenance refs kept in the laptop repository. */
  recoveryRefs: { source: string; fenced: string };
  /** The original manifest's bytes, file `source-manifest.json` beside this record. */
  sourceManifestFile: string;
  worktree: string | null;
  fencedAt: string | null;
}

export interface HandoverRecord {
  ork: 'handover';
  v: 1;
  handoverId: string;
  serviceId: string;
  graphId: string;
  /** The checkout the fence and routing name, realpath'd. */
  checkout: string;
  commonDir: string;
  branch: string;
  capture: { dir: string; manifestDigest: string; bundleSha256: string };
  phase: HandoverPhase;
  fence: FenceFacts | null;
  routing: { profileId: string; checkout: string; at: string } | null;
  conversion: { digest: string; at: string; previousDesktopMode: 'legacy' | 'direct' } | null;
  /**
   * Set when the branch went back; `completedAt` once routing, desktop mode
   * and retirement are back too. A complete resume is final: another
   * attempt may then fence this checkout, and nothing reruns this one.
   */
  resumedOriginal: { at: string; abandonedAt: string; completedAt?: string } | null;
  updatedAt: string;
}

const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function handoverDir(home: string, handoverId: string): string {
  if (!ID.test(handoverId)) throw new OrkError('a handover is named by its import ID (a ULID)', 'ORK_VALIDATION');
  return join(home, HANDOVER_DIR, handoverId);
}

/** Every handover recorded in this home, in ID order. */
export function listHandoverRecords(home: string): HandoverRecord[] {
  let ids: string[];
  try {
    ids = readdirSync(join(home, HANDOVER_DIR));
  } catch {
    return [];
  }
  return ids
    .filter((id) => ID.test(id))
    .sort()
    .map((id) => readHandoverRecord(home, id))
    .filter((r): r is HandoverRecord => r !== null);
}

/** A resume of the original authority that finished every step: nothing of that handover is left in force. */
export const resumeComplete = (r: HandoverRecord): boolean => r.phase === 'resumed-original' && typeof r.resumedOriginal?.completedAt === 'string';

export function readHandoverRecord(home: string, handoverId: string): HandoverRecord | null {
  const path = join(handoverDir(home, handoverId), HANDOVER_FILE);
  if (!existsSync(path)) return null;
  let value: Partial<HandoverRecord>;
  try {
    value = JSON.parse(readFileSync(path, 'utf8')) as Partial<HandoverRecord>;
  } catch {
    throw new OrkError(`${path} is not readable JSON; the handover stops for explicit recovery`, 'ORK_HANDOVER_STATE');
  }
  if (value.ork !== 'handover' || value.v !== 1 || value.handoverId !== handoverId || typeof value.phase !== 'string') {
    throw new OrkError(`${path} is not a handover record this build reads; the handover stops for explicit recovery`, 'ORK_HANDOVER_STATE');
  }
  return value as HandoverRecord;
}

export function writeHandoverRecord(home: string, record: HandoverRecord): HandoverRecord {
  const dir = handoverDir(home, record.handoverId);
  mkdirSync(join(home, HANDOVER_DIR), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = { ...record, updatedAt: new Date().toISOString() };
  writeDurableDocument(join(dir, HANDOVER_FILE), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
