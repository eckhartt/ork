import type { Receipt } from '@ork/core/remote';
import { canonicalBody } from '@ork/core/types';
import type { RemoteGraphBridge } from './bridge.js';
import { refOfKey } from './keys.js';
import type { RemotePlane } from './plane.js';

/**
 * Durable drafts for a migrated graph, as the editor's draft store reaches
 * them (`01M44WRMWZ`; specification `01M44SZ5ZZ` §6 and §8; the approved
 * `DraftSaver` of `01M44WRFQP`).
 *
 * The record — base, exact pending text, local and persistence revisions,
 * in-flight intent, recovery copies, hold — lives in ClientPersistence on
 * this device, written by the CLI's bridge process under the device lock.
 * The page never holds the authoritative copy: it asks the bridge to save
 * (`edit`, durable before it returns), to send (`submit`, intent durable
 * before the request), to reconcile after a reconnect, or to rebase
 * explicitly, and shows what the record then says.
 *
 * The shapes below are the record as it crosses the bridge; they mirror
 * `@ork/core/client-persistence`'s, which the webview cannot import.
 */

export interface RemoteDraftBase {
  generation: string;
  body: string;
  bodyVersion: string;
}

export interface RemoteRecoveryCopy {
  id: string;
  text: string;
  reason: string;
  displacedBy: { persistenceRevision?: number; bodyVersion?: string; generation?: string; operationId?: string };
  createdAt: string;
}

export interface RemoteDraftHold {
  reason: 'conflict' | 'base-changed' | 'generation-changed' | 'frozen' | 'missing' | 'suspended' | 'access' | 'refused';
  code: string;
  message: string;
  at: string;
  current?: { generation?: string; body?: string; bodyVersion?: string };
}

export interface RemoteDraftRecord {
  serviceId: string;
  graphId: string;
  nodeId: string;
  base: RemoteDraftBase;
  localRevision: number;
  acceptedLocalRevision: number;
  pending: { text: string; localRevision: number; savedAt: string } | null;
  inFlight: {
    operationId: string;
    text: string;
    localRevision: number;
    state: 'sending' | 'unknown';
    base: { generation: string; bodyVersion: string };
    receiptState?: string;
  } | null;
  hold: RemoteDraftHold | null;
  recoveries: RemoteRecoveryCopy[];
  updatedAt: string;
}

export interface RemoteDraftView {
  revision: number;
  record: RemoteDraftRecord | null;
  status: 'none' | 'clean' | 'local' | 'pending' | 'unknown' | 'accepted' | 'conflict' | 'held';
}

export type RemoteSaveOutcome =
  | { outcome: 'accepted'; operationId: string; receipt: Receipt; newerPending: boolean; view: RemoteDraftView }
  | { outcome: 'local'; reason: 'offline' | 'nothing-to-send'; view: RemoteDraftView }
  | { outcome: 'pending' | 'unknown'; operationId: string; view: RemoteDraftView }
  | { outcome: 'conflict' | 'held'; hold: RemoteDraftHold; view: RemoteDraftView };

export type RemoteLocalSave =
  | { outcome: 'saved'; localRevision: number; view: RemoteDraftView }
  | { outcome: 'stale'; recoveryId: string | null; view: RemoteDraftView };

/** What the draft store needs for a migrated graph's node. Every call is durable or rejects. */
export interface RemoteDraftPort {
  /** The authority generation of the snapshot on screen for `scope`, or null. */
  generationOf(scope: string): string | null;
  view(scope: string, nodeId: string): Promise<RemoteDraftView>;
  recordBase(scope: string, nodeId: string, base: RemoteDraftBase): Promise<{ recorded: boolean; view: RemoteDraftView }>;
  edit(scope: string, nodeId: string, text: string, expectedRevision: number): Promise<RemoteLocalSave>;
  submit(scope: string, nodeId: string): Promise<RemoteSaveOutcome>;
  reconcile(scope: string, nodeId: string): Promise<RemoteSaveOutcome>;
  rebase(scope: string, nodeId: string, text?: string): Promise<RemoteDraftView>;
  discardRecovery(scope: string, nodeId: string, recoveryId: string): Promise<RemoteDraftView>;
  /** Every durable draft this device holds for the graph. */
  list(scope: string): Promise<Array<{ revision: number; record: RemoteDraftRecord }>>;
}

/** The port over the native bridge, for the graphs a plane has open. */
export function planeDraftPort(plane: RemotePlane, bridge: RemoteGraphBridge = plane.bridge): RemoteDraftPort {
  const refFor = (scope: string) => {
    const entry = plane.entry(scope);
    if (entry !== undefined) return entry.ref;
    throw Object.assign(new Error(`${refOfKey(scope) === null ? scope : 'this graph'} is not open in this window; nothing was saved`), {
      code: 'ORK_NOT_FOUND',
    });
  };
  return {
    generationOf: (scope) => plane.entry(scope)?.generation ?? null,
    view: (scope, nodeId) => bridge.draft(refFor(scope), nodeId, 'view'),
    recordBase: (scope, nodeId, base) => bridge.draft(refFor(scope), nodeId, 'recordBase', { base }),
    edit: (scope, nodeId, text, expectedRevision) => bridge.draft(refFor(scope), nodeId, 'edit', { text, expectedRevision }),
    submit: (scope, nodeId) => bridge.draft(refFor(scope), nodeId, 'submit'),
    reconcile: (scope, nodeId) => bridge.draft(refFor(scope), nodeId, 'reconcile'),
    rebase: (scope, nodeId, text) => bridge.draft(refFor(scope), nodeId, 'rebase', text === undefined ? {} : { text }),
    discardRecovery: (scope, nodeId, recoveryId) => bridge.draft(refFor(scope), nodeId, 'discardRecovery', { recoveryId }),
    list: async (scope) => {
      const ref = refFor(scope);
      const listed = await bridge.drafts<{ drafts: Array<{ revision: number; record: RemoteDraftRecord }> }>(ref);
      return listed.drafts;
    },
  };
}

/** The text a record shows: its pending text, else the body it is based on. */
export function shownText(record: RemoteDraftRecord | null): string | null {
  if (record === null) return null;
  return canonicalBody(record.pending?.text ?? record.base.body);
}

/**
 * Did the record move only by this window's own send and settle steps since
 * `basis`? Those never change the text a record shows — a begun send keeps
 * the pending text, an acknowledgement turns it into the base, a refusal or
 * hold keeps it — so the same shown text means no other writer replaced it.
 * A foreign writer (another window, the CLI) that saved different text is
 * not this, and its text is never written over.
 */
export function movedOnlyByOwnSteps(basis: RemoteDraftRecord | null, current: RemoteDraftRecord | null): boolean {
  return basis !== null && current !== null && shownText(basis) === shownText(current);
}

const OWN_STEP_RETRIES = 4;

/**
 * Make `text` durable on this device, written against the record this window
 * last saw (`basis` at persistence revision `persisted`).
 *
 * A send of this draft may be in flight in another bridge process: its intent
 * and its settlement each advance the persistence revision, so a save named
 * at `persisted` can be stale for no reason but the window's own send. That
 * case is recognised by `movedOnlyByOwnSteps`; the save is then made at the
 * current revision, and the stale-writer copy the refused attempt kept of this
 * very text is discarded — it is the text being saved, so nothing is lost. A
 * genuine foreign writer leaves its text in place and this text as a
 * recovery copy, exactly as before.
 *
 * Never waits on the network: every step is a local durable write.
 */
export async function saveDurably(
  port: Pick<RemoteDraftPort, 'edit' | 'discardRecovery'>,
  scope: string,
  nodeId: string,
  text: string,
  basis: RemoteDraftRecord | null,
  persisted: number,
): Promise<RemoteLocalSave> {
  let saved = await port.edit(scope, nodeId, text, persisted);
  for (let attempt = 0; attempt < OWN_STEP_RETRIES; attempt += 1) {
    if (saved.outcome !== 'stale') return saved;
    const current = saved.view.record;
    if (!movedOnlyByOwnSteps(basis, current)) return saved;
    let view = saved.view;
    const kept = saved.recoveryId;
    const copy = kept === null ? undefined : current?.recoveries.find((r) => r.id === kept);
    if (copy !== undefined && copy.reason === 'stale-writer' && copy.text === text) {
      view = await port.discardRecovery(scope, nodeId, copy.id);
    }
    saved = await port.edit(scope, nodeId, text, view.revision);
  }
  return saved;
}
