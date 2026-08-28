/**
 * The tab list across a reload — and only across a reload.
 *
 * `sessionStorage`, per the ruling (`01m11eymwk` §4): a window that reloads
 * comes back with the tabs it had, and an app that restarts opens one tab at
 * the boot route, as it always has. That is the lifetime of "I am in the
 * middle of looking at three things", and the same one the terminal pane's
 * open state uses next door. `localStorage` would make the tab list something
 * a machine remembers about a repo a week later, which is a bigger promise —
 * stale node ids, tabs pointing at nodes that were archived — and the ruling
 * deferred it deliberately.
 *
 * Keyed by repo, because web storage is per ORIGIN and this app is one origin
 * however many repos are open in it (`01m11dyfc3`, requirements). `reload_root`
 * navigates rather than restarting the process, so an unscoped key would hand
 * the previous repo's tabs to the next one — and every focus in them would name
 * a node that does not exist.
 *
 * What comes back is deliberately less than what went out. A tab is restored
 * to WHERE it was looking, not to what it was in the middle of:
 *
 * - the camera **lock** is dropped, because the glossary says so in as many
 *   words — a lock is a thing you do for the next few minutes, and one that
 *   survived a reload would be a canvas that had mysteriously stopped
 *   following the focus;
 * - the pending camera **request** is dropped, because it is a move that was
 *   asked for in a drawing that no longer exists;
 * - `filter.edits` restarts at zero, because it counts gestures made this
 *   session — a restored counter would be a filter gesture nobody made, and
 *   the canvas would frame it.
 *
 * The **viewport** does come back, so switching between restored tabs still
 * puts each one where it was. The active tab's own viewport is not re-applied
 * on load: a reload frames the focus, exactly as it did before there were
 * tabs, and that is one behaviour this ticket had no reason to change.
 */

import {
  DEFAULT_HOPS,
  NO_FILTER,
  TOUCHED_WINDOWS,
  type FilterState,
  type Neighbourhood,
  type NeighbourhoodHops,
  type TouchedWithin,
} from '../canvas/filter.js';
import { repoScopedKey } from '../launch/repoScope.js';
import type { CameraViewport } from '../canvas/camera.js';
import { initialTabs, newTab, type CanvasLocation, type Tab, type TabsState } from './tabs.js';

/** What the tab list is stored under. Never used bare — see `tabsKey`. */
export const TABS_KEY = 'ork:tabs';

/** The key for one repo's tab list. */
export function tabsKey(repo: string | null): string {
  return repoScopedKey(TABS_KEY, repo);
}

/**
 * The stored shape, versioned.
 *
 * A version rather than duck-typing, so a build that changes what a tab is can
 * ignore the previous session's answer outright instead of half-reading it.
 * The reader treats an unknown version exactly like a corrupt value: one tab,
 * at the URL, which is always a correct window.
 *
 * Sets do not survive `JSON.stringify` — they come back as `{}` — so the two
 * facet sets are written as arrays and rebuilt on the way in. That is the one
 * piece of this that would fail silently rather than loudly if it were
 * forgotten: a filter that came back empty looks exactly like a filter nobody
 * had set.
 *
 * **A new field is not on its own a reason to bump this.** The version buys
 * one thing — refusing a value that would be HALF read — and a field whose
 * absence has a correct meaning cannot be half read: a v1 tab list has no
 * `neighbourhood`, `readFilter` gives it `null`, and `null` is exactly what a
 * session that never set one had. Bumping would throw away the reader's open
 * tabs on the build that shipped the axis, to arrive at the same tabs. Bump
 * when an existing field changes shape or meaning; add tolerantly otherwise.
 */
const VERSION = 1;

interface StoredFilter {
  statuses: string[];
  types: string[];
  needsMe: boolean;
  frontier: boolean;
  /** Absent when the recency axis is off, so `any` and a pre-axis tab agree. */
  touchedWithin?: TouchedWithin;
  text: string;
  /**
   * Absent when the axis is off, rather than written as `null`: the reader
   * treats the two the same, and a v1 value is then simply one where it is
   * always absent.
   *
   * The anchor is a node id, so this is the second thing in here that can go
   * stale while the window is closed — the focus already could. Neither is
   * re-validated on the way in: the graph is not loaded yet at that point, and
   * an anchor naming a node that has gone gives an empty canvas the reader can
   * see and clear, which beats a filter that silently disappeared.
   */
  neighbourhood?: { anchor: string; hops: number };
}

interface StoredTab {
  id: string;
  focus: string;
  sel: string | null;
  mode: 'subtree' | null;
  viewport: CameraViewport | null;
  filter: StoredFilter;
}

interface StoredTabs {
  v: number;
  tabs: StoredTab[];
  activeId: string;
  recent: string[];
}

function storeFilter(predicates: FilterState): StoredFilter {
  return {
    statuses: [...predicates.statuses],
    types: [...predicates.types],
    needsMe: predicates.needsMe,
    frontier: predicates.frontier,
    // Written absent rather than as null when off, so a tab list from before
    // the axis existed and one whose reader never set a window are the same
    // bytes — and the reader below cannot tell them apart, which is right.
    ...(predicates.touchedWithin === null ? {} : { touchedWithin: predicates.touchedWithin }),
    text: predicates.text,
    ...(predicates.neighbourhood
      ? {
          neighbourhood: {
            anchor: predicates.neighbourhood.anchor,
            hops: predicates.neighbourhood.hops,
          },
        }
      : {}),
  };
}

function storeTab(tab: Tab): StoredTab {
  return {
    id: tab.id,
    focus: tab.focus,
    sel: tab.sel,
    mode: tab.mode,
    viewport: tab.viewport,
    filter: storeFilter(tab.filter.predicates),
  };
}

/** The whole tab list as it will be written. Exported for the round-trip test. */
export function storeTabs(state: TabsState): string {
  const stored: StoredTabs = {
    v: VERSION,
    tabs: state.tabs.map(storeTab),
    activeId: state.activeId,
    recent: [...state.recent],
  };
  return JSON.stringify(stored);
}

// ── reading it back ──────────────────────────────────────────────────────
// Everything below is total. A stored value is the previous build's, or a
// hand-edited one, or half-written by a window that was killed mid-write, and
// none of those is a reason to open a window with no canvas in it.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

function readViewport(value: unknown): CameraViewport | null {
  if (!isRecord(value)) return null;
  const { x, y, zoom } = value;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom) || zoom <= 0) return null;
  return { x, y, zoom };
}

/**
 * The neighbourhood, or nothing.
 *
 * The anchor decides whether there is an axis at all — without one there is
 * nothing to be near, so a garbled anchor drops the whole thing. A garbled
 * DEPTH does not: the reader asked to be near that node, and the default is a
 * better answer to "how near" than throwing the ask away.
 */
function readNeighbourhood(value: unknown): Neighbourhood | null {
  if (!isRecord(value)) return null;
  const { anchor, hops } = value;
  if (typeof anchor !== 'string' || anchor === '') return null;
  const depth: NeighbourhoodHops = hops === 1 || hops === 2 || hops === 3 ? hops : DEFAULT_HOPS;
  return { anchor, hops: depth };
}

/**
 * A stored recency window, or `null` for off.
 *
 * Only the three the control offers survive. A stored `14` is not a window any
 * gesture could have set, so it is a hand-edited or a future build's value, and
 * `any` is the honest reading — the version stamp exists to refuse a value that
 * would be *half* read, and a field whose absence has a correct meaning cannot
 * be half read.
 */
function readTouchedWithin(value: unknown): TouchedWithin | null {
  return TOUCHED_WINDOWS.find((days) => days === value) ?? null;
}

function readFilter(value: unknown): FilterState {
  if (!isRecord(value)) return NO_FILTER;
  return {
    ...NO_FILTER,
    statuses: new Set(strings(value.statuses)),
    types: new Set(strings(value.types)),
    needsMe: value.needsMe === true,
    frontier: value.frontier === true,
    touchedWithin: readTouchedWithin(value.touchedWithin),
    text: typeof value.text === 'string' ? value.text : '',
    neighbourhood: readNeighbourhood(value.neighbourhood),
  };
}

function readTab(value: unknown): Tab | null {
  if (!isRecord(value)) return null;
  const { id, focus, sel, mode } = value;
  if (typeof id !== 'string' || id === '') return null;
  if (typeof focus !== 'string' || focus === '') return null;
  const at: CanvasLocation = {
    focus,
    sel: typeof sel === 'string' ? sel : null,
    // The URL's own validator drops an unknown mode; this is the same rule for
    // the same reason, one storage layer down.
    mode: mode === 'subtree' ? 'subtree' : null,
  };
  return {
    ...newTab(id, at),
    filter: { predicates: readFilter(value.filter), edits: 0 },
    viewport: readViewport(value.viewport),
  };
}

/**
 * The tab list this window opened with, or one fresh tab at `at`.
 *
 * The active tab's location is NOT reconciled against the URL here, and does
 * not need to be: `useUrlMirror` starts with nothing mirrored, so its first
 * run adopts the address bar into the active tab whenever the two disagree.
 * That is the right winner — an address the reader typed or a deep link they
 * followed beats what the window happened to be showing before it reloaded —
 * and it is one rule rather than two.
 *
 * Takes the store rather than reaching for `sessionStorage`, so a store that
 * is absent and a store that throws are both reachable from a test instead of
 * only from a locked-down webview.
 */
export function readTabs(
  store: Pick<Storage, 'getItem'> | undefined | null,
  repo: string | null,
  at: CanvasLocation,
): TabsState {
  let raw: string | null = null;
  try {
    raw = store?.getItem(tabsKey(repo)) ?? null;
  } catch {
    return initialTabs(at);
  }
  if (raw === null) return initialTabs(at);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return initialTabs(at);
  }
  if (!isRecord(parsed) || parsed.v !== VERSION) return initialTabs(at);

  const seen = new Set<string>();
  const tabs: Tab[] = [];
  for (const entry of Array.isArray(parsed.tabs) ? parsed.tabs : []) {
    const tab = readTab(entry);
    // A duplicate id would make `activeTab` and every close ambiguous. The
    // writer cannot produce one; a hand-edited value can.
    if (tab && !seen.has(tab.id)) {
      seen.add(tab.id);
      tabs.push(tab);
    }
  }
  if (tabs.length === 0) return initialTabs(at);

  const stored = typeof parsed.activeId === 'string' ? parsed.activeId : '';
  const activeId = seen.has(stored) ? stored : tabs[0]!.id;
  const recent = strings(parsed.recent).filter(
    (id, index, all) => seen.has(id) && id !== activeId && all.indexOf(id) === index,
  );
  // `seq` restarts: camera serials only have to be unique among the requests
  // alive at one moment, and no request survives a reload.
  return { tabs, activeId, recent, seq: 0 };
}

/** Remember the tab list for the next load of this session. */
export function writeTabs(
  store: Pick<Storage, 'setItem'> | undefined | null,
  repo: string | null,
  state: TabsState,
): void {
  try {
    store?.setItem(tabsKey(repo), storeTabs(state));
  } catch {
    // A webview with storage denied still gets tabs; it just forgets them on
    // reload. Never worth an exception out of a store subscription.
  }
}
