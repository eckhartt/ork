import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';

import { canonicalBody } from '../body.js';
import { sameGraph, type GraphRef } from '../clientPersistence/deviceState.js';
import { openDraftStore } from '../clientPersistence/draftStore.js';
import { makeBase, recordBase, saveLocal, type DraftKey, type DraftRecord, type RecoveryCopy } from '../clientPersistence/drafts.js';
import type { ClientPersistence, RecordReader } from '../clientPersistence/store.js';
import { canonicalJson } from '../remote/canonical.js';
import type { GraphAssociation } from '../remote/profiles.js';
import { writeDaemonRetirement, type DaemonRetirement } from '../retirement.js';
import { OrkError } from '../types.js';
import type { GlobalPreferences, GraphPresentation, OpenEntry, TabSnapshot } from '../viewState.js';
import { listLegacyDrafts, type LegacyDraft } from './legacyDrafts.js';
import { readStoppedLegacyState, snapshotDigest, type LegacyDeviceSnapshot } from './legacyState.js';
import { listHandoverRecords, resumeComplete } from './record.js';

/**
 * The one-time device-state conversion (specification `01M44SZ5ZZ` §8):
 * "Preserve validated preferences, open/selection and per-repository views
 * through explicit graph associations; preserve unmapped entries as
 * unavailable historical state. Keep the old database recoverable. … Do not
 * delete claims, caches, drafts or historical associations. Historical tether
 * state never becomes active liveness."
 *
 * Inputs: a consistent stopped-daemon read (`readStoppedLegacyState`, which
 * holds the election lock across this whole conversion), the device's
 * explicit checkout associations, and the old application's flushed drafts
 * (`legacy-draft` records). Nothing is inferred: a registration maps to a
 * graph only when exactly one association names its checkout (or a directory
 * above it, the same walk routing uses).
 *
 * Output, all through ClientPersistence:
 *
 * - the device state document — open graphs, selection (only if it is in the
 *   converted open set), all five preferences — written only onto an empty
 *   device state (or one this same conversion wrote) — or onto exactly the
 *   state an earlier, abandoned handover's conversion wrote, once this device
 *   resumed its original authority on the server's proof (another attempt
 *   after abandonment; that conversion's record keeps its plan verbatim);
 * - a view per mapped graph — tabs and presentation — never over an existing
 *   one;
 * - a `DraftRecord` per mapped flushed draft whose text differs from its
 *   base, recorded against a pre-activation placeholder generation so the
 *   first reconnect *holds* it for explicit reconciliation instead of
 *   restamping it;
 * - and the conversion record: the plan, its digest, the source database's
 *   identity, and every entry it could not map, kept verbatim as
 *   unavailable historical state (unmapped and legacy-recent open entries,
 *   unmapped views and refused tabs, tethers, unmapped or base-less drafts).
 *
 * Then the daemon is retired in the same lock hold: nothing could start it
 * between the read and the retirement.
 *
 * Idempotent: the plan is recorded first; a rerun over the same stopped
 * state re-applies it, skipping what is already there and refusing anything
 * that is there and different.
 */

export const LEGACY_CONVERSION_KIND = 'legacy-conversion';
export const ORK_HANDOVER_CONVERTED = 'ORK_HANDOVER_CONVERTED';

/** The generation a converted draft's base records: never a live one, so reconnect holds it. */
export function preActivationGeneration(handoverId: string): string {
  return `handover-pre-activation:${handoverId}`;
}

export interface ConversionPlan {
  v: 1;
  handoverId: string;
  snapshotDigest: string;
  source: LegacyDeviceSnapshot['source'];
  state: { open: GraphRef[]; selected: GraphRef | null; preferences: GlobalPreferences };
  mapped: Array<{ registrationId: string; checkout: string; serviceId: string; graphId: string; profileId: string }>;
  views: Array<{ ref: GraphRef; registrationId: string; tabs: TabSnapshot | null; presentation: GraphPresentation }>;
  drafts: Array<{ key: DraftKey; legacy: { checkout: string; nodeId: string; captureId: string }; text: string; base: { body: string; bodyVersion: string }; recoveries: Array<{ text: string; reason: string }> }>;
  historical: {
    note: string;
    open: Array<{ entry: OpenEntry; reason: string; checkout: string | null }>;
    openRefused: LegacyDeviceSnapshot['application']['openRefused'];
    selected: { entry: OpenEntry; reason: string } | null;
    registrations: Array<{ registrationId: string; checkout: string; displayName: string; reason: string }>;
    legacyRecents: LegacyDeviceSnapshot['legacyRecents'];
    views: Array<{ registrationId: string; reason: string; tabs: TabSnapshot | null; presentation: GraphPresentation }>;
    refusedTabs: Array<{ registrationId: string; reason: string; stored: string }>;
    quarantinedTabs: Array<{ registrationId: string; stored: string }>;
    tethers: LegacyDeviceSnapshot['tethers'];
    drafts: Array<{ checkout: string; nodeId: string; captureId: string; reason: string }>;
    preferencesStored: string | null;
  };
  /** Flushed drafts whose text already equals their base: nothing pending to carry. */
  cleanDrafts: Array<{ checkout: string; nodeId: string }>;
}

export interface ConversionRecord {
  v: 1;
  handoverId: string;
  digest: string;
  status: 'converting' | 'converted';
  plan: ConversionPlan;
  recordedAt: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const readConversion: RecordReader<ConversionRecord> = (value) => {
  if (!isRecord(value) || value.v !== 1 || typeof value.handoverId !== 'string' || typeof value.digest !== 'string' || !isRecord(value.plan)) {
    return { ok: false, reason: 'not a conversion record' };
  }
  if (value.status !== 'converting' && value.status !== 'converted') return { ok: false, reason: 'unknown conversion status' };
  return { ok: true, value: value as unknown as ConversionRecord };
};

export function readConversionRecord(store: ClientPersistence, handoverId: string): ConversionRecord | null {
  const read = store.readRecord(LEGACY_CONVERSION_KIND, handoverId, readConversion);
  if (read.state === 'refused') throw new OrkError(`the conversion record is unreadable (${read.reason})`, read.code);
  return read.state === 'ok' ? read.value : null;
}

type StateDocument = ConversionPlan['state'];

const sameState = (a: StateDocument, b: StateDocument): boolean =>
  a.open.length === b.open.length &&
  a.open.every((o, i) => sameGraph(o, b.open[i]!)) &&
  sameGraph(a.selected, b.selected) &&
  canonicalJson(a.preferences) === canonicalJson(b.preferences);

/**
 * The earlier handover whose conversion wrote exactly this device state and
 * which then resumed the original authority completely on the server's
 * abandon proof — or null. Only that state may be converted over by another attempt: it was
 * never served, the server proved it never activated, and its conversion
 * record keeps the plan it came from. Anything else on this device is left as
 * it is.
 */
function abandonedConversionState(home: string, store: ClientPersistence, handoverId: string, state: StateDocument): string | null {
  for (const record of listHandoverRecords(home)) {
    if (record.handoverId === handoverId || !resumeComplete(record)) continue;
    // Converted or interrupted: its plan was recorded before it wrote any state, so the plan is what it wrote.
    const conversion = readConversionRecord(store, record.handoverId);
    if (conversion !== null && sameState(conversion.plan.state, state)) return record.handoverId;
  }
  return null;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The one association whose checkout is this path or a directory above it — the routing walk. */
function associationFor(path: string, associations: readonly GraphAssociation[]): { association: GraphAssociation | null; reason: string } {
  let at = real(path);
  for (;;) {
    const here = associations.filter((a) => a.checkout === at);
    if (here.length > 1) return { association: null, reason: 'ambiguous' };
    if (here.length === 1) return { association: here[0]!, reason: 'mapped' };
    const up = dirname(at);
    if (up === at) return { association: null, reason: 'unmapped' };
    at = up;
  }
}

export function planConversion(input: {
  handoverId: string;
  snapshot: LegacyDeviceSnapshot;
  associations: readonly GraphAssociation[];
  legacyDrafts: readonly LegacyDraft[];
}): ConversionPlan {
  const { snapshot } = input;
  const byRegistration = new Map<string, { ref: GraphRef; checkout: string; profileId: string } | { reason: string; checkout: string }>();
  const mapped: ConversionPlan['mapped'] = [];
  const historicalRegistrations: ConversionPlan['historical']['registrations'] = [];
  for (const r of snapshot.registrations) {
    const found = associationFor(r.lastCheckout, input.associations);
    if (found.association === null) {
      byRegistration.set(r.id, { reason: found.reason, checkout: r.lastCheckout });
      historicalRegistrations.push({ registrationId: r.id, checkout: r.lastCheckout, displayName: r.displayName, reason: found.reason });
      continue;
    }
    const a = found.association;
    const ref = { serviceId: a.serviceId, graphId: a.graphId };
    byRegistration.set(r.id, { ref, checkout: r.lastCheckout, profileId: a.profileId });
    mapped.push({ registrationId: r.id, checkout: r.lastCheckout, serviceId: a.serviceId, graphId: a.graphId, profileId: a.profileId });
  }

  const open: GraphRef[] = [];
  const historicalOpen: ConversionPlan['historical']['open'] = [];
  for (const entry of snapshot.application.open) {
    if (entry.kind === 'legacy-recent') {
      const recent = snapshot.legacyRecents.find((r) => r.id === entry.id);
      historicalOpen.push({ entry, reason: 'legacy-recent', checkout: recent?.checkoutPath ?? null });
      continue;
    }
    const m = byRegistration.get(entry.id);
    if (m === undefined) historicalOpen.push({ entry, reason: 'unknown-registration', checkout: null });
    else if ('reason' in m) historicalOpen.push({ entry, reason: m.reason, checkout: m.checkout });
    else if (!open.some((o) => sameGraph(o, m.ref))) open.push(m.ref);
  }
  let selected: GraphRef | null = null;
  let historicalSelected: ConversionPlan['historical']['selected'] = null;
  const sel = snapshot.application.selected;
  if (sel !== null) {
    const m = sel.kind === 'registration' ? byRegistration.get(sel.id) : undefined;
    if (m !== undefined && !('reason' in m) && open.some((o) => sameGraph(o, m.ref))) selected = m.ref;
    else historicalSelected = { entry: sel, reason: sel.kind === 'legacy-recent' ? 'legacy-recent' : m !== undefined && 'reason' in m ? m.reason : 'unknown-registration' };
  }

  const views: ConversionPlan['views'] = [];
  const historicalViews: ConversionPlan['historical']['views'] = [];
  const refusedTabs: ConversionPlan['historical']['refusedTabs'] = [];
  const quarantinedTabs: ConversionPlan['historical']['quarantinedTabs'] = [];
  for (const v of snapshot.views) {
    if (v.tabsRefused !== null) refusedTabs.push({ registrationId: v.registrationId, reason: v.tabsRefused.reason, stored: v.tabsRefused.stored });
    if (v.quarantined !== null) quarantinedTabs.push({ registrationId: v.registrationId, stored: v.quarantined });
    const m = byRegistration.get(v.registrationId);
    if (m === undefined || 'reason' in m) {
      historicalViews.push({ registrationId: v.registrationId, reason: m === undefined ? 'unknown-registration' : m.reason, tabs: v.tabs, presentation: v.presentation });
      continue;
    }
    if (views.some((w) => sameGraph(w.ref, m.ref))) {
      historicalViews.push({ registrationId: v.registrationId, reason: 'duplicate-graph', tabs: v.tabs, presentation: v.presentation });
      continue;
    }
    views.push({ ref: m.ref, registrationId: v.registrationId, tabs: v.tabs, presentation: v.presentation });
  }

  const drafts: ConversionPlan['drafts'] = [];
  const historicalDrafts: ConversionPlan['historical']['drafts'] = [];
  const cleanDrafts: ConversionPlan['cleanDrafts'] = [];
  for (const d of [...input.legacyDrafts].sort((a, b) => (a.checkout + a.nodeId < b.checkout + b.nodeId ? -1 : 1))) {
    const found = associationFor(d.checkout, input.associations);
    const legacy = { checkout: d.checkout, nodeId: d.nodeId, captureId: d.captureId };
    if (found.association === null) {
      historicalDrafts.push({ ...legacy, reason: found.reason });
      continue;
    }
    if (d.base === null) {
      historicalDrafts.push({ ...legacy, reason: 'no-base' });
      continue;
    }
    const pending = d.text ?? d.base.body;
    if (canonicalBody(pending) === d.base.body && d.recoveries.length === 0) {
      cleanDrafts.push({ checkout: d.checkout, nodeId: d.nodeId });
      continue;
    }
    const a = found.association;
    drafts.push({
      key: { serviceId: a.serviceId, graphId: a.graphId, nodeId: d.nodeId },
      legacy,
      text: pending,
      base: d.base,
      recoveries: d.recoveries.map((r) => ({ text: r.text, reason: r.reason })),
    });
  }

  return {
    v: 1,
    handoverId: input.handoverId,
    snapshotDigest: snapshotDigest(snapshot),
    source: snapshot.source,
    state: { open, selected, preferences: snapshot.application.preferences },
    mapped,
    views,
    drafts,
    historical: {
      note: 'unavailable historical state: kept verbatim, never routed, never active',
      open: historicalOpen,
      openRefused: snapshot.application.openRefused,
      selected: historicalSelected,
      registrations: historicalRegistrations,
      legacyRecents: snapshot.legacyRecents,
      views: historicalViews,
      refusedTabs,
      quarantinedTabs,
      tethers: snapshot.tethers,
      drafts: historicalDrafts,
      preferencesStored: snapshot.application.preferencesStored,
    },
    cleanDrafts,
  };
}

export function planDigest(plan: ConversionPlan): string {
  return createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(plan)))).digest('hex');
}

/** The conversion's durable steps, in the order they land, ending with the retirement. */
export const CONVERSION_BOUNDARIES = ['after-plan', 'after-state', 'after-views', 'after-drafts', 'before-retirement'] as const;
export type ConversionBoundary = (typeof CONVERSION_BOUNDARIES)[number];

export interface ConversionReport {
  handoverId: string;
  digest: string;
  source: ConversionPlan['source'];
  /** `replacedAbandoned`: the abandoned, resumed handover whose converted state this attempt replaced, if any. */
  state: { open: number; selected: GraphRef | null; written: boolean; replacedAbandoned: string | null };
  views: { written: number; kept: number };
  drafts: { converted: number; existing: number; clean: number; unavailable: number };
  historical: { open: number; registrations: number; views: number; refusedTabs: number; tethers: number; legacyRecents: number; drafts: number };
  retirement: DaemonRetirement;
  originalDatabase: { path: string; sha256: string; untouched: true };
}

/**
 * Convert a stopped home's device state, once, and retire its daemon. The
 * election lock is held from the read through the retirement.
 */
export function convertDeviceState(input: {
  home: string;
  handoverId: string;
  store: ClientPersistence;
  associations: readonly GraphAssociation[];
  now?: () => string;
  /**
   * Called as each durable step completes, in order — an observer only. The
   * crash rehearsal stops the process here to prove each boundary reruns to
   * the same conversion with nothing lost.
   */
  onBoundary?: (point: ConversionBoundary) => void;
}): ConversionReport {
  const now = input.now ?? (() => new Date().toISOString());
  return readStoppedLegacyState(input.home, (snapshot) => {
    const legacy = listLegacyDrafts(input.store);
    if (legacy.refused.length > 0) {
      throw new OrkError(`a flushed draft record is unreadable (${legacy.refused[0]!.reason}); nothing was converted`, 'ORK_DEVICE_STATE_INVALID');
    }
    const plan = planConversion({ handoverId: input.handoverId, snapshot, associations: input.associations, legacyDrafts: legacy.drafts.map((d) => d.draft) });
    const digest = planDigest(plan);

    // The plan, durable first; a rerun must be the same plan.
    const existing = input.store.readRecord(LEGACY_CONVERSION_KIND, input.handoverId, readConversion);
    if (existing.state === 'refused') throw new OrkError(`the conversion record is unreadable (${existing.reason})`, existing.code);
    if (existing.state === 'ok' && existing.value.digest !== digest) {
      throw new OrkError(
        `handover ${input.handoverId} already converted a different state (${existing.value.digest.slice(0, 12)}); the device state is not converted twice`,
        ORK_HANDOVER_CONVERTED,
      );
    }
    let revision = existing.revision;
    if (existing.state === 'absent') {
      const wrote = input.store.casRecord(LEGACY_CONVERSION_KIND, input.handoverId, 0, { v: 1, handoverId: input.handoverId, digest, status: 'converting', plan, recordedAt: now() } as ConversionRecord, readConversion);
      if (!wrote.ok) throw new OrkError('another conversion recorded itself first; nothing was converted', ORK_HANDOVER_CONVERTED);
      revision = wrote.revision;
    }
    input.onBoundary?.('after-plan');

    // The state document: onto an empty device state, one exactly this plan,
    // or one exactly an abandoned and resumed handover's conversion wrote.
    const read = input.store.readState();
    if (!read.ok) throw new OrkError(`the device state is unreadable (${read.reason}); nothing was converted`, read.code);
    const same = sameState(read.state, plan.state);
    let stateWritten = false;
    let replacedAbandoned: string | null = null;
    if (read.stored && !same) {
      replacedAbandoned = abandonedConversionState(input.home, input.store, input.handoverId, read.state);
      if (replacedAbandoned === null) {
        throw new OrkError(
          'this device already has device state that the conversion did not write; it is left as it is and nothing was converted over it',
          ORK_HANDOVER_CONVERTED,
        );
      }
    }
    if (!read.stored || replacedAbandoned !== null) {
      // The replaced document is retained as the store's previous copy, and its plan stays in its own conversion record.
      input.store.patchState({ open: plan.state.open, selected: plan.state.selected, preferences: plan.state.preferences, expectedRevision: read.state.revision });
      stateWritten = true;
    }
    input.onBoundary?.('after-state');

    let viewsWritten = 0;
    let viewsKept = 0;
    for (const v of plan.views) {
      const current = input.store.readView(v.ref);
      if (current.revision !== 0) {
        viewsKept += 1;
        continue;
      }
      input.store.writeView(v.ref, { ...(v.tabs === null ? {} : { tabs: v.tabs }), presentation: v.presentation });
      viewsWritten += 1;
    }
    input.onBoundary?.('after-views');

    const drafts = openDraftStore(input.store);
    let converted = 0;
    let existingDrafts = 0;
    for (const d of plan.drafts) {
      const at = now();
      const outcome = drafts.update(d.key, (current: DraftRecord | null, rev: number) => {
        if (current !== null) return { next: null, result: 'existing' as const };
        const base = recordBase(null, d.key, makeBase(preActivationGeneration(input.handoverId), d.base.body, d.base.bodyVersion), at).next!;
        const saved = saveLocal(base, rev, rev, d.text, at).next ?? base;
        const recoveries: RecoveryCopy[] = [
          ...saved.recoveries,
          ...d.recoveries.map((r) => ({
            id: globalThis.crypto.randomUUID(),
            text: r.text,
            reason: (r.reason === 'conflict' ? 'conflict' : 'replaced') as RecoveryCopy['reason'],
            displacedBy: {},
            createdAt: at,
          })),
        ];
        return { next: { ...saved, recoveries }, result: 'converted' as const };
      });
      if (outcome.result === 'existing') existingDrafts += 1;
      else converted += 1;
    }

    input.onBoundary?.('after-drafts');
    // Converted, then retired — still under the election lock.
    const done = input.store.casRecord(
      LEGACY_CONVERSION_KIND,
      input.handoverId,
      revision,
      { v: 1, handoverId: input.handoverId, digest, status: 'converted', plan, recordedAt: now() } as ConversionRecord,
      readConversion,
    );
    if (!done.ok && !(done.current.state === 'ok' && done.current.value.status === 'converted' && done.current.value.digest === digest)) {
      throw new OrkError('the conversion record changed while converting; stopped for explicit recovery', ORK_HANDOVER_CONVERTED);
    }
    input.onBoundary?.('before-retirement');
    const retirement = writeDaemonRetirement(input.home, { handoverId: input.handoverId, conversionDigest: digest });

    return {
      handoverId: input.handoverId,
      digest,
      source: plan.source,
      state: { open: plan.state.open.length, selected: plan.state.selected, written: stateWritten, replacedAbandoned },
      views: { written: viewsWritten, kept: viewsKept },
      drafts: { converted, existing: existingDrafts, clean: plan.cleanDrafts.length, unavailable: plan.historical.drafts.length },
      historical: {
        open: plan.historical.open.length,
        registrations: plan.historical.registrations.length,
        views: plan.historical.views.length,
        refusedTabs: plan.historical.refusedTabs.length,
        tethers: plan.historical.tethers.length,
        legacyRecents: plan.historical.legacyRecents.length,
        drafts: plan.historical.drafts.length,
      },
      retirement,
      originalDatabase: { path: plan.source.path, sha256: plan.source.sha256, untouched: true },
    };
  });
}

