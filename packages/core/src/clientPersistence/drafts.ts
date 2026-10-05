/**
 * Durable body drafts, as ClientPersistence stores them (specification
 * `01M44SZ5ZZ`, Implementation Decisions §6 and §8; ticket `01M44WRFQP`).
 *
 * Pure functions of their arguments: the record shape, its validator, and
 * every transition a draft goes through. The filesystem half is
 * `draftStore.ts`; the network half is `draftSaver.ts`. Keeping the
 * transitions here means the CLI, the desktop bridge and the tests all move a
 * draft through exactly the same rules.
 *
 * ## What a record holds
 *
 * One record per draft, keyed by service ID, graph ID and full node ID — never
 * a title, a path or a node ID alone, so an identical node ID in another graph
 * or on another service is a different record and can never be saved into this
 * one. It carries:
 *
 * - the **base**: the authority generation and canonical body/bodyVersion the
 *   draft was written against;
 * - the **pending** text, exactly as typed, with the local revision that
 *   produced it;
 * - the **in-flight** save, recorded before it is sent: its operation ID, the
 *   exact text and local revision it carries, the base and generation it names,
 *   the request digest and the validated arguments an identical retry resends;
 * - the **recovery copies**: text a stale writer, a conflict or an explicit
 *   reconciliation displaced, each with its own ID, reason and what displaced
 *   it. They are removed only by an explicit Discard;
 * - a **hold**: why this draft needs reconciliation before anything else is
 *   sent (a conflict, a changed generation, a frozen or missing target, a
 *   suspended graph, revoked access), with the current server state where it
 *   is known.
 *
 * The persistence revision is not stored in the value: it is the record
 * envelope's revision, which is what the store's compare-and-swap names.
 *
 * ## The rules the transitions enforce
 *
 * - A local save advances the local revision; an acknowledgement settles only
 *   the local revision it was sent with. Newer typing stays pending.
 * - A stale writer never replaces the current text: its text becomes a new
 *   recovery copy and it is told to reload.
 * - A definite conflict retains the sent text as a recovery copy, every time —
 *   repeated conflicts leave several.
 * - Nothing here restamps a held draft with a new generation or base; only the
 *   explicit `rebase` transition moves a draft onto a newly inspected state,
 *   and it keeps whatever it displaces as recovery text.
 */

import { bodyVersion, canonicalBody, isBodyVersion } from '../body.js';
import { OrkError } from '../types.js';
import { ORK_DEVICE_STATE_BAD_PATCH } from './deviceState.js';

/** The record kind drafts are stored under. */
export const DRAFT_KIND = 'draft';

/** The draft value schema this build reads and writes. */
export const DRAFT_SCHEMA_VERSION = 1;

/** No base is recorded for that node on this device, so nothing can be saved offline. */
export const ORK_DRAFT_NO_BASE = 'ORK_DRAFT_NO_BASE';
/** The draft is held for reconciliation; nothing is sent until it is reconciled. */
export const ORK_DRAFT_HELD = 'ORK_DRAFT_HELD';
/** The draft already has a save in flight whose outcome must be settled first. */
export const ORK_DRAFT_IN_FLIGHT = 'ORK_DRAFT_IN_FLIGHT';
/** No such recovery copy (or draft). */
export const ORK_DRAFT_NOT_FOUND = 'ORK_DRAFT_NOT_FOUND';

/** One draft's identity. */
export interface DraftKey {
  serviceId: string;
  graphId: string;
  nodeId: string;
}

/** The server state a draft was written against. */
export interface DraftBase {
  /** The authority generation the base was read under. */
  generation: string;
  /** Canonical body. */
  body: string;
  bodyVersion: string;
}

export interface DraftPending {
  /** Exactly as typed — not canonicalized. */
  text: string;
  localRevision: number;
  savedAt: string;
}

export interface DraftInFlight {
  operationId: string;
  /** Exactly the text sent. */
  text: string;
  /** The local revision that text was saved as. */
  localRevision: number;
  /** The base the request names: its generation and expected bodyVersion. */
  base: { generation: string; bodyVersion: string };
  /** The canonical request digest (RemoteContract `requestDigest`). */
  digest: string;
  /** The validated `setBody` arguments, so a retry resends exactly them under the same ID. */
  args: Record<string, unknown>;
  /** `sending` until a definite answer; `unknown` once an answer failed to settle it. */
  state: 'sending' | 'unknown';
  recordedAt: string;
  /** The last receipt seen for it, if any. */
  receiptState?: string;
}

export type RecoveryReason =
  /** A writer whose persistence revision was stale. */
  | 'stale-writer'
  /** The service refused the sent text with a body conflict. */
  | 'conflict'
  /** On reconnect the server body no longer matched the recorded base. */
  | 'base-changed'
  /** On reconnect the authority generation had changed. */
  | 'generation-changed'
  /** An explicit reconciliation set aside a send whose outcome was never settled. */
  | 'unresolved-send'
  /** An explicit reconciliation replaced the pending text. */
  | 'replaced';

export interface RecoveryCopy {
  id: string;
  text: string;
  reason: RecoveryReason;
  /** What displaced it: a persistence revision, a server bodyVersion, an operation. */
  displacedBy: { persistenceRevision?: number; bodyVersion?: string; generation?: string; operationId?: string };
  /** The local revision the text was at, where it had one. */
  localRevision?: number;
  createdAt: string;
}

export type HoldReason =
  | 'conflict'
  | 'base-changed'
  | 'generation-changed'
  | 'frozen'
  | 'missing'
  | 'suspended'
  | 'access'
  | 'refused';

export interface DraftHold {
  reason: HoldReason;
  /** The service or client code that caused it. */
  code: string;
  message: string;
  at: string;
  /** The server state seen when it was held, where known. Shown beside the text; never written over it. */
  current?: { generation?: string; body?: string; bodyVersion?: string };
}

export interface DraftRecord {
  schema: typeof DRAFT_SCHEMA_VERSION;
  serviceId: string;
  graphId: string;
  nodeId: string;
  base: DraftBase;
  /** The last local revision issued on this device. */
  localRevision: number;
  /** The highest local revision the service has acknowledged. */
  acceptedLocalRevision: number;
  pending: DraftPending | null;
  inFlight: DraftInFlight | null;
  hold: DraftHold | null;
  recoveries: RecoveryCopy[];
  updatedAt: string;
}

/**
 * What a save surface shows. One word, derived — never stored:
 *
 * - `clean`: a base is recorded and nothing has been typed;
 * - `local`: text is saved on this device and not sent;
 * - `pending`: a save is in flight;
 * - `unknown`: a save's outcome is unknown and must be recovered by its receipt;
 * - `accepted`: the service accepted the last local revision;
 * - `conflict`: the server body moved under the draft; reconcile explicitly;
 * - `held`: something else (generation, frozen, missing, suspended, access) needs reconciliation.
 */
export type DraftStatus = 'clean' | 'local' | 'pending' | 'unknown' | 'accepted' | 'conflict' | 'held';

export function draftStatus(record: DraftRecord): DraftStatus {
  if (record.hold !== null) return record.hold.reason === 'conflict' || record.hold.reason === 'base-changed' ? 'conflict' : 'held';
  if (record.inFlight !== null) return record.inFlight.state === 'unknown' ? 'unknown' : 'pending';
  if (record.pending !== null) return 'local';
  return record.acceptedLocalRevision > 0 ? 'accepted' : 'clean';
}

// ── identity ────────────────────────────────────────────────────────────

const ID = /^[^\u0000-\u001f\u007f]{1,256}$/;

export function readDraftKey(value: unknown): DraftKey | { error: string } {
  if (typeof value !== 'object' || value === null) return { error: 'a draft key is not an object' };
  const v = value as Record<string, unknown>;
  for (const field of ['serviceId', 'graphId', 'nodeId'] as const) {
    if (typeof v[field] !== 'string' || !ID.test(v[field] as string)) return { error: `a draft key's ${field} is not an identifier` };
  }
  return { serviceId: v.serviceId as string, graphId: v.graphId as string, nodeId: v.nodeId as string };
}

/** The one string a draft is keyed by. NUL cannot occur in any part, so keys never collide. */
export function draftKeyString(key: DraftKey): string {
  return `${key.serviceId}\u0000${key.graphId}\u0000${key.nodeId}`;
}

export function sameDraft(a: DraftKey, b: DraftKey): boolean {
  return a.serviceId === b.serviceId && a.graphId === b.graphId && a.nodeId === b.nodeId;
}

// ── validation ──────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const str = (v: unknown): v is string => typeof v === 'string';
const RECOVERY_REASONS: ReadonlySet<string> = new Set([
  'stale-writer',
  'conflict',
  'base-changed',
  'generation-changed',
  'unresolved-send',
  'replaced',
]);
const HOLD_REASONS: ReadonlySet<string> = new Set([
  'conflict',
  'base-changed',
  'generation-changed',
  'frozen',
  'missing',
  'suspended',
  'access',
  'refused',
]);

/** Validate a stored draft. Strict: a record this build cannot fully read is refused, never half-read. */
export function readDraftRecord(value: unknown): { ok: true; value: DraftRecord } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason: `draft record: ${reason}` });
  if (!isObject(value)) return bad('not an object');
  if (value.schema !== DRAFT_SCHEMA_VERSION) return bad(`schema ${String(value.schema)} is not ${DRAFT_SCHEMA_VERSION}`);
  const key = readDraftKey(value);
  if ('error' in key) return bad(key.error);
  const base = value.base;
  if (!isObject(base) || !str(base.generation) || base.generation === '' || !str(base.body) || !isBodyVersion(base.bodyVersion)) {
    return bad('base is malformed');
  }
  if (bodyVersion(base.body) !== base.bodyVersion || canonicalBody(base.body) !== base.body) return bad('base body and version disagree');
  if (!nonNegative(value.localRevision) || !nonNegative(value.acceptedLocalRevision)) return bad('revisions are malformed');
  if (value.acceptedLocalRevision > value.localRevision) return bad('accepted revision is ahead of the local revision');
  const pending = value.pending;
  if (pending !== null) {
    if (!isObject(pending) || !str(pending.text) || !nonNegative(pending.localRevision) || !str(pending.savedAt)) return bad('pending is malformed');
    if (pending.localRevision > value.localRevision) return bad('pending is ahead of the local revision');
  }
  const inFlight = value.inFlight;
  if (inFlight !== null) {
    if (
      !isObject(inFlight) ||
      !str(inFlight.operationId) ||
      !str(inFlight.text) ||
      !nonNegative(inFlight.localRevision) ||
      !isObject(inFlight.base) ||
      !str(inFlight.base.generation) ||
      !isBodyVersion(inFlight.base.bodyVersion) ||
      !str(inFlight.digest) ||
      !isObject(inFlight.args) ||
      inFlight.args.operationId !== inFlight.operationId ||
      (inFlight.state !== 'sending' && inFlight.state !== 'unknown') ||
      !str(inFlight.recordedAt)
    ) {
      return bad('in-flight save is malformed');
    }
  }
  const hold = value.hold;
  if (hold !== null) {
    if (!isObject(hold) || !str(hold.reason) || !HOLD_REASONS.has(hold.reason) || !str(hold.code) || !str(hold.message) || !str(hold.at)) {
      return bad('hold is malformed');
    }
    if (hold.current !== undefined && !isObject(hold.current)) return bad('hold current state is malformed');
  }
  if (!Array.isArray(value.recoveries)) return bad('recoveries is not a list');
  const ids = new Set<string>();
  for (const copy of value.recoveries) {
    if (!isObject(copy) || !str(copy.id) || !str(copy.text) || !str(copy.reason) || !RECOVERY_REASONS.has(copy.reason) || !isObject(copy.displacedBy) || !str(copy.createdAt)) {
      return bad('a recovery copy is malformed');
    }
    if (ids.has(copy.id)) return bad('two recovery copies share an ID');
    ids.add(copy.id);
  }
  if (!str(value.updatedAt)) return bad('updatedAt is malformed');
  return { ok: true, value: value as unknown as DraftRecord };
}

// ── transitions ─────────────────────────────────────────────────────────

/** A transition's answer: the next record (or `null` for "nothing changes") and what happened. */
export interface Step<R> {
  next: DraftRecord | null;
  result: R;
}

/** A transition that cannot apply. Carries an `ORK_DRAFT_*` (or device-state) code. */
export class DraftError extends OrkError {
  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'DraftError';
  }
}

function newId(): string {
  return globalThis.crypto.randomUUID();
}

export function makeBase(generation: string, body: string, version?: string): DraftBase {
  const canonical = canonicalBody(body);
  const computed = bodyVersion(canonical);
  if (version !== undefined && version !== computed) {
    throw new DraftError(`body version ${version} does not describe the body it came with`, ORK_DEVICE_STATE_BAD_PATCH);
  }
  if (generation === '') throw new DraftError('a base needs an authority generation', ORK_DEVICE_STATE_BAD_PATCH);
  return { generation, body: canonical, bodyVersion: computed };
}

/** A fresh record: a base and nothing typed. */
export function newDraft(key: DraftKey, base: DraftBase, now: string): DraftRecord {
  return {
    schema: DRAFT_SCHEMA_VERSION,
    serviceId: key.serviceId,
    graphId: key.graphId,
    nodeId: key.nodeId,
    base,
    localRevision: 0,
    acceptedLocalRevision: 0,
    pending: null,
    inFlight: null,
    hold: null,
    recoveries: [],
    updatedAt: now,
  };
}

/** Is there nothing on this record a new base could bury? */
export function isSettled(record: DraftRecord): boolean {
  return record.pending === null && record.inFlight === null && record.hold === null;
}

/**
 * Record the server state a draft may be written against.
 *
 * Creates the record where there is none, and fast-forwards a settled one —
 * nothing typed, nothing in flight, nothing held — to the newer state. A record
 * that holds text, a send or a hold is left exactly as it is: moving its base
 * would silently rebase that text, which only the explicit `rebase` may do.
 */
export function recordBase(
  current: DraftRecord | null,
  key: DraftKey,
  base: DraftBase,
  now: string,
): Step<{ recorded: boolean }> {
  if (current === null) return { next: newDraft(key, base, now), result: { recorded: true } };
  if (!isSettled(current)) return { next: null, result: { recorded: false } };
  if (current.base.generation === base.generation && current.base.bodyVersion === base.bodyVersion) {
    return { next: null, result: { recorded: true } };
  }
  return { next: { ...current, base, updatedAt: now }, result: { recorded: true } };
}

function addRecovery(record: DraftRecord, copy: Omit<RecoveryCopy, 'id' | 'createdAt'>, now: string): { record: DraftRecord; id: string } {
  // The same text displaced by the same thing twice is one copy, not two.
  const same = record.recoveries.find(
    (r) =>
      r.text === copy.text &&
      r.reason === copy.reason &&
      JSON.stringify(r.displacedBy) === JSON.stringify(copy.displacedBy),
  );
  if (same !== undefined) return { record, id: same.id };
  const id = newId();
  return { record: { ...record, recoveries: [...record.recoveries, { id, ...copy, createdAt: now }] }, id };
}

export type LocalSave =
  | { outcome: 'saved'; localRevision: number }
  /** The writer's persistence revision was stale: its text is now a recovery copy, and it must reload. */
  | { outcome: 'stale'; recoveryId: string | null };

/**
 * One local save from a writer that last read the record at `expectedRevision`.
 *
 * At the current revision: the text becomes the pending text under a new local
 * revision. At a stale one: the current text is left alone and the writer's
 * text is retained as a `stale-writer` recovery copy.
 */
export function saveLocal(
  current: DraftRecord | null,
  revision: number,
  expectedRevision: number,
  text: string,
  now: string,
  options: { retainReplaced?: boolean } = {},
): Step<LocalSave> {
  if (current === null) {
    throw new DraftError('no base is recorded for this node on this device, so the text cannot be saved as a draft', ORK_DRAFT_NO_BASE);
  }
  if (revision !== expectedRevision) {
    const showing = current.pending?.text ?? current.base.body;
    if (text === showing) return { next: null, result: { outcome: 'stale', recoveryId: null } };
    const added = addRecovery(current, { text, reason: 'stale-writer', displacedBy: { persistenceRevision: revision } }, now);
    return {
      next: added.record === current ? null : { ...added.record, updatedAt: now },
      result: { outcome: 'stale', recoveryId: added.id },
    };
  }
  const localRevision = current.localRevision + 1;
  // Typing back to exactly the base, with nothing in flight, leaves nothing to send.
  const pending: DraftPending | null =
    current.inFlight === null && canonicalBody(text) === current.base.body ? null : { text, localRevision, savedAt: now };
  let record = current;
  // A whole-text replacement (the CLI's) rather than continued typing keeps what it replaces.
  if (options.retainReplaced === true && current.pending !== null && current.pending.text !== text) {
    record = addRecovery(
      current,
      { text: current.pending.text, reason: 'replaced', displacedBy: { persistenceRevision: revision }, localRevision: current.pending.localRevision },
      now,
    ).record;
  }
  return { next: { ...record, localRevision, pending, updatedAt: now }, result: { outcome: 'saved', localRevision } };
}

/** Durably record the intent to send the pending text under `operationId`. Must land before the request leaves. */
export function beginSend(
  current: DraftRecord,
  operationId: string,
  args: Record<string, unknown>,
  digest: string,
  now: string,
): Step<DraftInFlight> {
  if (current.hold !== null) throw new DraftError(`the draft is held (${current.hold.reason}); reconcile it before sending`, ORK_DRAFT_HELD);
  if (current.inFlight !== null) {
    throw new DraftError(`save ${current.inFlight.operationId} is still ${current.inFlight.state}; settle it first`, ORK_DRAFT_IN_FLIGHT);
  }
  if (current.pending === null) throw new DraftError('there is no pending text to send', ORK_DRAFT_NOT_FOUND);
  if (args.operationId !== operationId || args.body !== current.pending.text || args.expectBodyVersion !== current.base.bodyVersion || args.expectGeneration !== current.base.generation || args.nodeId !== current.nodeId) {
    throw new DraftError('the request does not carry this draft', ORK_DEVICE_STATE_BAD_PATCH);
  }
  const inFlight: DraftInFlight = {
    operationId,
    text: current.pending.text,
    localRevision: current.pending.localRevision,
    base: { generation: current.base.generation, bodyVersion: current.base.bodyVersion },
    digest,
    args,
    state: 'sending',
    recordedAt: now,
  };
  return { next: { ...current, inFlight, updatedAt: now }, result: inFlight };
}

export type Acknowledgement =
  /** The sent revision is accepted; nothing newer is pending. */
  | { outcome: 'accepted'; localRevision: number }
  /** The sent revision is accepted; newer typing remains pending. */
  | { outcome: 'accepted-newer-pending'; localRevision: number; pendingLocalRevision: number }
  /** No in-flight save carries this operation: a late or foreign ACK, ignored. */
  | { outcome: 'ignored' };

/**
 * A committed receipt for `operationId` — on time or late.
 *
 * It acknowledges exactly the local revision that operation carried. Where
 * the record's base is still the base the operation named (the sent text is
 * the direct predecessor of anything typed since), the base advances to the
 * accepted canonical text; newer pending text stays pending against it. An
 * operation this record is no longer waiting on changes nothing.
 */
export function acknowledge(current: DraftRecord, operationId: string, generation: string, now: string): Step<Acknowledgement> {
  const sent = current.inFlight;
  if (sent === null || sent.operationId !== operationId) return { next: null, result: { outcome: 'ignored' } };
  const directPredecessor = current.base.generation === sent.base.generation && current.base.bodyVersion === sent.base.bodyVersion;
  const base = directPredecessor ? makeBase(generation, sent.text) : current.base;
  let pending = current.pending;
  if (pending !== null && (pending.localRevision <= sent.localRevision || canonicalBody(pending.text) === base.body)) pending = null;
  const next: DraftRecord = {
    ...current,
    base,
    pending,
    inFlight: null,
    acceptedLocalRevision: Math.max(current.acceptedLocalRevision, sent.localRevision),
    updatedAt: now,
  };
  return {
    next,
    result:
      pending === null
        ? { outcome: 'accepted', localRevision: sent.localRevision }
        : { outcome: 'accepted-newer-pending', localRevision: sent.localRevision, pendingLocalRevision: pending.localRevision },
  };
}

/** The send's outcome could not be established: hold it as unknown, keeping its ID for receipt recovery. */
export function markUnknown(current: DraftRecord, operationId: string, receiptState: string | undefined, now: string): Step<{ marked: boolean }> {
  const sent = current.inFlight;
  if (sent === null || sent.operationId !== operationId) return { next: null, result: { marked: false } };
  return {
    next: { ...current, inFlight: { ...sent, state: 'unknown', ...(receiptState === undefined ? {} : { receiptState }) }, updatedAt: now },
    result: { marked: true },
  };
}

/**
 * The send definitely did not change the graph: refused before anything was
 * reserved, or rejected by a durable receipt. The in-flight intent is cleared;
 * the pending text stays. With a hold, the draft waits for reconciliation; a
 * conflict additionally retains the sent text as a recovery copy.
 */
export function settleNotApplied(
  current: DraftRecord,
  operationId: string,
  hold: DraftHold | null,
  now: string,
): Step<{ settled: boolean; recoveryId: string | null }> {
  const sent = current.inFlight;
  if (sent === null || sent.operationId !== operationId) return { next: null, result: { settled: false, recoveryId: null } };
  let record: DraftRecord = { ...current, inFlight: null, hold: hold ?? current.hold, updatedAt: now };
  let recoveryId: string | null = null;
  if (hold !== null && (hold.reason === 'conflict' || hold.reason === 'base-changed')) {
    const added = addRecovery(
      record,
      {
        text: sent.text,
        reason: 'conflict',
        displacedBy: { operationId, ...(hold.current?.bodyVersion === undefined ? {} : { bodyVersion: hold.current.bodyVersion }) },
        localRevision: sent.localRevision,
      },
      now,
    );
    record = added.record;
    recoveryId = added.id;
  }
  return { next: record, result: { settled: true, recoveryId } };
}

/**
 * Hold the draft for reconciliation. The pending text stays where it is; for a
 * moved base or generation it is additionally retained as a recovery copy
 * naming what moved, so a later explicit reconciliation cannot lose it.
 */
export function hold(current: DraftRecord, held: DraftHold, now: string): Step<{ recoveryId: string | null }> {
  let record: DraftRecord = { ...current, hold: held, updatedAt: now };
  let recoveryId: string | null = null;
  const text = current.pending?.text;
  if (text !== undefined && (held.reason === 'base-changed' || held.reason === 'generation-changed')) {
    const added = addRecovery(
      record,
      {
        text,
        reason: held.reason,
        displacedBy: {
          ...(held.current?.bodyVersion === undefined ? {} : { bodyVersion: held.current.bodyVersion }),
          ...(held.current?.generation === undefined ? {} : { generation: held.current.generation }),
        },
        localRevision: current.pending!.localRevision,
      },
      now,
    );
    record = added.record;
    recoveryId = added.id;
  }
  if (
    current.hold !== null &&
    current.hold.reason === held.reason &&
    current.hold.code === held.code &&
    JSON.stringify(current.hold.current ?? null) === JSON.stringify(held.current ?? null) &&
    record.recoveries === current.recoveries
  ) {
    return { next: null, result: { recoveryId } };
  }
  return { next: record, result: { recoveryId } };
}

/** Lift a hold that was about reachability (access, suspension) once the server answers again at the recorded base. */
export function clearTransientHold(current: DraftRecord, now: string): Step<{ cleared: boolean }> {
  if (current.hold === null || (current.hold.reason !== 'access' && current.hold.reason !== 'suspended')) {
    return { next: null, result: { cleared: false } };
  }
  return { next: { ...current, hold: null, updatedAt: now }, result: { cleared: true } };
}

/**
 * Explicit reconciliation: move the draft onto a newly inspected server state.
 *
 * The base and generation become `onto`; the hold is lifted. Nothing is lost
 * doing it: a send whose outcome was never settled is retained as an
 * `unresolved-send` recovery copy naming its operation ID (its receipt can
 * still be asked for; its late ACK will no longer match anything), and pending
 * text that `text` replaces is retained as a `replaced` copy. Without `text`,
 * the pending text is kept and becomes pending against the new base.
 */
export function rebase(current: DraftRecord, onto: DraftBase, text: string | undefined, now: string): Step<{ localRevision: number }> {
  let record: DraftRecord = { ...current };
  if (current.inFlight !== null) {
    record = addRecovery(
      record,
      {
        text: current.inFlight.text,
        reason: 'unresolved-send',
        displacedBy: { operationId: current.inFlight.operationId },
        localRevision: current.inFlight.localRevision,
      },
      now,
    ).record;
  }
  let pending = current.pending;
  let localRevision = current.localRevision;
  if (text !== undefined) {
    if (pending !== null && pending.text !== text) {
      record = addRecovery(record, { text: pending.text, reason: 'replaced', displacedBy: { bodyVersion: onto.bodyVersion }, localRevision: pending.localRevision }, now).record;
    }
    localRevision += 1;
    pending = { text, localRevision, savedAt: now };
  }
  if (pending !== null && canonicalBody(pending.text) === onto.body) pending = null;
  return {
    next: { ...record, base: onto, pending, localRevision, inFlight: null, hold: null, updatedAt: now },
    result: { localRevision },
  };
}

/** Explicit Discard of one recovery copy. Nothing else ever removes one. */
export function discardRecovery(current: DraftRecord, recoveryId: string, now: string): Step<{ text: string }> {
  const copy = current.recoveries.find((r) => r.id === recoveryId);
  if (copy === undefined) throw new DraftError(`no recovery copy ${recoveryId} on this draft`, ORK_DRAFT_NOT_FOUND);
  return { next: { ...current, recoveries: current.recoveries.filter((r) => r.id !== recoveryId), updatedAt: now }, result: { text: copy.text } };
}
