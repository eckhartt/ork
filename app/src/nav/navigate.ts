import type { GraphSnapshot, NavigationForm, NavigationOutcome } from '@ork/core/types';
import { frameNode, neighbourhoodTab } from '../canvas/zoom.js';
import { isReady, repoAt, selectedRepo, stateLabel, type OpenRepo, type ReposState } from '../repos/repos.js';
import { ROOT } from '../data/graph.js';
import { activeTab, followStep, locationOf, type CanvasLocation, type TabStore } from '../tabs/tabs.js';

/**
 * Performing one navigation: the whole of what a follow and an `ork zoom`
 * both do, in one place.
 *
 * Two sources reach this module and it does not know which is which. A
 * `navigate` command from the daemon carries a navigation ID and a caller
 * waiting on the answer; a follow is this window's own conclusion from an
 * `attach` event, after its debounce. They perform the *same* navigation
 * deliberately — "explicit zoom … is independent of Follow" is a statement
 * about what triggers one, not about what one does — and a second
 * implementation of "open the repository, find the tab, frame the node" would
 * be the thing that drifts.
 *
 * The order is the rule, and it is decision 8's: **revalidate the target
 * before changing the selected repository**. Everything that can refuse
 * happens while the reader is still looking at what they were looking at, so
 * "an unavailable/replaced repository or missing node leaves the current view
 * intact with an error" is true by construction rather than by unwinding.
 *
 * Three answers, matching the wire's (`NavigationOutcome`): `navigated`,
 * `refused` (about the repository), `invalid` (about the node).
 */

/** Where a navigation is going. `checkout` is empty when the service knew none. */
export interface NavTarget {
  registration: string;
  checkout: string;
  node: string;
  form: NavigationForm;
}

export interface NavResult {
  outcome: NavigationOutcome;
  reason: string | null;
}

/**
 * How long a navigation waits for a repository it had to open, and for that
 * repository's first snapshot.
 *
 * Under the daemon's five-second navigation deadline on purpose: a window that
 * answers at four seconds is a window whose caller hears `navigated` rather
 * than `ORK_UNKNOWN_DELIVERY`. Past it the window keeps the repository it
 * opened — the reader asked for nothing, but the service now holds a handle
 * and hiding that would be worse — and answers that it could not get there.
 */
export const NAV_WAIT_MS = 4_000;

/** How often the wait re-reads the window's state. */
export const NAV_POLL_MS = 25;

/**
 * Everything a navigation touches, as functions, so the whole rule above can
 * be driven without a React tree or a socket.
 */
export interface NavPorts {
  /** The open list and the selection, read fresh at every step. */
  repos: () => ReposState;
  /** The snapshot this window holds for a registration, or null for none yet. */
  snapshotFor: (registration: string) => GraphSnapshot | null;
  /** Ask the service for a repository this window does not have open. */
  openRepository: (path: string) => void;
  /**
   * Open a graph this window does not have, by its key alone — a migrated
   * graph through this device's own profile for its service (`01M44WRW8H`).
   * Absent, or false, where the window has no such thing: the legacy window
   * opens repositories by checkout only.
   */
  openGraph?: (registration: string) => boolean;
  /** Show one this window has open. Never reloads anything. */
  selectRepository: (key: string) => void;
  /** One registration's tab store, seeded from its restored arrangement. */
  tabsFor: (registration: string, at: CanvasLocation) => TabStore;
  /** Wait, injected so a suite spends no milliseconds. */
  sleep?: (ms: number) => Promise<void>;
  /** The deadline for an Open and its snapshot. */
  waitMs?: number;
}

const refused = (reason: string): NavResult => ({ outcome: 'refused', reason });
const invalid = (reason: string): NavResult => ({ outcome: 'invalid', reason });
const navigated: NavResult = { outcome: 'navigated', reason: null };

/** The entry holding this registration, or null. */
export function entryFor(repos: ReposState, registration: string): OpenRepo | null {
  return repos.open.find((repo) => repo.registration === registration) ?? null;
}

/** Does this snapshot hold that node? The whole of "is the target still there". */
export function snapshotKnows(snapshot: GraphSnapshot | null, node: string): boolean {
  if (snapshot === null) return false;
  return snapshot.nodes.some((entry) => entry.fm.id === node);
}

/**
 * Point this window at one repository's node.
 *
 * Reads its inputs through ports at every step rather than once at the top,
 * because the steps take time: an Open is a round trip, and the open list it
 * resolves into is not the one this started with.
 */
export async function navigateTo(ports: NavPorts, target: NavTarget): Promise<NavResult> {
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = ports.waitMs ?? NAV_WAIT_MS;

  // ── the repository ──────────────────────────────────────────────────
  let entry = entryFor(ports.repos(), target.registration);
  if (entry === null) {
    // Not open here. "For follow, open/select the target repository"
    // (decision 8) — so this window opens it, which is a thing the reader did
    // not ask for and which therefore has to be undoable: the selection this
    // started with is put back below if the Open does not reach `ready`.
    //
    // A local zoom for a migrated graph names no checkout at all, on purpose:
    // the window opens that graph by identity (`openGraph`), never from a
    // path somebody handed it.
    const byIdentity = target.checkout === '' && ports.openGraph !== undefined;
    if (target.checkout === '' && !byIdentity) {
      return refused(
        'this window does not have that repository open, and the service named no checkout to ' +
          'open it from',
      );
    }
    const wasSelected = selectedRepo(ports.repos())?.key ?? null;
    if (byIdentity) {
      if (!ports.openGraph!(target.registration)) {
        return refused('this window does not have that graph open and cannot open it by its identity');
      }
    } else {
      ports.openRepository(target.checkout);
    }
    const openedFrom = byIdentity ? target.registration : target.checkout;
    entry = await until(
      () => {
        const now = ports.repos();
        const byRegistration = entryFor(now, target.registration);
        if (byRegistration !== null && byRegistration.state !== 'opening') return byRegistration;
        // The entry an Open in flight carries, keyed by path until the daemon
        // answers with a registration. A refusal never grows one, so this is
        // the only side the failure arrives on.
        const pending = now.open.find(
          (repo) => repo.path === openedFrom && repo.registration === null,
        );
        return pending !== undefined && pending.state !== 'opening' ? pending : null;
      },
      deadline,
      NAV_POLL_MS,
      sleep,
    );
    if (entry === null || entry.registration !== target.registration || !isReady(entry.state)) {
      // Back where the reader was. The entry stays on the list with its state
      // named — a repository that cannot be served is still one this window
      // now knows about, and the switcher is where that belongs.
      if (wasSelected !== null && repoAt(ports.repos(), wasSelected) !== null) {
        ports.selectRepository(wasSelected);
      }
      return refused(reasonFor(entry, openedFrom));
    }
  }
  if (!isReady(entry.state)) return refused(reasonFor(entry, target.checkout));

  // ── the node, before anything moves ─────────────────────────────────
  const snapshot = await until(
    () => ports.snapshotFor(target.registration),
    deadline,
    NAV_POLL_MS,
    sleep,
  );
  if (snapshot === null) {
    return refused('that repository is open but this window has no graph for it yet');
  }
  if (!snapshotKnows(snapshot, target.node)) {
    // The tether outlived the node, or a sync took it. Nothing moves: a tab
    // spawned on a node that is not there is an empty canvas to close.
    return invalid(`that repository's graph does not hold ${target.node}`);
  }

  // ── the switch, and then the tab ────────────────────────────────────
  if (ports.repos().selected !== entry.key) ports.selectRepository(entry.key);
  const store = ports.tabsFor(target.registration, { focus: ROOT, sel: null, mode: null });
  applyToTabs(store, target.node, target.form);
  return navigated;
}

/**
 * The tab half, on a store: the two forms, and nothing about repositories.
 *
 * Separated because it is the part with rules a reader can check by reading —
 * and because the camera lock's whole meaning lives in the order of these
 * calls. "Camera lock only suppresses movement inside the selected target tab;
 * it never prevents repository/tab selection" (decision 8): the selection
 * above and the `setActive` below happen unconditionally, and only
 * `raiseCamera` consults a lock, which it does for itself.
 */
export function applyToTabs(store: TabStore, node: string, form: NavigationForm): void {
  if (form === 'plain') {
    // "Plain zoom … selects/frames the node in its active tab through the
    // existing camera intent without changing the tab's root or filters."
    // The location is the active tab's own, with the selection replaced — the
    // focus stays put, because pointing at a node is not navigating to it and
    // an agent may not re-root somebody's canvas from the command line.
    const here = locationOf(activeTab(store.getState()));
    store.raiseCamera(frameNode(node));
    store.goTo({ ...here, sel: node });
    return;
  }
  // The anchored-tab rule, shared by a follow and by `--new-tab`: "reuse a tab
  // anchored at the node, preserving its viewport … if absent, create a tab
  // focused at the graph root with the node selected and a two-hop
  // neighbourhood filter anchored there, then frame the node."
  const step = followStep(store.getState(), node);
  if (step.kind === 'none') return;
  if (step.kind === 'raise') {
    // Nothing is framed. The tab keeps its camera exactly where its reader
    // left it, which is what "preserving its viewport" means when the viewport
    // is a thing the canvas restores on arrival.
    store.setActive(step.id);
    return;
  }
  // The tab first and the frame second — load-bearing: every store method acts
  // on whatever tab is active when it is called, and `openTab`'s own focus
  // change resolves to frame-all, so a frame raised before it leaves the new
  // tab pointed at the whole graph. A new tab is born unlocked, so this one
  // always moves.
  const at = neighbourhoodTab(node);
  store.openTab({ focus: at.focus, sel: at.sel });
  store.setNeighbourhood(at.near);
  store.raiseCamera(frameNode(node));
}

/** Why this repository cannot be navigated into, in the daemon's own words. */
function reasonFor(entry: OpenRepo | null, checkout: string): string {
  if (entry === null) return `opening ${checkout} did not finish in time`;
  const named = stateLabel(entry.state) ?? entry.state;
  return entry.reason ?? `that repository is ${named}`;
}

/** Poll `read` until it answers, or the deadline passes. */
async function until<T>(
  read: () => T | null,
  ms: number,
  every: number,
  sleep: (ms: number) => Promise<void>,
): Promise<T | null> {
  const first = read();
  if (first !== null) return first;
  let waited = 0;
  while (waited < ms) {
    await sleep(every);
    waited += every;
    const now = read();
    if (now !== null) return now;
  }
  return null;
}
