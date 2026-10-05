/**
 * Device state, as ClientPersistence stores it: the versioned private state
 * document and the per-graph view record, keyed by service/graph identity.
 *
 * Pure functions of their arguments, on the `@ork/core/types` side of the
 * line — the native store validates with them before anything is written, and
 * a webview bridge can validate the same shapes on its way out. The filesystem
 * half is `store.ts`, behind `@ork/core/client-persistence`.
 *
 * The rules are the filed specification's (`01M44SZ5ZZ`, Implementation
 * Decisions §8) on top of the local-state rules `viewState.ts` already
 * implements, which this module reuses rather than restates:
 *
 * - **Versioned and strict on the way in and out.** A document whose version
 *   this build does not know is refused and left exactly where it is; it is
 *   never half-read, defaulted or reset.
 * - **Open graphs and selection move together.** The resulting selection must
 *   belong to the resulting open set, whichever of the two a patch named.
 * - **Preferences patch individual fields.** Two writers touching different
 *   fields both land; for the same field the later accepted write wins.
 * - **Views are local and keyed by service/graph identity.** A graph is named
 *   by the service that owns it and its graph ID — never a title, a checkout
 *   path or a matching node ID.
 */

import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  readPreferencePatch,
  readPresentationPatch,
  readSnapshot,
  type GlobalPreferences,
  type GraphPresentation,
  type PreferencePatch,
  type PresentationPatch,
  type TabSnapshot,
} from '../viewState.js';

/** The state document version this build reads and writes. */
export const DEVICE_STATE_VERSION = 1;

/** The per-record envelope version this build reads and writes. */
export const DEVICE_RECORD_VERSION = 1;

/** The stored document is a version this build does not read. Never reset. */
export const ORK_DEVICE_STATE_UNSUPPORTED = 'ORK_DEVICE_STATE_UNSUPPORTED';
/** The stored document is unreadable at a version this build does read. */
export const ORK_DEVICE_STATE_INVALID = 'ORK_DEVICE_STATE_INVALID';
/** A patch or record does not have a shape this build accepts. */
export const ORK_DEVICE_STATE_BAD_PATCH = 'ORK_DEVICE_STATE_BAD_PATCH';
/** A compare-and-swap named a revision the store has moved past. */
export const ORK_DEVICE_STATE_CONFLICT = 'ORK_DEVICE_STATE_CONFLICT';
/** The short advisory lock could not be taken in time. Nothing was written. */
export const ORK_DEVICE_STATE_LOCKED = 'ORK_DEVICE_STATE_LOCKED';
/** The write did not become durable. Nothing may be reported saved. */
export const ORK_DEVICE_STATE_WRITE_FAILED = 'ORK_DEVICE_STATE_WRITE_FAILED';
/** The private directory or lock is not owner-only, or is not a plain path. */
export const ORK_DEVICE_STATE_UNSAFE = 'ORK_DEVICE_STATE_UNSAFE';

// ── graph identity ──────────────────────────────────────────────────────

/** One graph, by the identity the service gave it. */
export interface GraphRef {
  serviceId: string;
  graphId: string;
}

const MAX_ID = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function identifier(value: unknown, what: string): string | { error: string } {
  if (typeof value !== 'string' || value === '') return { error: `${what} is not a non-empty string` };
  if (value.length > MAX_ID) return { error: `${what} is longer than ${MAX_ID} characters` };
  // Control characters have no business in an identity and would make the
  // canonical key below ambiguous.
  if (/[\u0000-\u001f\u007f]/.test(value)) return { error: `${what} holds a control character` };
  return value;
}

/** Validate a graph reference's shape. */
export function readGraphRef(value: unknown): GraphRef | { error: string } {
  if (!isRecord(value)) return { error: 'a graph reference is not an object' };
  for (const key of Object.keys(value)) {
    if (key !== 'serviceId' && key !== 'graphId') {
      return { error: `'${key}' is not a graph reference field` };
    }
  }
  const serviceId = identifier(value.serviceId, 'a graph reference service ID');
  if (typeof serviceId !== 'string') return serviceId;
  const graphId = identifier(value.graphId, 'a graph reference graph ID');
  if (typeof graphId !== 'string') return graphId;
  return { serviceId, graphId };
}

/**
 * The one string a graph reference is compared and keyed by.
 *
 * NUL cannot occur in either half (`identifier` refuses control characters),
 * so two different references can never produce the same key.
 */
export function graphKey(ref: GraphRef): string {
  return `${ref.serviceId}\u0000${ref.graphId}`;
}

export function sameGraph(a: GraphRef | null, b: GraphRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.serviceId === b.serviceId && a.graphId === b.graphId;
}

// ── the state document ──────────────────────────────────────────────────

/**
 * The device's application state: what is open, what is selected, and the
 * window furniture every graph shares.
 *
 * `revision` is the persistence revision — advanced by exactly one on every
 * durable write — and is what a compare-and-swap names.
 */
export interface DeviceState {
  v: typeof DEVICE_STATE_VERSION;
  revision: number;
  open: GraphRef[];
  selected: GraphRef | null;
  preferences: GlobalPreferences;
}

/** The state a device that has never written one starts from. */
export function emptyDeviceState(): DeviceState {
  return {
    v: DEVICE_STATE_VERSION,
    revision: 0,
    open: [],
    selected: null,
    preferences: { ...DEFAULT_PREFERENCES },
  };
}

/** A refusal, with the words a diagnosis needs and the stamp that was found. */
export interface DeviceRefusal {
  ok: false;
  code: string;
  reason: string;
  version: number | null;
}

const refusal = (code: string, reason: string, version: number | null = null): DeviceRefusal => ({
  ok: false,
  code,
  reason,
  version,
});

function openList(value: unknown): GraphRef[] | { error: string } {
  if (!Array.isArray(value)) return { error: 'the open list is not an array' };
  const open: GraphRef[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const ref = readGraphRef(entry);
    if ('error' in ref) return ref;
    const key = graphKey(ref);
    if (seen.has(key)) return { error: `the open list names ${ref.serviceId}/${ref.graphId} twice` };
    seen.add(key);
    open.push(ref);
  }
  return open;
}

function selection(value: unknown): GraphRef | null | { error: string } {
  if (value === null) return null;
  return readGraphRef(value);
}

function selectionHolds(open: GraphRef[], selected: GraphRef | null): boolean {
  return selected === null || open.some((ref) => sameGraph(ref, selected));
}

/**
 * Read a stored state document, strictly.
 *
 * Three outcomes: a valid document of this version, a refusal because the
 * version is one this build does not read (`ORK_DEVICE_STATE_UNSUPPORTED`), or
 * a refusal because a document of this version is damaged
 * (`ORK_DEVICE_STATE_INVALID`). Either refusal leaves the stored bytes alone;
 * preserving them is the store's half.
 */
export function readDeviceState(value: unknown): { ok: true; state: DeviceState } | DeviceRefusal {
  if (!isRecord(value)) return refusal(ORK_DEVICE_STATE_INVALID, 'the state document is not an object');
  const version = value.v;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return refusal(ORK_DEVICE_STATE_INVALID, 'the state document carries no version stamp');
  }
  if (version !== DEVICE_STATE_VERSION) {
    return refusal(
      ORK_DEVICE_STATE_UNSUPPORTED,
      `the state document is version ${version}, and this build reads ${DEVICE_STATE_VERSION}`,
      version,
    );
  }
  const bad = (reason: string) => refusal(ORK_DEVICE_STATE_INVALID, reason, version);
  for (const key of Object.keys(value)) {
    if (!['v', 'revision', 'open', 'selected', 'preferences'].includes(key)) {
      return bad(`'${key}' is not a state document field`);
    }
  }
  const revision = value.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return bad('the state document revision is not a whole number');
  }
  const open = openList(value.open);
  if ('error' in open) return bad(open.error);
  const selected = selection(value.selected);
  if (selected !== null && 'error' in selected) return bad(selected.error);
  if (!selectionHolds(open, selected)) return bad('the selected graph is not in the open list');
  // Strict here, unlike `readPreferences`: every field must be present and
  // well-formed, because this document is the only copy and a field quietly
  // defaulted on read would be written back as if the reader had chosen it.
  if (!isRecord(value.preferences)) return bad('the preferences are not an object');
  const patch = readPreferencePatch(value.preferences);
  if (!patch.ok) return bad(patch.reason);
  for (const field of Object.keys(DEFAULT_PREFERENCES) as (keyof GlobalPreferences)[]) {
    if (patch.patch[field] === undefined) return bad(`the preference '${field}' is missing`);
  }
  return {
    ok: true,
    state: {
      v: DEVICE_STATE_VERSION,
      revision,
      open,
      selected,
      preferences: patch.patch as GlobalPreferences,
    },
  };
}

/**
 * What a state patch takes. Every field is optional and absent means untouched.
 *
 * `expectedRevision` makes the whole patch a compare-and-swap: it lands only
 * if the stored document is still at that revision. Without it, field-wise
 * merging is the concurrency rule.
 */
export interface DeviceStatePatch {
  open?: GraphRef[];
  selected?: GraphRef | null;
  preferences?: PreferencePatch;
  expectedRevision?: number;
}

/** Validate a state patch's shape. Its fit against stored state is `applyDeviceStatePatch`. */
export function readDeviceStatePatch(value: unknown): { ok: true; patch: DeviceStatePatch } | DeviceRefusal {
  const bad = (reason: string) => refusal(ORK_DEVICE_STATE_BAD_PATCH, reason);
  if (!isRecord(value)) return bad('a state patch is not an object');
  for (const key of Object.keys(value)) {
    if (!['open', 'selected', 'preferences', 'expectedRevision'].includes(key)) {
      return bad(`'${key}' is not a state patch field`);
    }
  }
  const patch: DeviceStatePatch = {};
  if (value.open !== undefined) {
    const open = openList(value.open);
    if ('error' in open) return bad(open.error);
    patch.open = open;
  }
  if (value.selected !== undefined) {
    const selected = selection(value.selected);
    if (selected !== null && 'error' in selected) return bad(selected.error);
    patch.selected = selected;
  }
  if (value.preferences !== undefined) {
    const preferences = readPreferencePatch(value.preferences);
    if (!preferences.ok) return bad(preferences.reason);
    patch.preferences = preferences.patch;
  }
  if (value.expectedRevision !== undefined) {
    const expected = value.expectedRevision;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
      return bad('the expected revision is not a whole number');
    }
    patch.expectedRevision = expected;
  }
  return { ok: true, patch };
}

/**
 * The document a patch produces from the current one, or why it cannot.
 *
 * The open list and the selection are checked *together against the result*:
 * a patch that names only one is checked against the stored value of the
 * other, so the invariant holds after every accepted patch. Preferences merge
 * one named field at a time. The revision advances by one.
 */
export function applyDeviceStatePatch(
  current: DeviceState,
  patch: DeviceStatePatch,
): { ok: true; state: DeviceState } | DeviceRefusal {
  if (patch.expectedRevision !== undefined && patch.expectedRevision !== current.revision) {
    return refusal(
      ORK_DEVICE_STATE_CONFLICT,
      `the state document is at revision ${current.revision}, not ${patch.expectedRevision}`,
    );
  }
  const open = patch.open ?? current.open;
  const selected = patch.selected !== undefined ? patch.selected : current.selected;
  if (!selectionHolds(open, selected)) {
    return refusal(ORK_DEVICE_STATE_BAD_PATCH, 'the selected graph would not be in the open list');
  }
  return {
    ok: true,
    state: {
      v: DEVICE_STATE_VERSION,
      revision: current.revision + 1,
      open: open.map((ref) => ({ ...ref })),
      selected: selected === null ? null : { ...selected },
      preferences: { ...current.preferences, ...(patch.preferences ?? {}) },
    },
  };
}

// ── the per-graph view ──────────────────────────────────────────────────

/**
 * One graph's local view: its tab list (with each tab's camera) and its
 * presentation. Stored per service/graph identity as its own record, so one
 * window's view write never rewrites the shared state document.
 */
export interface DeviceView {
  tabs: TabSnapshot | null;
  presentation: GraphPresentation;
}

/** What a view write takes: absent means untouched, as everywhere here. */
export interface DeviceViewPatch {
  tabs?: TabSnapshot;
  presentation?: PresentationPatch;
}

/**
 * Read a stored view value.
 *
 * A tab snapshot this build refuses comes back as `tabs: null` with the
 * refusal, rather than refusing the whole view: the presentation is still
 * good, and the store preserves the refused document aside before any later
 * write replaces it.
 */
export function readDeviceView(
  value: unknown,
): { ok: true; view: DeviceView; tabsRefusal: string | null } | DeviceRefusal {
  const bad = (reason: string) => refusal(ORK_DEVICE_STATE_INVALID, reason);
  if (!isRecord(value)) return bad('a stored view is not an object');
  for (const key of Object.keys(value)) {
    if (key !== 'tabs' && key !== 'presentation') return bad(`'${key}' is not a view field`);
  }
  if (!isRecord(value.presentation)) return bad('a stored view has no presentation');
  const presentation = readPresentationPatch(value.presentation);
  if (!presentation.ok) return bad(presentation.reason);
  for (const field of Object.keys(DEFAULT_PRESENTATION) as (keyof GraphPresentation)[]) {
    if (presentation.patch[field] === undefined) return bad(`the presentation '${field}' is missing`);
  }
  let tabs: TabSnapshot | null = null;
  let tabsRefusal: string | null = null;
  if (value.tabs !== null && value.tabs !== undefined) {
    const snapshot = readSnapshot(value.tabs);
    if (snapshot.ok) tabs = snapshot.snapshot;
    else tabsRefusal = snapshot.reason;
  }
  return {
    ok: true,
    view: { tabs, presentation: presentation.patch as GraphPresentation },
    tabsRefusal,
  };
}

/** Validate a view patch's shape. */
export function readDeviceViewPatch(value: unknown): { ok: true; patch: DeviceViewPatch } | DeviceRefusal {
  const bad = (reason: string) => refusal(ORK_DEVICE_STATE_BAD_PATCH, reason);
  if (!isRecord(value)) return bad('a view patch is not an object');
  for (const key of Object.keys(value)) {
    if (key !== 'tabs' && key !== 'presentation') return bad(`'${key}' is not a view patch field`);
  }
  const patch: DeviceViewPatch = {};
  if (value.tabs !== undefined) {
    const snapshot = readSnapshot(value.tabs);
    if (!snapshot.ok) return bad(snapshot.reason);
    patch.tabs = snapshot.snapshot;
  }
  if (value.presentation !== undefined) {
    const presentation = readPresentationPatch(value.presentation);
    if (!presentation.ok) return bad(presentation.reason);
    patch.presentation = presentation.patch;
  }
  return { ok: true, patch };
}

/** The view a patch produces from the current one. */
export function applyDeviceViewPatch(current: DeviceView, patch: DeviceViewPatch): DeviceView {
  return {
    tabs: patch.tabs ?? current.tabs,
    presentation: { ...current.presentation, ...(patch.presentation ?? {}) },
  };
}

export function emptyDeviceView(): DeviceView {
  return { tabs: null, presentation: { ...DEFAULT_PRESENTATION } };
}
