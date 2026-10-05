import { requestDigest, validateArgs, type Receipt } from '../remote/contract.js';
import { RemoteError, type GraphRead, type WriteCommitted } from '../remote/remoteClient.js';
import { OrkError } from '../types.js';
import {
  ORK_DRAFT_NO_BASE,
  acknowledge,
  beginSend,
  clearTransientHold,
  discardRecovery,
  draftStatus,
  hold,
  isSettled,
  makeBase,
  markUnknown,
  rebase,
  recordBase,
  saveLocal,
  settleNotApplied,
  type DraftBase,
  type DraftHold,
  type DraftInFlight,
  type DraftKey,
  type DraftRecord,
  type DraftStatus,
  type HoldReason,
  type LocalSave,
} from './drafts.js';
import type { DraftPersistence } from './draftStore.js';

/**
 * The reusable editor saver (ticket `01M44WRFQP`; specification `01M44SZ5ZZ`
 * §6 and §8): one draft, its durable record, and the shared RemoteClient.
 * The CLI uses it for offline body saves and `ork remote draft`; the desktop
 * integration slice drives the same class through its native bridge.
 *
 * ## The order of durability and network
 *
 * - `edit` is a local save and nothing else. It returns only after the record
 *   is durably written; if it throws, nothing may be shown as saved.
 * - `submit` durably records the in-flight intent — operation ID, exact text,
 *   local revision, base, generation, digest and the validated arguments —
 *   and only then sends. A record that cannot be written means nothing is sent.
 * - The answer settles the record: a committed receipt acknowledges exactly
 *   the sent local revision (`acknowledge`); a definite refusal or rejection
 *   clears the intent and, where reconciliation is needed, holds the draft; a
 *   lost or ambiguous answer marks it unknown under its original ID.
 *
 * There is no unload-time request: a window that closes leaves its text and
 * intent on disk, and the next `reconcile` picks them up.
 *
 * ## Reconnect (`reconcile`)
 *
 * 1. An in-flight save is settled by its original receipt first. A missing
 *    receipt permits an identical retry under the same ID only while the
 *    authority generation is the one it was sent under; otherwise the draft is
 *    held. Never a fresh ID.
 * 2. The node's body is read again for the current generation and version.
 * 3. A changed generation or a body that moved off the recorded base holds the
 *    draft and retains its text as recovery text. Nothing is restamped.
 * 4. Only a same-generation draft whose base still matches is sent.
 *
 * Moving a held draft onto the current server state is the explicit `rebase`.
 */

/** The part of RemoteClient a saver uses. `RemoteClient` satisfies it. */
export interface DraftTransport {
  readonly serviceId: string;
  body(graphId: string, nodeId: string): Promise<GraphRead<{ nodeId: string; body: string; bodyVersion: string; versions: Record<string, unknown> }>>;
  write(graphId: string, name: 'setBody', args: Record<string, unknown>): Promise<WriteCommitted<Record<string, unknown>>>;
  operationStatus(graphId: string, operationId: string): Promise<GraphRead<{ receipt: Receipt }>>;
}

export interface DraftView {
  key: DraftKey;
  /** The persistence revision a later `edit` names. 0 when there is no record. */
  revision: number;
  record: DraftRecord | null;
  status: DraftStatus | 'none';
}

export type SaveOutcome =
  /** The service committed the sent text. */
  | { outcome: 'accepted'; operationId: string; receipt: Receipt; newerPending: boolean; view: DraftView }
  /** Saved on this device only: the service could not be reached, or there was nothing to send. */
  | { outcome: 'local'; reason: 'offline' | 'nothing-to-send'; view: DraftView }
  /** A save is in flight from elsewhere, or its outcome is unknown and must be recovered by receipt. */
  | { outcome: 'pending' | 'unknown'; operationId: string; view: DraftView }
  /** The draft needs explicit reconciliation; nothing more is sent. */
  | { outcome: 'conflict' | 'held'; hold: DraftHold; view: DraftView };

export interface DraftSaverOptions {
  store: DraftPersistence;
  transport: DraftTransport;
  key: DraftKey;
  /** A fresh operation ID for a new request. Default: a random UUID. */
  newOperationId?: () => string;
  now?: () => string;
}

const OFFLINE_CODES: ReadonlySet<string> = new Set(['ORK_UNAVAILABLE', 'ORK_RECOVERY_REQUIRED']);

/** A refusal that only says "not now": nothing was written, and nothing about the draft needs reconciling. */
export function isOffline(err: unknown): boolean {
  return err instanceof RemoteError && err.outcome === 'refused' && OFFLINE_CODES.has(err.code);
}

const HOLD_FOR: Record<string, HoldReason> = {
  ORK_BODY_CONFLICT: 'conflict',
  ORK_STALE_GENERATION: 'generation-changed',
  ORK_FROZEN: 'frozen',
  ORK_NOT_FOUND: 'missing',
  ORK_GRAPH_NOT_FOUND: 'missing',
  ORK_GRAPH_SUSPENDED: 'suspended',
  ORK_UNAUTHENTICATED: 'access',
  ORK_SCOPE_DENIED: 'access',
  ORK_CREDENTIAL_UNAVAILABLE: 'access',
  ORK_SERVICE_MISMATCH: 'access',
};

/** The hold a definite refusal or rejection puts on a draft, with whatever current state it carried. */
export function holdFor(code: string, message: string, now: string, facts: { details?: Record<string, unknown>; generation?: string } = {}): DraftHold {
  const d = facts.details ?? {};
  const current: NonNullable<DraftHold['current']> = {};
  const generation = typeof d.currentGeneration === 'string' ? d.currentGeneration : facts.generation;
  if (generation !== undefined) current.generation = generation;
  if (code === 'ORK_BODY_CONFLICT') {
    if (typeof d.body === 'string') current.body = d.body;
    if (typeof d.bodyVersion === 'string') current.bodyVersion = d.bodyVersion;
  }
  return {
    reason: HOLD_FOR[code] ?? 'refused',
    code,
    message,
    at: now,
    ...(Object.keys(current).length === 0 ? {} : { current }),
  };
}

export class DraftSaver {
  readonly key: DraftKey;
  private readonly store: DraftPersistence;
  private readonly transport: DraftTransport;
  private readonly newOperationId: () => string;
  private readonly now: () => string;

  constructor(options: DraftSaverOptions) {
    this.key = options.key;
    this.store = options.store;
    this.transport = options.transport;
    this.newOperationId = options.newOperationId ?? (() => globalThis.crypto.randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    // A draft is saved only to the service that owns it.
    if (this.transport.serviceId !== this.key.serviceId) {
      throw new OrkError(
        `this draft belongs to service ${this.key.serviceId}, not ${this.transport.serviceId}; nothing will be sent`,
        'ORK_SERVICE_MISMATCH',
      );
    }
  }

  // ── local ───────────────────────────────────────────────────────────

  view(): DraftView {
    const read = this.store.read(this.key);
    if (read.state === 'refused') throw new OrkError(`the draft record could not be read (${read.reason})`, read.code);
    if (read.state === 'absent') return { key: this.key, revision: 0, record: null, status: 'none' };
    return { key: this.key, revision: read.revision, record: read.record, status: draftStatus(read.record) };
  }

  private viewOf(revision: number, record: DraftRecord | null): DraftView {
    return { key: this.key, revision, record, status: record === null ? 'none' : draftStatus(record) };
  }

  /** Record the server state this draft may be written against (creates or fast-forwards a settled record only). */
  recordBase(base: DraftBase): { recorded: boolean; view: DraftView } {
    const u = this.store.update(this.key, (cur) => recordBase(cur, this.key, base, this.now()));
    return { recorded: u.result.recorded, view: this.viewOf(u.revision, u.record) };
  }

  /**
   * A local save of `text` by a writer that last read revision
   * `expectedRevision`. Durable when it returns; throws when it is not.
   * A stale writer's text is kept as a recovery copy and it must reload.
   */
  edit(text: string, expectedRevision: number, options: { retainReplaced?: boolean } = {}): LocalSave & { view: DraftView } {
    const u = this.store.update(this.key, (cur, revision) => saveLocal(cur, revision, expectedRevision, text, this.now(), options));
    return { ...u.result, view: this.viewOf(u.revision, u.record) };
  }

  /** The exact text of a recovery copy. Copy never removes it. */
  copyRecovery(recoveryId: string): string {
    const copy = this.view().record?.recoveries.find((r) => r.id === recoveryId);
    if (copy === undefined) throw new OrkError(`no recovery copy ${recoveryId} on this draft`, 'ORK_DRAFT_NOT_FOUND');
    return copy.text;
  }

  /** Explicitly discard one recovery copy. */
  discardRecovery(recoveryId: string): DraftView {
    const u = this.store.update(this.key, (cur) => {
      if (cur === null) throw new OrkError('there is no draft for this node', 'ORK_DRAFT_NOT_FOUND');
      return discardRecovery(cur, recoveryId, this.now());
    });
    return this.viewOf(u.revision, u.record);
  }

  // ── network ─────────────────────────────────────────────────────────

  /**
   * Send the pending text. The intent is durable before the request leaves;
   * a draft that is held, already in flight or has nothing pending sends nothing.
   */
  async submit(): Promise<SaveOutcome> {
    const operationId = this.newOperationId();
    type Begin = { kind: 'send'; inFlight: DraftInFlight } | { kind: 'not-sent' };
    const u = this.store.update<Begin>(this.key, (cur) => {
      if (cur === null) throw new OrkError('no base is recorded for this node on this device', ORK_DRAFT_NO_BASE);
      if (cur.hold !== null || cur.inFlight !== null || cur.pending === null) return { next: null, result: { kind: 'not-sent' } };
      const args = validateArgs('setBody', {
        operationId,
        expectGeneration: cur.base.generation,
        nodeId: cur.nodeId,
        body: cur.pending.text,
        expectBodyVersion: cur.base.bodyVersion,
      });
      const digest = requestDigest(cur.graphId, 'setBody', args);
      const step = beginSend(cur, operationId, args, digest, this.now());
      return { next: step.next, result: { kind: 'send', inFlight: step.result } };
    });
    if (u.result.kind === 'not-sent') return this.notSent(this.viewOf(u.revision, u.record));
    return this.send(u.result.inFlight);
  }

  /** Why nothing was sent, as an outcome. */
  private notSent(view: DraftView): SaveOutcome {
    const record = view.record!;
    if (record.hold !== null) return { outcome: record.hold.reason === 'conflict' || record.hold.reason === 'base-changed' ? 'conflict' : 'held', hold: record.hold, view };
    if (record.inFlight !== null) return { outcome: record.inFlight.state === 'unknown' ? 'unknown' : 'pending', operationId: record.inFlight.operationId, view };
    return { outcome: 'local', reason: 'nothing-to-send', view };
  }

  /** Send a recorded in-flight request — first time or identical retry, always under its own ID. */
  private async send(inFlight: DraftInFlight): Promise<SaveOutcome> {
    const { operationId } = inFlight;
    let answer: WriteCommitted<Record<string, unknown>>;
    try {
      answer = await this.transport.write(this.key.graphId, 'setBody', inFlight.args);
    } catch (err) {
      return this.settleFailure(operationId, err);
    }
    return this.accepted(operationId, answer.receipt);
  }

  private accepted(operationId: string, receipt: Receipt): SaveOutcome {
    const u = this.store.update(this.key, (cur) => {
      if (cur === null) return { next: null, result: { outcome: 'ignored' as const } };
      return acknowledge(cur, operationId, receipt.generation, this.now());
    });
    const view = this.viewOf(u.revision, u.record);
    return { outcome: 'accepted', operationId, receipt, newerPending: u.result.outcome === 'accepted-newer-pending', view };
  }

  private settleFailure(operationId: string, err: unknown): SaveOutcome {
    const now = this.now();
    if (!(err instanceof RemoteError) || err.outcome === 'unknown') {
      const receiptState = err instanceof RemoteError ? err.receipt?.state : undefined;
      const u = this.store.update(this.key, (cur) => (cur === null ? { next: null, result: { marked: false } } : markUnknown(cur, operationId, receiptState, now)));
      return { outcome: 'unknown', operationId, view: this.viewOf(u.revision, u.record) };
    }
    // Refused before anything was reserved, or durably rejected: definite.
    const held = isOffline(err) ? null : holdFor(err.code, err.message, now, { details: err.details, ...(err.generation === undefined ? {} : { generation: err.generation }) });
    const u = this.store.update(this.key, (cur) => (cur === null ? { next: null, result: { settled: false, recoveryId: null } } : settleNotApplied(cur, operationId, held, now)));
    const view = this.viewOf(u.revision, u.record);
    if (held === null) return { outcome: 'local', reason: 'offline', view };
    return { outcome: held.reason === 'conflict' ? 'conflict' : 'held', hold: view.record?.hold ?? held, view };
  }

  private applyHold(held: DraftHold): DraftView {
    const u = this.store.update(this.key, (cur) => (cur === null ? { next: null, result: { recoveryId: null } } : hold(cur, held, this.now())));
    return this.viewOf(u.revision, u.record);
  }

  private heldOutcome(view: DraftView): SaveOutcome {
    const h = view.record!.hold!;
    return { outcome: h.reason === 'conflict' || h.reason === 'base-changed' ? 'conflict' : 'held', hold: h, view };
  }

  /**
   * Settle an in-flight save by its original receipt. Answers `null` when the
   * save is settled and reconciliation may continue, or the outcome to stop at.
   */
  private async settleInFlight(inFlight: DraftInFlight, allowRetry: boolean): Promise<SaveOutcome | null> {
    const { operationId } = inFlight;
    const now = this.now();
    let receipt: Receipt;
    try {
      receipt = (await this.transport.operationStatus(this.key.graphId, operationId)).result.receipt;
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'ORK_OPERATION_NOT_FOUND') {
        // Not proof nothing ran — only an identical retry on the same live
        // generation may follow, never a fresh ID.
        if (!allowRetry) return this.markedUnknown(operationId, undefined);
        let generation: string | undefined;
        try {
          generation = (await this.transport.body(this.key.graphId, this.key.nodeId)).generation;
        } catch (readErr) {
          return this.readFailure(readErr, operationId);
        }
        if (generation !== undefined && generation === inFlight.base.generation) return this.send(inFlight);
        this.markedUnknown(operationId, undefined);
        return this.heldOutcome(
          this.applyHold({
            reason: 'generation-changed',
            code: 'ORK_STALE_GENERATION',
            message: `save ${operationId} has no receipt and the authority generation is no longer the one it was sent under; it is not resent`,
            at: now,
            ...(generation === undefined ? {} : { current: { generation } }),
          }),
        );
      }
      return this.readFailure(err, operationId);
    }
    if (receipt.state === 'committed') {
      this.accepted(operationId, receipt);
      return null;
    }
    if (receipt.state === 'rejected') {
      const code = receipt.errorCode ?? 'ORK_REJECTED';
      const held = holdFor(code, `save ${operationId} was rejected (${code})`, now, { generation: receipt.generation });
      this.store.update(this.key, (cur) => (cur === null ? { next: null, result: { settled: false, recoveryId: null } } : settleNotApplied(cur, operationId, held, now)));
      return null;
    }
    return this.markedUnknown(operationId, receipt.state);
  }

  private markedUnknown(operationId: string, receiptState: string | undefined): SaveOutcome {
    const now = this.now();
    const u = this.store.update(this.key, (cur) => (cur === null ? { next: null, result: { marked: false } } : markUnknown(cur, operationId, receiptState, now)));
    return { outcome: 'unknown', operationId, view: this.viewOf(u.revision, u.record) };
  }

  /** A read failed while reconciling: offline stops quietly; anything definite holds the draft. */
  private readFailure(err: unknown, operationId?: string): SaveOutcome {
    if (operationId !== undefined) {
      // An in-flight save that could not be settled is unknown until it is.
      const out = this.markedUnknown(operationId, undefined);
      if (isOffline(err) || !(err instanceof RemoteError)) return out;
    }
    if (isOffline(err) || !(err instanceof RemoteError)) return { outcome: 'local', reason: 'offline', view: this.view() };
    return this.heldOutcome(this.applyHold(holdFor(err.code, err.message, this.now(), { details: err.details, ...(err.generation === undefined ? {} : { generation: err.generation }) })));
  }

  /**
   * Reconnect: settle the in-flight save by its original receipt, read the
   * current body and generation, compare the base, and send only a
   * same-generation draft whose base still matches.
   */
  async reconcile(): Promise<SaveOutcome> {
    let view = this.view();
    if (view.record === null) throw new OrkError('no base is recorded for this node on this device', ORK_DRAFT_NO_BASE);
    if (view.record.inFlight !== null) {
      const stop = await this.settleInFlight(view.record.inFlight, true);
      if (stop !== null) return stop;
    }
    let current: Awaited<ReturnType<DraftTransport['body']>>;
    try {
      current = await this.transport.body(this.key.graphId, this.key.nodeId);
    } catch (err) {
      return this.readFailure(err);
    }
    const generation = current.generation;
    if (generation === undefined) return { outcome: 'local', reason: 'offline', view: this.view() };
    const base = makeBase(generation, current.result.body, current.result.bodyVersion);
    const now = this.now();
    const u = this.store.update(this.key, (cur) => {
      if (cur === null) return recordBase(cur, this.key, base, now);
      if (isSettled(cur)) return recordBase(cur, this.key, base, now);
      if (cur.inFlight !== null) return { next: null, result: {} };
      const shown = { generation, body: base.body, bodyVersion: base.bodyVersion };
      if (cur.base.generation !== generation) {
        return hold(cur, { reason: 'generation-changed', code: 'ORK_STALE_GENERATION', message: 'the authority generation changed; reconcile this draft against the current body', at: now, current: shown }, now);
      }
      if (cur.base.bodyVersion !== base.bodyVersion) {
        if (cur.hold !== null && cur.hold.reason === 'conflict') return hold(cur, { ...cur.hold, current: shown }, now);
        return hold(cur, { reason: 'base-changed', code: 'ORK_BODY_CONFLICT', message: 'the body changed on the service since this draft was based on it', at: now, current: shown }, now);
      }
      return clearTransientHold(cur, now);
    });
    view = this.viewOf(u.revision, u.record);
    const record = view.record!;
    if (record.hold !== null) return this.heldOutcome(view);
    if (record.inFlight !== null) return this.notSent(view);
    if (record.pending === null) return { outcome: 'local', reason: 'nothing-to-send', view };
    return this.submit();
  }

  /**
   * Explicit reconciliation onto the current server state. A save in flight is
   * first settled by its receipt where one exists; whatever is still unsettled,
   * and any pending text that `text` replaces, is retained as recovery text.
   */
  async rebase(text?: string): Promise<DraftView> {
    const before = this.view();
    if (before.record === null) throw new OrkError('no base is recorded for this node on this device', ORK_DRAFT_NO_BASE);
    if (before.record.inFlight !== null) {
      const stop = await this.settleInFlight(before.record.inFlight, false);
      if (stop !== null && stop.outcome === 'local' && stop.reason === 'offline') {
        throw new OrkError('the service could not be reached to reconcile this draft; nothing was changed', 'ORK_UNAVAILABLE');
      }
    }
    const current = await this.transport.body(this.key.graphId, this.key.nodeId);
    if (current.generation === undefined) throw new OrkError('the service did not name its authority generation; nothing was changed', 'ORK_UNAVAILABLE');
    const onto = makeBase(current.generation, current.result.body, current.result.bodyVersion);
    const u = this.store.update(this.key, (cur) => {
      if (cur === null) throw new OrkError('there is no draft for this node', 'ORK_DRAFT_NOT_FOUND');
      return rebase(cur, onto, text, this.now());
    });
    return this.viewOf(u.revision, u.record);
  }
}
