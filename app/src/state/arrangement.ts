/**
 * The window's durable arrangement, held outside React.
 *
 * Three jobs, and they are all about *timing* rather than about content:
 *
 * 1. **The restored state has to be here before anything draws.** A tab store
 *    is seeded in a lazy initializer and a preference hook has to open on the
 *    stored value rather than on the default — "never overwrite restored
 *    settings with defaults before their read completes" (specification
 *    `01M21RJYQP`, decision 6). Both of those run while a component mounts, so
 *    what they read has to be a module value the connection filled in
 *    synchronously, exactly as `launch/repoScope.ts` is.
 * 2. **The transport is not always there.** The socket comes up after the page
 *    does, goes away on a reconnect and comes back with a new session. A save
 *    made while it is down stays pending rather than being lost, which is
 *    `saves.ts`'s job; this module is what hands it something to send with.
 * 3. **A preference patch names fields.** Two edits to different fields must
 *    not replace each other's stale whole object, so what goes out is the
 *    fields that moved — and a patch coalesced with one still waiting merges
 *    field-wise rather than replacing it.
 */

import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  readDeviceStatePatch,
  readDeviceViewPatch,
  type ApplicationState,
  type ApplicationStatePatch,
  type DeviceState,
  type DeviceStatePatch,
  type DeviceView,
  type DeviceViewPatch,
  type GlobalPreferences,
  type GraphPresentation,
  type GraphRef,
  type OpenEntry,
  type PreferencePatch,
  type PresentationPatch,
  type ResolvedOpenEntry,
  type RepositoryView,
  type RepositoryViewPatch,
  type TabSnapshot,
} from '@ork/core/types';
import {
  IMMEDIATE,
  SAVE_DEBOUNCE_MS,
  flushSaves,
  hasPending,
  pendingPayload,
  queueSave,
} from './saves.js';

/** How the arrangement reaches the daemon: the connection's own RPC, narrowed. */
export type ArrangementRpc = <T>(
  registration: string | null,
  op: 'state.read' | 'state.patch' | 'view.read' | 'view.write',
  args?: unknown[],
) => Promise<T>;

/**
 * Where the arrangement is stored: the four operations, and nothing about how.
 *
 * Two of these exist. `daemonArrangement` is the legacy local service's
 * `state.*`/`view.*` RPC, unchanged and still the default while unmigrated
 * local mode is in use. `deviceStateArrangement` is ClientPersistence
 * through a native bridge, with no daemon (`01M44WRCFC`). Everything above
 * this seam — the restore-before-draw cache, the debounced and field-merged
 * saves, the pending-on-failure rule — is the same for both.
 */
export interface ArrangementStore {
  readState(): Promise<ApplicationState>;
  patchState(patch: ApplicationStatePatch): Promise<unknown>;
  readView(registration: string): Promise<RepositoryView>;
  writeView(registration: string, patch: RepositoryViewPatch): Promise<unknown>;
  /**
   * Nothing may be written until the matching read has succeeded. True for
   * device state: a write made over defaults the window holds because its read
   * failed would replace stored state nobody has seen. The legacy daemon
   * adapter leaves it unset and keeps its own behaviour.
   */
  readonly requiresRead?: boolean;
}

/** The legacy daemon's arrangement operations, as a store. */
export function daemonArrangement(rpc: ArrangementRpc): ArrangementStore {
  return {
    readState: () => rpc<ApplicationState>(null, 'state.read'),
    patchState: (patch) => rpc(null, 'state.patch', [patch]),
    readView: (registration) => rpc<RepositoryView>(registration, 'view.read'),
    writeView: (registration, patch) => rpc(registration, 'view.write', [patch]),
  };
}

/**
 * What a native ClientPersistence bridge offers the page: the store's own
 * operations, asynchronous because they cross the webview boundary. A
 * rejection means nothing was saved (or nothing could be read) — the bridge
 * never resolves a write that did not become durable.
 */
export interface DeviceStateBridge {
  readState(): Promise<DeviceState>;
  patchState(patch: DeviceStatePatch): Promise<DeviceState>;
  readView(ref: GraphRef): Promise<{ view: DeviceView; refusal: string | null }>;
  writeView(ref: GraphRef, patch: DeviceViewPatch): Promise<unknown>;
}

/**
 * How this window's repository keys relate to graph identity.
 *
 * The page keys an open repository by a string; device state keys a graph by
 * service and graph ID. The caller owns that association — it is what knows
 * which graph a window shows — so the adapter never guesses one from a path,
 * a title or a matching node ID.
 */
export interface GraphAssociations {
  /** The graph behind a window's repository key, or null where there is none. */
  refOf(registration: string): GraphRef | null;
  /** A stored graph, put back as an entry the switcher can restore. */
  resolve(ref: GraphRef): ResolvedOpenEntry;
}

/**
 * ClientPersistence as the arrangement's store: open graphs, selection,
 * preferences and per-graph views on this device, no daemon involved.
 *
 * Patches are checked with the same validators the native store applies
 * before they cross the bridge, so a shape the store would refuse is refused
 * here first — and, like any refusal, leaves the save pending.
 */
export function deviceStateArrangement(
  bridge: DeviceStateBridge,
  graphs: GraphAssociations,
): ArrangementStore {
  const refFor = (entry: OpenEntry): GraphRef => {
    const ref = entry.kind === 'registration' ? graphs.refOf(entry.id) : null;
    if (ref === null) {
      throw new Error(`${entry.id} is not associated with a graph, so nothing was saved`);
    }
    return ref;
  };
  const viewRef = (registration: string): GraphRef => refFor({ kind: 'registration', id: registration });
  // The backstop under the arrangement's own gate: a write reaches the bridge
  // only after this adapter itself answered the matching read.
  let stateRead = false;
  const viewsRead = new Set<string>();
  const unread = (what: string) =>
    new Error(`${what} has not been read from this device yet, so nothing was saved`);
  return {
    requiresRead: true,
    async readState() {
      const state = await bridge.readState();
      stateRead = true;
      const open = state.open.map((ref) => graphs.resolve(ref));
      const selected =
        state.selected === null ? null : { kind: 'registration' as const, id: graphs.resolve(state.selected).id };
      // The legacy one-time seeding flag has no meaning here: device state
      // never seeded from a repository.
      return { open, selected, preferences: state.preferences, globalSeedCompleted: false };
    },
    async patchState(patch) {
      if (!stateRead) throw unread('the stored arrangement');
      const translated: DeviceStatePatch = {};
      if (patch.open !== undefined) translated.open = patch.open.map(refFor);
      if (patch.selected !== undefined) translated.selected = patch.selected === null ? null : refFor(patch.selected);
      if (patch.preferences !== undefined) translated.preferences = patch.preferences;
      const checked = readDeviceStatePatch(translated);
      if (!checked.ok) throw new Error(`${checked.reason}, so nothing was saved`);
      return bridge.patchState(checked.patch);
    },
    async readView(registration) {
      const read = await bridge.readView(viewRef(registration));
      viewsRead.add(registration);
      return { registration, tabs: read.view.tabs, presentation: read.view.presentation, refusal: read.refusal };
    },
    async writeView(registration, patch) {
      if (!viewsRead.has(registration)) throw unread(`the stored view of ${registration}`);
      const checked = readDeviceViewPatch(patch);
      if (!checked.ok) throw new Error(`${checked.reason}, so nothing was saved`);
      return bridge.writeView(viewRef(registration), checked.patch);
    },
  };
}

let store: ArrangementStore | null = null;
/** Reads this store has answered, for a store that `requiresRead`. */
let stateRead = false;
const viewsRead = new Set<string>();

/**
 * Point the arrangement at the live connection, or at nothing.
 *
 * Written synchronously by the provider, never in an effect: the first tab
 * store is seeded during a mount, and an effect would be a render too late.
 * Kept as the daemon adapter's entry point so the existing connection wiring
 * is unchanged.
 */
export function setArrangementTransport(rpc: ArrangementRpc | null): void {
  setArrangementStore(rpc === null ? null : daemonArrangement(rpc));
}

/** Point the arrangement at any store — the daemonless one included — or at nothing. */
export function setArrangementStore(next: ArrangementStore | null): void {
  store = next;
  stateRead = false;
  viewsRead.clear();
}

/**
 * Whether a write may be queued at all.
 *
 * For a store that `requiresRead`, nothing is queued until the matching read
 * has succeeded: a payload made before then was made over defaults, and
 * queueing it — even to be refused — would leave a stale write waiting to go
 * out after the read lands. The legacy daemon store queues as it always has,
 * including while its socket is down.
 */
function mayWriteState(): boolean {
  return store?.requiresRead !== true || stateRead;
}

function mayWriteView(registration: string): boolean {
  return store?.requiresRead !== true || viewsRead.has(registration);
}

function current(): ArrangementStore {
  if (store === null) {
    // A save made while the store is unreachable. It stays pending and the
    // reader is told; the error is the same one a refusal produces, which is
    // right — from the arrangement's side "not connected" and "the store said
    // no" are one fact: it is not stored yet.
    throw new Error('the ork service is not connected, so nothing was saved');
  }
  return store;
}

/** Call the store, turning "no store" into a rejection rather than a throw. */
function send<T>(call: (store: ArrangementStore) => Promise<T>): Promise<T> {
  try {
    return call(current());
  } catch (err) {
    return Promise.reject(err as Error);
  }
}

// ── what was restored ───────────────────────────────────────────────────

let restored: ApplicationState | null = null;
const views = new Map<string, RepositoryView>();

/** The application state this window started from, once it has been read. */
export function restoredState(): ApplicationState | null {
  return restored;
}

/**
 * The global preferences to open on: the stored ones, or the defaults.
 *
 * A window that has not finished reading gets the defaults *and* is told so by
 * `restoredState() === null`, which is what the preference hook waits on
 * before it is allowed to write anything.
 */
export function restoredPreferences(): GlobalPreferences {
  return restored?.preferences ?? { ...DEFAULT_PREFERENCES };
}

export function noteRestoredState(state: ApplicationState): void {
  restored = state;
}

/** One repository's stored view, once its Open has read it. */
export function restoredView(registration: string): RepositoryView | null {
  return views.get(registration) ?? null;
}

export function restoredPresentation(registration: string): GraphPresentation {
  return views.get(registration)?.presentation ?? { ...DEFAULT_PRESENTATION };
}

export function noteRestoredView(view: RepositoryView): void {
  views.set(view.registration, view);
}

/**
 * Read one repository's view, and remember it. Awaited before a canvas mounts.
 *
 * With the legacy store, a view that could not be read is not a repository
 * that cannot be opened: the window shows one fresh tab and the defaults. With
 * a store that `requiresRead` the failure is thrown instead, so the Open is
 * refused with its reason and Retry rather than mounting a canvas over
 * defaults whose writes would replace the unread view.
 */
export async function readView(registration: string): Promise<RepositoryView | null> {
  const strict = store?.requiresRead === true;
  try {
    const view = await send((store) => store.readView(registration));
    if (strict) viewsRead.add(registration);
    noteRestoredView(view);
    return view;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

/**
 * Read the application state and remember it, or throw why it could not be
 * read. Writes to a store that `requiresRead` are allowed from here on.
 */
export async function readStateStrict(): Promise<ApplicationState> {
  const strict = store?.requiresRead === true;
  const state = await send((store) => store.readState());
  if (strict) stateRead = true;
  noteRestoredState(state);
  return state;
}

/** Read the application state, and remember it. Awaited before the list restores. */
export async function readState(): Promise<ApplicationState | null> {
  try {
    return await readStateStrict();
  } catch {
    return null;
  }
}

// ── the save keys ───────────────────────────────────────────────────────

const PREFERENCES = 'preferences';
const OPEN_LIST = 'open';
const tabsKey = (registration: string): string => `tabs:${registration}`;
const presentationKey = (registration: string): string => `presentation:${registration}`;

/** Every key one repository owns, so a close can flush exactly those. */
export function repositoryKeys(registration: string): string[] {
  return [tabsKey(registration), presentationKey(registration)];
}

// ── the saves ───────────────────────────────────────────────────────────

/**
 * Patch named global preferences.
 *
 * `continuous` is the divider drag: 300 ms, because a gesture that raises a
 * value per frame should be one write of where it stopped. A toggle passes
 * false and commits at once — "checkbox/toggle and open/close/select
 * operations commit without debounce".
 *
 * A patch waiting under this key is **merged into**, not replaced: a terminal
 * drag that has not gone out yet plus a rail toggle is one write carrying
 * both, and neither field is lost.
 */
export function savePreferences(patch: PreferencePatch, continuous: boolean): void {
  if (!mayWriteState()) return;
  const waiting = (pendingPayload(PREFERENCES) ?? {}) as PreferencePatch;
  const merged: PreferencePatch = { ...waiting, ...patch };
  // The cache follows the write. A hook remounted after a repository switch
  // opens on `restoredPreferences()`, and a cache that still held what the
  // daemon said at startup would put the furniture back where it was before
  // the reader moved it.
  if (restored !== null) restored = { ...restored, preferences: { ...restored.preferences, ...patch } };
  queueSave(
    PREFERENCES,
    merged,
    (payload) => send((store) => store.patchState({ preferences: payload as PreferencePatch })),
    continuous ? SAVE_DEBOUNCE_MS : IMMEDIATE,
  );
}

/**
 * Write the open list and the selection, together and at once.
 *
 * Never debounced. An open, a close and a select are deliberate, they are
 * rare, and a window killed 300 ms after one would come back having forgotten
 * it. They also have to travel together: "open and selected updates commit
 * atomically", and the daemon refuses a selection outside the list, so a patch
 * that sent one without the other could be refused for saying something true.
 */
export function saveOpenList(open: OpenEntry[], selected: OpenEntry | null): void {
  if (!mayWriteState()) return;
  queueSave(
    OPEN_LIST,
    { open, selected },
    (payload) => send((store) => store.patchState(payload as ApplicationStatePatch)),
    IMMEDIATE,
  );
}

/** One repository's tabs. Debounced: a view snapshot is a continuous thing. */
export function saveTabs(registration: string, snapshot: TabSnapshot): void {
  if (!mayWriteView(registration)) return;
  queueSave(
    tabsKey(registration),
    snapshot,
    (payload) => send((store) => store.writeView(registration, { tabs: payload as TabSnapshot })),
    SAVE_DEBOUNCE_MS,
  );
}

/** One repository's graph presentation, patched field by field. */
export function savePresentation(
  registration: string,
  patch: PresentationPatch,
  continuous = false,
): void {
  if (!mayWriteView(registration)) return;
  const key = presentationKey(registration);
  const waiting = (pendingPayload(key) ?? {}) as PresentationPatch;
  const merged: PresentationPatch = { ...waiting, ...patch };
  // Same reason as the preferences above: this is what a canvas remounted by a
  // repository switch reads, so it has to be what the reader last chose.
  const held = views.get(registration);
  views.set(registration, {
    registration,
    tabs: held?.tabs ?? null,
    refusal: held?.refusal ?? null,
    presentation: { ...(held?.presentation ?? DEFAULT_PRESENTATION), ...patch },
  });
  queueSave(
    key,
    merged,
    (payload) => send((store) => store.writeView(registration, { presentation: payload as PresentationPatch })),
    continuous ? SAVE_DEBOUNCE_MS : IMMEDIATE,
  );
}

/**
 * Everything this repository has waiting, sent now.
 *
 * "Closing a repository first flushes its drafts and pending view state"
 * (decision 7). A rejection here is what keeps the repository open with a
 * Retry: `flushSaves` resolves either way, so the caller asks `hasPending`
 * afterwards rather than catching.
 */
export async function flushRepository(registration: string): Promise<boolean> {
  const keys = repositoryKeys(registration);
  await flushSaves(keys);
  return !hasPending(keys);
}

/** Everything this window has waiting, sent now: the UI close's flush. */
export async function flushArrangement(): Promise<boolean> {
  await flushSaves();
  return !hasPending();
}

/** Forget the restored state and the transport. Tests only. */
export function resetArrangement(): void {
  setArrangementStore(null);
  restored = null;
  views.clear();
}
