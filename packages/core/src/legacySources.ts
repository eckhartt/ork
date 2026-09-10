/**
 * The legacy world the cutover reads from, and the rule for telling *missing*
 * from *corrupt*.
 *
 * Every writer of these documents is deleted from this codebase. That is the
 * point: "Preserve retired sources in backups; they never remain a second live
 * authority" (specification `01M21RJYQP`, decision 9). What is left is the
 * shapes they wrote, declared here once, so the cutover parses them in exactly
 * one place and the tests can construct them as fixtures.
 *
 * Three sources, and one distinction that runs through all of them:
 *
 * - **`recent-repos.json`** — the chassis's Open Recent list, under the
 *   application's data directory. `{ version: 1, repos: [{ path, name,
 *   lastOpened }] }`, newest first, capped at ten.
 * - **`layout/main.json`** — the presentation document on each repository's
 *   own data branch. Five keys held preferences (`view`, `split`, `terminal`,
 *   `rail`, `activity`) and one held per-repository presentation
 *   (`visibility`); anything else was somebody's and is not read here.
 * - **the tab export** — the bridge document captured from the old UI *while
 *   it was alive*, because its tab state lived in `sessionStorage` and
 *   "vanished legacy sessionStorage has no recoverable source unless captured
 *   before closure". Each window carries a version-1 snapshot, which
 *   `readSnapshot` already converts forward.
 *
 * **Absent is not malformed.** "Missing versus corrupt legacy sources are
 * distinguished: absent uses defaults and records the absence, malformed fails
 * conversion." So every reader here answers with one of three things and never
 * repairs: `absent`, `malformed` with the reason, or `present` with the parsed
 * document. Deciding what to do about each is the cutover's; saying which it
 * is, is this module's.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  SNAPSHOT_VERSION,
  readSnapshot,
  type GlobalPreferences,
  type GraphPresentation,
  type RailMode,
  type TabSnapshot,
  type TreeDirection,
  type ViewMode,
} from './viewState.js';

/**
 * The endpoint a per-repository daemon bound, derived from the repository
 * path: "old explicit socket locations receive an upgrade-required responder
 * while maintenance is active so inherited clients fail rather than attach to
 * the new global service".
 *
 * It sits inside the common directory, beside `repo.lock` and the maintenance
 * fence, which is why one lock covers all three.
 */
export const LEGACY_ENDPOINT_FILE = 'ork.sock';

export function legacyEndpointPath(commonDir: string): string {
  return join(commonDir, 'ork', LEGACY_ENDPOINT_FILE);
}

/** The legacy per-repository tether file. Backed up and retired, never imported. */
export const LEGACY_TETHERS_FILE = 'tethers.json';

export function legacyTethersPath(commonDir: string): string {
  return join(commonDir, 'ork', LEGACY_TETHERS_FILE);
}

/** The chassis's recents document, under the application data directory. */
export const LEGACY_RECENTS_FILE = 'recent-repos.json';

/** The application data directory the chassis wrote its recents into. */
export const LEGACY_APP_IDENTIFIER = 'dev.ork.app';

/**
 * Where the old application kept its recents on this platform.
 *
 * A guess, and it is treated as one: the cutover takes an explicit path when
 * it is given one, and an absent file here is recorded as absence rather than
 * as an error. macOS is the only platform this build ships on (decision 9's
 * out-of-scope note), so there is one branch and it is named.
 */
export function legacyRecentsPath(home = homedir()): string {
  return join(home, 'Library', 'Application Support', LEGACY_APP_IDENTIFIER, LEGACY_RECENTS_FILE);
}

/**
 * What a legacy document read as.
 *
 * Absent and malformed are separate members rather than a nullable value with
 * a reason, because the cutover branches on them differently and a caller that
 * has to remember to check a second field will one day not.
 */
export type LegacyReading<T> =
  | { kind: 'absent'; path: string }
  | { kind: 'malformed'; path: string; reason: string }
  | { kind: 'present'; path: string; value: T };

const absent = <T>(path: string): LegacyReading<T> => ({ kind: 'absent', path });
const malformed = <T>(path: string, reason: string): LegacyReading<T> => ({
  kind: 'malformed',
  path,
  reason,
});
const present = <T>(path: string, value: T): LegacyReading<T> => ({ kind: 'present', path, value });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Read a file and parse it as JSON, keeping absence and corruption apart.
 *
 * A file that is not there is `absent`; a file that is there and will not
 * parse is `malformed`, and so is a file that cannot be read for any other
 * reason — an unreadable file is present and this build cannot say what is in
 * it, which is precisely not the same as one that does not exist.
 */
function readJsonDocument(path: string): LegacyReading<unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return absent(path);
    return malformed(path, `it could not be read: ${(err as Error).message}`);
  }
  try {
    return present(path, JSON.parse(text) as unknown);
  } catch (err) {
    return malformed(path, `it is not valid JSON: ${(err as Error).message}`);
  }
}

// ── recent-repos.json ───────────────────────────────────────────────────

/** The document version the chassis wrote. A newer one is not read. */
export const LEGACY_RECENTS_VERSION = 1;

/** One entry of the old Open Recent list, exactly as it was stored. */
export interface LegacyRecent {
  /** The canonical checkout path, as it was recorded. Never resolved here. */
  path: string;
  /** The basename, recorded at write time. */
  name: string;
  /** ISO 8601. */
  lastOpened: string;
  /** Position in the list, most recent first. */
  order: number;
}

/**
 * Read the legacy recents list.
 *
 * Strictly, unlike the chassis's own reader — that one answers an unreadable
 * document with an empty list, because "a convenience must never be what stops
 * the app opening a repo". Here it is not a convenience: it is the input to a
 * one-time import that will never be run again, and silently importing nothing
 * because a byte was wrong is the failure mode decision 9 forbids.
 */
export function readLegacyRecents(path: string): LegacyReading<LegacyRecent[]> {
  const document = readJsonDocument(path);
  if (document.kind !== 'present') return document as LegacyReading<LegacyRecent[]>;
  const value = document.value;
  if (!isRecord(value)) return malformed(path, 'the recents document is not an object');
  if (value.version !== LEGACY_RECENTS_VERSION) {
    return malformed(
      path,
      `the recents document is version ${JSON.stringify(value.version)}, and this build reads ` +
        `${LEGACY_RECENTS_VERSION}`,
    );
  }
  if (!Array.isArray(value.repos)) return malformed(path, 'the recents document has no repo list');
  const recents: LegacyRecent[] = [];
  for (const [index, entry] of value.repos.entries()) {
    if (!isRecord(entry)) return malformed(path, `recent ${index} is not an object`);
    const { path: checkout, name, lastOpened } = entry;
    if (typeof checkout !== 'string' || checkout === '') {
      return malformed(path, `recent ${index} has no path`);
    }
    if (typeof lastOpened !== 'string' || lastOpened === '') {
      return malformed(path, `recent ${index} has no last-opened time`);
    }
    recents.push({
      path: checkout,
      name: typeof name === 'string' && name !== '' ? name : basename(checkout),
      lastOpened,
      order: index,
    });
  }
  return present(path, recents);
}

// ── layout/main.json ────────────────────────────────────────────────────

/** The one layout document that ever held preferences, on the data branch. */
export const LEGACY_LAYOUT_DOCUMENT = 'layout/main.json';

/**
 * What one repository's `layout/main.json` carried, split the way the new
 * schema splits it.
 *
 * `preferences` is the shared window arrangement — "global pane settings", the
 * four fields decision 6 names — and only the seed repository's copy is ever
 * used. `presentation` is per repository and every repository's own copy is
 * imported: "per-repository presentation remains per repository".
 *
 * Both are *partial*. A key the document did not carry is a key the reader
 * never set, and absent fields "use existing defaults" rather than being
 * written as defaults over something else.
 */
export interface LegacyLayout {
  preferences: Partial<GlobalPreferences>;
  presentation: Partial<GraphPresentation>;
  /** Keys this build does not migrate, left in Git and named for the report. */
  retained: string[];
}

const VIEW_MODES: readonly ViewMode[] = ['nested', 'tree'];
const DIRECTIONS: readonly TreeDirection[] = ['RIGHT', 'DOWN'];
const RAIL_MODES: readonly RailMode[] = ['auto', 'collapsed'];

/** A stored width: the old writer rounded, so anything else is corruption. */
function legacyWidth(value: unknown, what: string): number | string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${what} is not a number`;
  if (value <= 0) return `${what} is not a positive width`;
  return Math.round(value);
}

/**
 * Read one repository's legacy layout document.
 *
 * **Read this before the format-3 conversion runs.** The conversion strips the
 * five migrated keys out of this file, so a cutover that converted first and
 * parsed afterwards would import defaults and call them the reader's
 * preferences. That ordering is why staging precedes conversion in the phase
 * machine and why staged rows are durable before a single commit is made.
 */
export function readLegacyLayout(dataDir: string): LegacyReading<LegacyLayout> {
  const path = join(dataDir, LEGACY_LAYOUT_DOCUMENT);
  const document = readJsonDocument(path);
  if (document.kind !== 'present') return document as LegacyReading<LegacyLayout>;
  const value = document.value;
  if (!isRecord(value)) return malformed(path, 'the layout document is not an object');

  const preferences: Partial<GlobalPreferences> = {};
  const presentation: Partial<GraphPresentation> = {};
  const retained: string[] = [];

  for (const [key, held] of Object.entries(value)) {
    switch (key) {
      case 'split': {
        if (!isRecord(held)) return malformed(path, "the 'split' key is not an object");
        const width = legacyWidth(held.width, "the node panel's stored width");
        if (typeof width === 'string') return malformed(path, width);
        preferences.panelWidth = width;
        break;
      }
      case 'terminal': {
        if (!isRecord(held)) return malformed(path, "the 'terminal' key is not an object");
        const width = legacyWidth(held.width, "the terminal's stored width");
        if (typeof width === 'string') return malformed(path, width);
        preferences.terminalWidth = width;
        break;
      }
      case 'rail': {
        if (!isRecord(held)) return malformed(path, "the 'rail' key is not an object");
        const mode = RAIL_MODES.find((candidate) => candidate === held.mode);
        if (mode === undefined) {
          return malformed(path, `the rail mode ${JSON.stringify(held.mode)} is not one this build knows`);
        }
        preferences.railMode = mode;
        break;
      }
      case 'activity': {
        if (!isRecord(held)) return malformed(path, "the 'activity' key is not an object");
        if (typeof held.open !== 'boolean') {
          return malformed(path, "the activity drawer's stored visibility is not a boolean");
        }
        preferences.activityOpen = held.open;
        break;
      }
      case 'view': {
        if (!isRecord(held)) return malformed(path, "the 'view' key is not an object");
        const mode = VIEW_MODES.find((candidate) => candidate === held.mode);
        if (mode === undefined) {
          return malformed(path, `the view mode ${JSON.stringify(held.mode)} is not one this build knows`);
        }
        const direction = DIRECTIONS.find((candidate) => candidate === held.direction);
        if (direction === undefined) {
          return malformed(
            path,
            `the tree direction ${JSON.stringify(held.direction)} is not one this build knows`,
          );
        }
        presentation.viewMode = mode;
        presentation.direction = direction;
        break;
      }
      case 'visibility': {
        if (!isRecord(held)) return malformed(path, "the 'visibility' key is not an object");
        const reveal = held.reveal;
        if (!Array.isArray(reveal) || reveal.some((entry) => typeof entry !== 'string')) {
          return malformed(path, 'the stored visibility reveals something that is not a type name');
        }
        if (typeof held.showArchived !== 'boolean') {
          return malformed(path, "the stored visibility's archived flag is not a boolean");
        }
        presentation.reveal = [...(reveal as string[])].sort();
        presentation.showArchived = held.showArchived;
        break;
      }
      default:
        // "Retain unknown layout keys unchanged in Git, with no active UI
        // writer interpreting them as preferences." Named here so the report
        // can say what was left rather than leaving it silently.
        retained.push(key);
    }
  }

  return present(path, { preferences, presentation, retained });
}

// ── the tab export ──────────────────────────────────────────────────────

/** The bridge document's marker and version. */
export const TAB_EXPORT_KIND = 'ork-tab-export';
export const TAB_EXPORT_VERSION = 1;

/** One window of the old application, as the export captured it. */
export interface ExportedWindow {
  /** The checkout that window had open, as the old UI recorded it. */
  checkout: string;
  /** True for the window that was last active. At most one, by convention. */
  active: boolean;
  /** Its tabs, converted forward from the web-storage shape. */
  tabs: TabSnapshot;
}

export interface TabExport {
  capturedAt: string | null;
  windows: ExportedWindow[];
}

/**
 * Read a tab export captured from the old UI.
 *
 * "The current legacy tab source is sessionStorage, which is not reliably
 * available after closing the old window. Preserve any available export
 * captured while the old UI is alive." There is no way to produce one after
 * the fact, so the absence of this file is an ordinary outcome and the cutover
 * says so plainly rather than pretending it recovered anything.
 *
 * Each window's snapshot goes through `readSnapshot`, which converts the
 * version-1 document forward and refuses anything it cannot read strictly —
 * so a garbled export is `malformed` and fails the conversion, exactly as a
 * garbled layout document does.
 */
export function readTabExport(path: string): LegacyReading<TabExport> {
  const document = readJsonDocument(path);
  if (document.kind !== 'present') return document as LegacyReading<TabExport>;
  const value = document.value;
  if (!isRecord(value)) return malformed(path, 'the tab export is not an object');
  if (value.ork !== TAB_EXPORT_KIND) {
    return malformed(path, `the tab export is not an ${TAB_EXPORT_KIND} document`);
  }
  if (value.version !== TAB_EXPORT_VERSION) {
    return malformed(
      path,
      `the tab export is version ${JSON.stringify(value.version)}, and this build reads ` +
        `${TAB_EXPORT_VERSION}`,
    );
  }
  if (!Array.isArray(value.windows)) return malformed(path, 'the tab export has no window list');

  const windows: ExportedWindow[] = [];
  for (const [index, entry] of value.windows.entries()) {
    if (!isRecord(entry)) return malformed(path, `exported window ${index} is not an object`);
    const checkout = entry.checkout;
    if (typeof checkout !== 'string' || checkout === '') {
      return malformed(path, `exported window ${index} names no checkout`);
    }
    const read = readSnapshot(entry.tabs);
    if (!read.ok) {
      return malformed(path, `exported window ${index} (${checkout}) holds no readable tabs: ${read.reason}`);
    }
    windows.push({ checkout, active: entry.active === true, tabs: read.snapshot });
  }
  return present(path, {
    capturedAt: typeof value.capturedAt === 'string' ? value.capturedAt : null,
    windows,
  });
}

// ── the one-time seed ───────────────────────────────────────────────────

/** A candidate for the global preference seed. */
export interface SeedCandidate {
  /** The canonical common directory: the tie-break of last resort. */
  commonDir: string;
  /** The checkout the recents list named, or the declared path. */
  checkout: string;
  /** ISO 8601 last-opened time, or null where nothing recorded one. */
  lastOpened: string | null;
  /** Position in the legacy recents list, or null where it named none. */
  recentsOrder: number | null;
  /** The preferences this repository's layout document carried. */
  preferences: Partial<GlobalPreferences>;
}

export interface SeedDecision {
  /** The repository the seed came from, or null where none was available. */
  source: string | null;
  /** Why that one, in a sentence the report prints. */
  why: string;
  /** The seeded preferences: the source's fields over the defaults. */
  preferences: GlobalPreferences;
}

/**
 * Choose the one repository the shared pane settings are seeded from.
 *
 * "Seed global pane settings once from the most recently opened available
 * repository, using recents order and canonical path as deterministic
 * tie-break; absent fields use existing defaults. If no source is available,
 * seed defaults and mark complete."
 *
 * Three keys, in that order, and the last one is total: two repositories
 * cannot share a canonical common directory, so this function has no
 * undetermined case and the same inventory always seeds the same way. That is
 * what "deterministic" is for — a cutover run twice on a copied home must not
 * produce two different windows.
 */
export function decideSeed(candidates: readonly SeedCandidate[]): SeedDecision {
  if (candidates.length === 0) {
    return {
      source: null,
      why: 'no available repository supplied a legacy layout document, so the defaults were seeded',
      preferences: { ...DEFAULT_PREFERENCES },
    };
  }
  const ordered = [...candidates].sort(compareSeedCandidates);
  const chosen = ordered[0]!;
  return {
    source: chosen.commonDir,
    why:
      `${chosen.checkout} is the most recently opened available repository` +
      (chosen.lastOpened === null ? ' (nothing recorded a last-opened time)' : ` (${chosen.lastOpened})`),
    preferences: { ...DEFAULT_PREFERENCES, ...chosen.preferences },
  };
}

function compareSeedCandidates(a: SeedCandidate, b: SeedCandidate): number {
  // Most recently opened first. A repository with no recorded time sorts after
  // every repository that has one: an unknown time is not a recent one.
  if (a.lastOpened !== b.lastOpened) {
    if (a.lastOpened === null) return 1;
    if (b.lastOpened === null) return -1;
    return a.lastOpened < b.lastOpened ? 1 : -1;
  }
  // Then recents order, lowest first — the legacy list is most recent first,
  // so it is the tie-break that agrees with the clock rather than fighting it.
  if (a.recentsOrder !== b.recentsOrder) {
    if (a.recentsOrder === null) return 1;
    if (b.recentsOrder === null) return -1;
    return a.recentsOrder - b.recentsOrder;
  }
  // And the canonical path, which no two repositories share.
  return a.commonDir < b.commonDir ? -1 : a.commonDir > b.commonDir ? 1 : 0;
}

/** The presentation a repository's layout gave, over this build's defaults. */
export function presentationFrom(layout: Partial<GraphPresentation>): GraphPresentation {
  return { ...DEFAULT_PRESENTATION, ...layout };
}

/**
 * What a tab focused on the whole graph holds, as the page spells it.
 *
 * The webview's own `ROOT` (`app/src/data/graph.ts`); named here because the
 * cutover writes tab snapshots the page will read back, and a snapshot focused
 * on a string the page does not recognize as the root is a tab that opens on
 * a node that is not there. `app/src/tabs/persist.test.ts` asserts the two
 * are the same string.
 */
export const ROOT_FOCUS = 'root';

/**
 * One root tab per imported open repository — what a cutover with no export
 * initializes instead of tabs.
 *
 * "Without such an export, explicitly report that the legacy application
 * supplied no durable tab snapshot, import available preferences/recents, and
 * initialize one root tab per imported open repository." One tab, focused at
 * the graph root, no selection, no filters: the state a window that had never
 * been opened would be in, which is honest about what is known.
 */
export function rootTabSnapshot(root: string = ROOT_FOCUS): TabSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    tabs: [
      {
        id: 'tab-1',
        focus: root,
        sel: null,
        mode: null,
        viewport: null,
        filter: {
          statuses: [],
          types: [],
          needsMe: false,
          frontier: false,
          touchedWithin: null,
          text: '',
          neighbourhood: null,
        },
      },
    ],
    activeId: 'tab-1',
    mru: [],
  };
}
