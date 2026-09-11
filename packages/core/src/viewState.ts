/**
 * The arrangement, as local state stores it: what is open, how the window is
 * furnished, and what each repository's tabs were looking at.
 *
 * This module is the **persistence boundary**. Everything below is a pure
 * function of its argument — no filesystem, no SQLite, no React — and both
 * ends of the wire use exactly these functions: the webview to produce a
 * document, the daemon to validate one before it is committed. One validator
 * on two sides is the whole point. A page that wrote a shape the daemon would
 * refuse, or a daemon that accepted one the page could not read back, is the
 * failure this file exists to make impossible.
 *
 * Three rules the specification (`01M21RJYQP`, decision 6) states and this
 * file implements:
 *
 * - **Patch only named fields.** A preference is a field, not a document. Two
 *   edits to different fields must not replace each other's stale whole
 *   object, so what crosses the wire is the fields that changed and the daemon
 *   merges them one at a time. For the same field, the later accepted value
 *   wins.
 * - **Validate the versioned serializer strictly.** A tab snapshot carries its
 *   version, and a shape this build does not know is *refused*, never
 *   half-read and never silently replaced with defaults. Known older shapes
 *   get explicit converters.
 * - **Persistence is not presentation.** What is stored is deliberately less
 *   than what is on screen: camera locks, pending camera requests, filter
 *   gesture counters, drafts and terminal processes are all excluded, because
 *   each of them is a thing you are in the middle of rather than a thing you
 *   arranged.
 */

// ── the open list ───────────────────────────────────────────────────────

/**
 * What an open-list entry points at.
 *
 * "An open-list entry is a tagged pair: kind, either registration or
 * legacy-recent, plus that table's ID" (decision 6). The tag is what lets a
 * legacy window that never resolved to a repository still restore a screen:
 * an unresolved recent has no common directory and no fingerprint, so it can
 * never be confused with a verified registration, and the tag is what keeps
 * the two ID spaces apart.
 */
export type OpenEntryKind = 'registration' | 'legacy-recent';

export interface OpenEntry {
  kind: OpenEntryKind;
  id: string;
}

/** The tags, as a value a validator can test against. */
export const OPEN_ENTRY_KINDS: readonly OpenEntryKind[] = ['registration', 'legacy-recent'];

export function sameEntry(a: OpenEntry | null, b: OpenEntry | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.id === b.id;
}

// ── global preferences ──────────────────────────────────────────────────

/** The rail's shape: the region's width decides, or it is pinned collapsed. */
export type RailMode = 'auto' | 'collapsed';

/**
 * The window arrangement shared by every repository.
 *
 * "Global preferences are terminal width, node-panel width, rail
 * auto/collapsed mode, and activity-drawer visibility" — four fields, no more,
 * and the defaults are the specification's: 600, 416, auto, closed.
 *
 * Widths are stored as the reader set them. "Persisting a preference must not
 * rewrite it merely because the current window is narrower": the responsive
 * clamp belongs to the control that draws the divider, and a clamped value is
 * never written back over the stored one.
 */
/**
 * What the terminal pane's shell is: the login shell on its own, or the login
 * shell running `tmux new -A -s ork` — one tmux session, always named `ork`,
 * created the first time and attached to every time after. One window per
 * Ork home means one name is enough; the session outlives the app, so a
 * relaunch reattaches to whatever was running.
 */
export type TerminalShell = 'plain' | 'tmux';
export const TERMINAL_SHELLS: readonly TerminalShell[] = ['plain', 'tmux'];

export interface GlobalPreferences {
  terminalWidth: number;
  panelWidth: number;
  railMode: RailMode;
  activityOpen: boolean;
  terminalShell: TerminalShell;
}

export const DEFAULT_PREFERENCES: GlobalPreferences = {
  terminalWidth: 600,
  panelWidth: 416,
  railMode: 'auto',
  activityOpen: false,
  terminalShell: 'plain',
};

export const PREFERENCE_FIELDS: readonly (keyof GlobalPreferences)[] = [
  'terminalWidth',
  'panelWidth',
  'railMode',
  'activityOpen',
  'terminalShell',
];

// ── graph presentation ──────────────────────────────────────────────────

export type ViewMode = 'nested' | 'tree';
export type TreeDirection = 'RIGHT' | 'DOWN';

/**
 * How one repository's graph is drawn: "the view mode (nested or tree), the
 * direction toggle, and visibility overrides for hidden types and archived
 * nodes".
 *
 * `reveal` is the deviation from the config's own default, never the absolute
 * state — a canvas whose reader never touched a toggle stores an empty list,
 * so a repository that starts hiding a type hides it there immediately.
 */
export interface GraphPresentation {
  viewMode: ViewMode;
  direction: TreeDirection;
  /** Hidden-by-default types this repository's canvas reveals. */
  reveal: string[];
  showArchived: boolean;
}

export const DEFAULT_PRESENTATION: GraphPresentation = {
  viewMode: 'nested',
  direction: 'RIGHT',
  reveal: [],
  showArchived: false,
};

export const PRESENTATION_FIELDS: readonly (keyof GraphPresentation)[] = [
  'viewMode',
  'direction',
  'reveal',
  'showArchived',
];

// ── the versioned tab snapshot ──────────────────────────────────────────

/**
 * The snapshot version this build writes.
 *
 * Version 1 is the shape the webview kept in `sessionStorage` before local
 * state existed: a *tolerant* document, where a garbled field quietly became a
 * default. Version 2 is the same facts stored durably and read **strictly** —
 * a garbled field is a refusal, not a repair — and it writes `touchedWithin`
 * and `neighbourhood` as explicit nulls where version 1 left them absent.
 *
 * That difference is why the version moved: absence and null mean the same
 * thing to a tolerant reader and different things to a strict one, so a v1
 * document is converted rather than read.
 */
export const SNAPSHOT_VERSION = 2;

export interface StoredViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface StoredNeighbourhood {
  anchor: string;
  hops: number;
}

/**
 * A tab's filter predicates, including the neighbourhood and recency axes.
 *
 * Sets do not survive `JSON.stringify` — they come back as `{}` — so the two
 * facet axes are arrays here and are rebuilt into sets by whoever draws them.
 * That is the one field in this document that would fail *silently* rather
 * than loudly if it were forgotten: a filter that came back empty looks
 * exactly like a filter nobody had set.
 */
export interface StoredFilter {
  statuses: string[];
  types: string[];
  needsMe: boolean;
  frontier: boolean;
  /** Days, or null for the axis being off. */
  touchedWithin: number | null;
  text: string;
  neighbourhood: StoredNeighbourhood | null;
}

export interface StoredTab {
  id: string;
  focus: string;
  sel: string | null;
  mode: 'subtree' | null;
  viewport: StoredViewport | null;
  filter: StoredFilter;
}

/**
 * One repository's tabs, as they are stored.
 *
 * "Tab snapshots retain ordered tabs, active ID, MRU order, focus, selection,
 * subtree mode, viewport, and filter predicates including neighbourhood and
 * recency. They exclude camera lock, pending camera requests, filter gesture
 * counters, drafts, and terminal processes."
 *
 * Every one of those exclusions is a thing you are in the *middle* of. A lock
 * that survived a restart would be a canvas that had mysteriously stopped
 * following its focus; a restored gesture counter would be a filter gesture
 * nobody made, and the canvas would frame it.
 */
export interface TabSnapshot {
  v: typeof SNAPSHOT_VERSION;
  tabs: StoredTab[];
  activeId: string;
  /** Most-recently-used order, most recent first, excluding the active tab. */
  mru: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A refusal, with the words a diagnosis needs. */
export interface ShapeRefusal {
  ok: false;
  /** What is wrong, in one sentence. */
  reason: string;
  /** The version stamp that was found, where there was one at all. */
  version: number | null;
}

export type SnapshotResult = { ok: true; snapshot: TabSnapshot } | ShapeRefusal;

const refuse = (reason: string, version: number | null = null): ShapeRefusal => ({
  ok: false,
  reason,
  version,
});

function strictStrings(value: unknown, what: string): string[] | string {
  if (!Array.isArray(value)) return `${what} is not an array`;
  for (const entry of value) if (typeof entry !== 'string') return `${what} holds a non-string`;
  return value as string[];
}

function strictViewport(value: unknown): StoredViewport | null | string {
  if (value === null) return null;
  if (!isRecord(value)) return 'a viewport is neither an object nor null';
  const { x, y, zoom } = value;
  if (typeof x !== 'number' || !Number.isFinite(x)) return 'a viewport x is not a finite number';
  if (typeof y !== 'number' || !Number.isFinite(y)) return 'a viewport y is not a finite number';
  if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0) {
    return 'a viewport zoom is not a positive finite number';
  }
  return { x, y, zoom };
}

function strictNeighbourhood(value: unknown): StoredNeighbourhood | null | string {
  if (value === null) return null;
  if (!isRecord(value)) return 'a neighbourhood is neither an object nor null';
  const { anchor, hops } = value;
  if (typeof anchor !== 'string' || anchor === '') return 'a neighbourhood has no anchor';
  if (typeof hops !== 'number' || !Number.isInteger(hops) || hops < 1) {
    return 'a neighbourhood depth is not a positive whole number';
  }
  return { anchor, hops };
}

function strictFilter(value: unknown): StoredFilter | string {
  if (!isRecord(value)) return 'a tab has no filter object';
  const statuses = strictStrings(value.statuses, 'a filter’s statuses');
  if (typeof statuses === 'string') return statuses;
  const types = strictStrings(value.types, 'a filter’s types');
  if (typeof types === 'string') return types;
  if (typeof value.needsMe !== 'boolean') return 'a filter’s needsMe is not a boolean';
  if (typeof value.frontier !== 'boolean') return 'a filter’s frontier is not a boolean';
  if (typeof value.text !== 'string') return 'a filter’s text is not a string';
  const touched = value.touchedWithin;
  if (touched !== null && (typeof touched !== 'number' || !Number.isFinite(touched))) {
    return 'a filter’s recency window is neither a number nor null';
  }
  const neighbourhood = strictNeighbourhood(value.neighbourhood);
  if (typeof neighbourhood === 'string') return neighbourhood;
  return {
    statuses,
    types,
    needsMe: value.needsMe,
    frontier: value.frontier,
    touchedWithin: touched as number | null,
    text: value.text,
    neighbourhood,
  };
}

function strictTab(value: unknown): StoredTab | string {
  if (!isRecord(value)) return 'a tab is not an object';
  const { id, focus, sel, mode } = value;
  if (typeof id !== 'string' || id === '') return 'a tab has no id';
  if (typeof focus !== 'string' || focus === '') return 'a tab has no focus';
  if (sel !== null && typeof sel !== 'string') return 'a tab’s selection is neither a node nor null';
  if (mode !== null && mode !== 'subtree') return 'a tab’s mode is neither subtree nor null';
  const viewport = strictViewport(value.viewport);
  if (typeof viewport === 'string') return viewport;
  const filter = strictFilter(value.filter);
  if (typeof filter === 'string') return filter;
  return { id, focus, sel, mode, viewport, filter };
}

/**
 * Read a stored snapshot, strictly, converting the shapes this build knows.
 *
 * Total, and it never repairs. Three outcomes and no fourth: a valid document
 * of the current version, a valid older document converted forward, or a
 * refusal carrying the reason and the version stamp. "Unknown shapes are
 * preserved for diagnosis and refused rather than silently erased" — the
 * preserving is the caller's job (the row is not rewritten), and this function
 * is the refusing half.
 */
export function readSnapshot(value: unknown): SnapshotResult {
  if (!isRecord(value)) return refuse('the stored snapshot is not an object');
  const version = value.v;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return refuse('the stored snapshot carries no version stamp');
  }
  if (version === 1) return convertV1(value);
  if (version !== SNAPSHOT_VERSION) {
    return refuse(
      `the stored snapshot is version ${version}, and this build reads ${SNAPSHOT_VERSION}`,
      version,
    );
  }
  return strictSnapshot(value, version);
}

function strictSnapshot(value: Record<string, unknown>, version: number): SnapshotResult {
  if (!Array.isArray(value.tabs)) return refuse('the stored snapshot has no tab list', version);
  const tabs: StoredTab[] = [];
  const seen = new Set<string>();
  for (const entry of value.tabs) {
    const tab = strictTab(entry);
    if (typeof tab === 'string') return refuse(tab, version);
    // A duplicate id makes the active tab and every close ambiguous. The
    // writer cannot produce one; a hand-edited document can.
    if (seen.has(tab.id)) return refuse(`two tabs share the id ${tab.id}`, version);
    seen.add(tab.id);
    tabs.push(tab);
  }
  if (tabs.length === 0) return refuse('the stored snapshot has no tabs in it', version);
  const activeId = value.activeId;
  if (typeof activeId !== 'string' || !seen.has(activeId)) {
    return refuse('the stored snapshot’s active tab is not one of its tabs', version);
  }
  const mru = strictStrings(value.mru, 'the stored snapshot’s mru order');
  if (typeof mru === 'string') return refuse(mru, version);
  for (const id of mru) {
    if (!seen.has(id)) return refuse(`the mru order names ${id}, which is not a tab`, version);
  }
  if (new Set(mru).size !== mru.length) return refuse('the mru order repeats a tab', version);
  return { ok: true, snapshot: { v: SNAPSHOT_VERSION, tabs, activeId, mru } };
}

/**
 * Version 1 — the web-storage document — read forward.
 *
 * The explicit converter decision 6 asks for, and the only one so far. Two
 * differences, both from v1's tolerance: it wrote `recent` where v2 writes
 * `mru`, and it left `touchedWithin` and `neighbourhood` *absent* where v2
 * writes explicit nulls. Everything else is the same facts under the same
 * names, so the conversion fills the nulls in and re-reads the result
 * strictly — which is what keeps a v1 document that was garbage from becoming
 * a v2 document that is garbage.
 */
function convertV1(value: Record<string, unknown>): SnapshotResult {
  const tabs = Array.isArray(value.tabs) ? value.tabs : [];
  const lifted = tabs.map((entry) => {
    if (!isRecord(entry)) return entry;
    const filter = isRecord(entry.filter) ? entry.filter : {};
    return {
      ...entry,
      sel: entry.sel === undefined ? null : entry.sel,
      mode: entry.mode === undefined ? null : entry.mode,
      viewport: entry.viewport === undefined ? null : entry.viewport,
      filter: {
        ...filter,
        touchedWithin: filter.touchedWithin === undefined ? null : filter.touchedWithin,
        neighbourhood: filter.neighbourhood === undefined ? null : filter.neighbourhood,
      },
    };
  });
  return strictSnapshot(
    { v: SNAPSHOT_VERSION, tabs: lifted, activeId: value.activeId, mru: value.recent ?? [] },
    1,
  );
}

/** The document a page writes, checked before it goes out. */
export function writeSnapshot(snapshot: TabSnapshot): TabSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    tabs: snapshot.tabs,
    activeId: snapshot.activeId,
    mru: snapshot.mru,
  };
}

// ── patches ─────────────────────────────────────────────────────────────

/**
 * A patch is a subset of the named fields, and nothing else.
 *
 * `undefined` means "I am not touching this", which is the whole mechanism
 * behind "two edits to different fields must not replace each other's stale
 * whole object": a window that drags the terminal divider sends a terminal
 * width and *no* panel width, so a concurrent panel drag cannot be undone by
 * it however stale that window's copy of the panel width was.
 */
export type PreferencePatch = Partial<GlobalPreferences>;
export type PresentationPatch = Partial<GraphPresentation>;

export type PatchResult<T> = { ok: true; patch: T } | { ok: false; reason: string };

function width(value: unknown, what: string): number | string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${what} is not a number`;
  if (value <= 0) return `${what} is not a positive width`;
  return Math.round(value);
}

/** Validate a preference patch: known fields only, each with a known shape. */
export function readPreferencePatch(value: unknown): PatchResult<PreferencePatch> {
  if (!isRecord(value)) return { ok: false, reason: 'a preference patch is not an object' };
  const patch: PreferencePatch = {};
  for (const key of Object.keys(value)) {
    if (!(PREFERENCE_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: `'${key}' is not a global preference` };
    }
  }
  if (value.terminalWidth !== undefined) {
    const w = width(value.terminalWidth, 'the terminal width');
    if (typeof w === 'string') return { ok: false, reason: w };
    patch.terminalWidth = w;
  }
  if (value.panelWidth !== undefined) {
    const w = width(value.panelWidth, 'the node-panel width');
    if (typeof w === 'string') return { ok: false, reason: w };
    patch.panelWidth = w;
  }
  if (value.railMode !== undefined) {
    if (value.railMode !== 'auto' && value.railMode !== 'collapsed') {
      return { ok: false, reason: 'the rail mode is neither auto nor collapsed' };
    }
    patch.railMode = value.railMode;
  }
  if (value.activityOpen !== undefined) {
    if (typeof value.activityOpen !== 'boolean') {
      return { ok: false, reason: 'the activity-drawer visibility is not a boolean' };
    }
    patch.activityOpen = value.activityOpen;
  }
  if (value.terminalShell !== undefined) {
    const shell = TERMINAL_SHELLS.find((candidate) => candidate === value.terminalShell);
    if (shell === undefined) {
      return { ok: false, reason: 'the terminal shell is neither plain nor tmux' };
    }
    patch.terminalShell = shell;
  }
  return { ok: true, patch };
}

/** Validate a presentation patch, by the same rule. */
export function readPresentationPatch(value: unknown): PatchResult<PresentationPatch> {
  if (!isRecord(value)) return { ok: false, reason: 'a presentation patch is not an object' };
  for (const key of Object.keys(value)) {
    if (!(PRESENTATION_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: `'${key}' is not a graph presentation field` };
    }
  }
  const patch: PresentationPatch = {};
  if (value.viewMode !== undefined) {
    if (value.viewMode !== 'nested' && value.viewMode !== 'tree') {
      return { ok: false, reason: 'the view mode is neither nested nor tree' };
    }
    patch.viewMode = value.viewMode;
  }
  if (value.direction !== undefined) {
    if (value.direction !== 'RIGHT' && value.direction !== 'DOWN') {
      return { ok: false, reason: 'the tree direction is neither RIGHT nor DOWN' };
    }
    patch.direction = value.direction;
  }
  if (value.reveal !== undefined) {
    const reveal = strictStrings(value.reveal, 'the visibility overrides');
    if (typeof reveal === 'string') return { ok: false, reason: reveal };
    patch.reveal = [...reveal].sort();
  }
  if (value.showArchived !== undefined) {
    if (typeof value.showArchived !== 'boolean') {
      return { ok: false, reason: 'the archived override is not a boolean' };
    }
    patch.showArchived = value.showArchived;
  }
  return { ok: true, patch };
}

/**
 * A stored preferences document, read back with the defaults filling the gaps.
 *
 * Tolerant on purpose, and it is the one place in this file that is. A stored
 * document is what a *previous* build of this same daemon wrote through the
 * strict patch validator above, so an unreadable field here means the field
 * has changed shape between builds — and answering with the default for that
 * one field is better than refusing to draw a window. The strictness that
 * matters is on the way *in*.
 */
export function readPreferences(value: unknown): GlobalPreferences {
  if (!isRecord(value)) return { ...DEFAULT_PREFERENCES };
  const patch = readPreferencePatch(pickKnown(value, PREFERENCE_FIELDS));
  return { ...DEFAULT_PREFERENCES, ...(patch.ok ? patch.patch : {}) };
}

export function readPresentation(value: unknown): GraphPresentation {
  if (!isRecord(value)) return { ...DEFAULT_PRESENTATION };
  const patch = readPresentationPatch(pickKnown(value, PRESENTATION_FIELDS));
  return { ...DEFAULT_PRESENTATION, ...(patch.ok ? patch.patch : {}) };
}

function pickKnown(value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (value[field] !== undefined) out[field] = value[field];
  return out;
}

// ── what the two operations carry ───────────────────────────────────────

/**
 * An open entry, resolved: enough to put the repository back on the switcher
 * and to reopen it, without a second round trip per entry.
 *
 * Restoring the open list means calling `repo.open` with a checkout, and an
 * entry is a tagged ID — so the checkout has to ride along. For a registration
 * it is the checkout that last resolved to it; for an unresolved legacy recent
 * it is the path that was originally recorded, which may resolve to nothing at
 * all, and that is exactly the "missing legacy window can still restore an
 * unavailable screen" case.
 */
export interface ResolvedOpenEntry extends OpenEntry {
  checkout: string;
  displayName: string;
  availability: 'available' | 'unavailable';
}

/** What `state.read` answers with. */
export interface ApplicationState {
  open: ResolvedOpenEntry[];
  selected: OpenEntry | null;
  preferences: GlobalPreferences;
  /**
   * Whether the one-time import of shared preferences from the most recently
   * opened repository has run.
   *
   * Carried here and never set by this build: the seeding itself belongs to
   * the cutover (`01M21W8A89`), and the flag exists so that ticket has
   * somewhere to record that it happened exactly once.
   */
  globalSeedCompleted: boolean;
}

/**
 * What `state.patch` takes. Every field is optional and absent means untouched.
 *
 * `open` and `selected` move together when both are given: "open and selected
 * updates commit atomically and selected must belong to the open list". A
 * patch that gave one without the other is still checked against the stored
 * value of the other, so the invariant holds after every accepted patch rather
 * than only after the ones that set both.
 */
export interface ApplicationStatePatch {
  open?: OpenEntry[];
  selected?: OpenEntry | null;
  preferences?: PreferencePatch;
}

/** What `view.read` answers with, for one registration. */
export interface RepositoryView {
  registration: string;
  /** The tabs, or null where there are none or the stored ones were refused. */
  tabs: TabSnapshot | null;
  presentation: GraphPresentation;
  /**
   * Why the stored tabs could not be read, where that is what `tabs: null`
   * means. The document itself stays in the row: it is preserved for
   * diagnosis, and the next write moves it aside rather than over it.
   */
  refusal: string | null;
}

/** What `view.write` takes: the same absent-means-untouched rule. */
export interface RepositoryViewPatch {
  tabs?: TabSnapshot;
  presentation?: PresentationPatch;
}

/** Validate an open-list entry's shape. Its *reference* is the daemon's check. */
export function readOpenEntry(value: unknown): OpenEntry | string {
  if (!isRecord(value)) return 'an open-list entry is not an object';
  const { kind, id } = value;
  if (typeof kind !== 'string' || !(OPEN_ENTRY_KINDS as readonly string[]).includes(kind)) {
    return 'an open-list entry is tagged neither registration nor legacy-recent';
  }
  if (typeof id !== 'string' || id === '') return 'an open-list entry names no id';
  return { kind: kind as OpenEntryKind, id };
}
