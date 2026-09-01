import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { Link } from '@tanstack/react-router';
import {
  hiddenByDefaultTypes,
  type GraphSnapshot,
  type NodeSnapshot,
} from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { lineage, nodesById, ROOT } from '../data/graph.js';
import { statusFacetGroups } from '../data/taxonomy.js';
import { ActivityDrawer } from '../canvas/ActivityDrawer.js';
import { Canvas } from '../canvas/Canvas.js';
import { TerminalPane } from '../canvas/TerminalPane.js';
import { AppliedStrip, FilterRail } from '../canvas/FilterRail.js';
import { DEFAULT_HOPS, projectTree, type FilterState } from '../canvas/filter.js';
import { facetCounts, railCollapsedNext, railIsStrip } from '../canvas/rail.js';
import { toggleRailMode } from '../canvas/railPrefs.js';
import { useActiveTab, useTabCamera, useTabStore, useUrlMirror } from '../tabs/useTabs.js';
import { followStep, type CanvasLocation } from '../tabs/tabs.js';
import { readFollowEnabled, useFollowEvents, writeFollowEnabled } from '../canvas/follow.js';
import {
  PresenceContext,
  PresenceStore,
  usePresenceEvents,
  usePresenceHealth,
} from '../canvas/presence.js';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
} from '../canvas/splitPane.js';
import {
  DEFAULT_TERMINAL_WIDTH,
  MIN_TERMINAL_WIDTH,
  clampTerminalWidth,
} from '../canvas/terminalSplit.js';
import {
  readTerminalOpen,
  terminalShortcut,
  writeTerminalOpen,
} from '../canvas/terminalState.js';
import {
  HIDDEN_PANE,
  PANE_STYLE,
  closingPane,
  effectiveMaximized,
  maximizeToken,
  paneLayout,
  restoresOnEscape,
  takesTyping,
  toggleMaximize,
  type Maximized,
  type MaximizePane,
} from '../canvas/maximize.js';
import { currentRepo } from '../launch/repoScope.js';
import { ancestorsOf, buildTree, isContainer } from '../canvas/tree.js';
import { useCanvasPrefs } from '../canvas/useCanvasView.js';
import { useNodeMenu } from '../canvas/useNodeMenu.js';
import { useZoomEvents, type ZoomTab } from '../canvas/zoom.js';
import {
  deviationsFrom,
  hiddenTypesFor,
  hideArchivedFor,
  restingFilter,
} from '../canvas/visibility.js';
import { facetsBySnapshot } from '../canvas/wayfinder.js';
import { filterableTypes } from '../canvas/writer.js';
import { canvasSearch } from './canvasSearch.js';
import { NodePanel } from './NodePanel.js';

/** Shared fallback, module-scope so the memos below keep their identity. */
const EMPTY_SNAPSHOT: GraphSnapshot = { nodes: [], problems: [] };

/**
 * The page owns the filter now, not the canvas: the rail sits to the LEFT of
 * the breadcrumb and canvas, full height, so the state it edits has to live
 * above both. The canvas stays a pure function of (graph, collapse set,
 * filter) — it just receives the arguments instead of assembling them.
 */
export function CanvasPage({
  url,
}: {
  /**
   * Where the ADDRESS BAR says this window is — the route's params and search,
   * as one value.
   *
   * Not what the page draws. The page draws the active tab, and the URL
   * mirrors it (decision `01m11eymwk`): the router carries a location because
   * deep links need one, but it does not own it, because an inactive tab has a
   * focus and a selection with no address bar to keep them in. `useUrlMirror`
   * is the whole of the agreement between the two.
   */
  url: CanvasLocation;
}) {
  const { snapshot, status, error, info, rpc, subscribe } = useOrk();
  const store = useTabStore();
  useUrlMirror(url);
  const tab = useActiveTab();
  /** Where THIS tab is pointed. Everything below reads these three, not `url`. */
  const focusId = tab.focus;
  const selectedId = tab.sel;
  /**
   * Whether the focused node is the whole canvas or just where the camera is
   * pointed. This is the entire difference between drill-in and focus:
   * `focusId` says where you are, and this says whether anything outside it
   * exists.
   *
   * It travels with the focus — in the tab, and in the `?mode=subtree` that
   * mirrors it — because it used to be React state beside a `focusId` that was
   * not, and focusing from the root set the state and then navigated. For the
   * commits in between, subtree mode was on at the root — which is the one
   * combination that cannot be — and the effect that guarded the invariant
   * dutifully turned the mode back off mid-transition. The node got framed and
   * never rooted. One move carries both now, so the gap does not exist, and
   * the invariant holds structurally: the links that go home carry no mode.
   */
  const subtree = tab.mode === 'subtree';
  /**
   * The camera — the ACTIVE TAB's, projected into the channel shape, so the
   * rail's lock and the surfaces that raise intents (the panel's relation
   * links, the activity drawer) reach the same one the canvas applies from.
   */
  const camera = useTabCamera();
  /**
   * Move within the canvas, carrying the mode AND the selection. The mode
   * rides along so everything inside the subtree stays inside it; the
   * selection rides along because the panel closes only from its own close
   * button — a drill-in, a crumb, a focus, a menu action must never take it.
   * The places that mean to change either say so: `focusSubtree` turns the
   * mode on, the home link (which carries no mode) turns it off, and the
   * panel's close is the one move that passes `sel: null`.
   *
   * It writes the TAB. The address bar follows a beat later, from the mirror —
   * which is what makes this the same call whether the tab is on screen or
   * not, and what T2 needs to move a tab nobody is looking at.
   */
  const go = useCallback(
    (
      id: string,
      sel: string | null = selectedId,
      mode: 'subtree' | null = subtree ? 'subtree' : null,
    ) => store.goTo({ focus: id, sel, mode }),
    [store, selectedId, subtree],
  );
  /**
   * The context menu's strong form of drill-in: make this node the whole
   * canvas. ONE navigation — the focus and the mode together. The old pair,
   * `setSubtree(true)` then a navigate, is the whole of the framed-but-not-
   * rooted bug, and there is no longer a way to write it.
   */
  const focusSubtree = useCallback((id: string) => go(id, selectedId, 'subtree'), [go, selectedId]);
  /** A node was just created, anywhere: select it without moving the focus. */
  const selectNode = useCallback((id: string) => go(focusId, id), [go, focusId]);
  /**
   * The node menu's **open in new tab** — a fresh view of one node, and it
   * becomes the tab on screen.
   *
   * The one spawn path: `openTab` with a target does the whole of it, filter
   * and lock and framing included, so nothing here decides anything but WHICH
   * node. The selection rides along for the reason `ork zoom`'s does — the
   * panel should be showing what the new tab is looking at — and the mode does
   * not, because opening a tab on a node is not the strong drill-in that makes
   * it the whole canvas.
   *
   * Depends on the store alone, so it is stable for the life of the window.
   */
  const openInNewTab = useCallback(
    (id: string) => store.openTab({ focus: id, sel: id }),
    [store],
  );
  /**
   * `ork zoom --new-tab` — the third caller of the one spawn path, and the
   * only one that arrives from outside the window.
   *
   * It performs an action `canvas/zoom.ts` composed; it decides nothing. The
   * root, the depth and the anchor are all in the `ZoomTab` by the time this
   * runs, because what `--new-tab` MEANS is that module's (ruling
   * `01m12qxf1r` §6) and a page that spelled any of it out again would be a
   * second answer to the same question.
   *
   * Two store calls rather than a richer `TabTarget`: `openTab` is untouched
   * and stays the one spawn path, and `setNeighbourhood` lands on the tab the
   * line above has just made active. **No `armFilterEdit` beside it** — unlike
   * the node menu's **show neighbourhood**, this gesture has its own camera
   * answer waiting (the `menu-zoom` the listener raises next), and an armed
   * edit would re-frame to the whole neighbourhood on top of it.
   *
   * Depends on the store alone, so it is stable for the life of the window.
   */
  const openNeighbourhoodTab = useCallback(
    (at: ZoomTab) => {
      store.openTab({ focus: at.focus, sel: at.sel });
      store.setNeighbourhood(at.near);
    },
    [store],
  );
  /**
   * The node menu's **show neighbourhood** — anchor this tab's neighbourhood
   * on the node, at the ruled default depth (`01m12qxf1r` §5).
   *
   * The arm is the second half of the gesture, not decoration. `setNeighbourhood`
   * deliberately does not arm one of its own — the two callers want different
   * camera answers, and this is the one that wants the rail's: setting an anchor
   * is a filter gesture, so the canvas re-frames what is left of the graph
   * (`01m023hm25`), exactly as it does when a status is toggled. The menu raises
   * no camera event beside it; that would be a second answer to one gesture.
   *
   * Depends on the store alone, so it is stable for the life of the window.
   */
  const showNeighbourhood = useCallback(
    (id: string) => {
      store.setNeighbourhood({ anchor: id, hops: DEFAULT_HOPS });
      store.armFilterEdit();
    },
    [store],
  );
  /**
   * The single writer of the `layout/` document lives at the page, not in
   * the canvas: the split width is a layout key too, and a second hook
   * instance would carry its own copy of "the rest of the file" and clobber
   * the first one's keys a save at a time. The canvas gets the same object as
   * a prop, and the rail's persisted pieces (view mode, visibility
   * deviations) route through this same instance.
   */
  const prefs = useCanvasPrefs();
  /** The panel region — the element the divider drag writes width onto. */
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** The canvas region — the element whose width decides the rail's shape. */
  const regionRef = useRef<HTMLDivElement | null>(null);
  /** The terminal region — the other pane the divider drag writes width onto. */
  const terminalRef = useRef<HTMLDivElement | null>(null);
  /**
   * The terminal's "take the keyboard" handle, published by the pane itself.
   * The page holds a way to focus a terminal it otherwise knows nothing
   * about, which is all Ctrl+` needs and less than a ref to the component.
   */
  const terminalFocus = useRef<(() => void) | null>(null);

  /**
   * Status, type and text — this TAB's, because the whole filter rail is
   * per-tab (decision `01m11eymwk`). The focus root is not stored here, and
   * neither are the two visibility axes — see the `filter` memo below.
   */
  const predicates = tab.filter.predicates;
  /**
   * How many filter gestures the rail has made in this tab — the marker a
   * filter edit leaves for the camera, per 01m023hm25: a filter edit is the
   * reader's own gesture about what is visible, so the canvas frames what is
   * left of it.
   *
   * Armed at the rail's single entry because that is the only place that knows
   * a gesture happened, and consumed at the canvas because that is the only
   * place that knows what came of it. All the page can honestly report is
   * "this happened": whether the edit changed the DRAWN set is a question
   * about two drawings, and the page has neither of them.
   */
  const filterEdit = tab.filter.edits;
  /**
   * Collapse is canvas state, not tab state: it changes what the ONE canvas
   * draws and therefore where the layout puts everything, which is the shared
   * column of the ruling's table. Local, never committed, never in the URL.
   */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * What the CANVAS REGION's width says the rail should be, with hysteresis —
   * `railCollapsedNext`'s answer and nothing else. Kept as state because that
   * answer depends on where it is coming from.
   *
   * This is half of the rail's shape. The other half is `prefs.railMode`: the
   * reader can pin the strip by hand, and `railIsStrip` composes the two.
   */
  const [railAutoCollapsed, setRailAutoCollapsed] = useState(false);
  /**
   * The rail's shape: ONE value, and every consumer of it reads this one.
   *
   * The prop the rail draws from, the applied cluster's move out of the rail,
   * and the `refit` string that re-frames the camera when the region changes
   * width — all three below. That is what makes a manual pin ride exactly the
   * path the automatic collapse always did: there is no second answer for it to
   * ride instead.
   */
  const railCollapsed = railIsStrip(prefs.railMode, railAutoCollapsed);
  /**
   * Whether the terminal pane is open along the left of the canvas.
   *
   * Session storage rather than the `layout/` document its WIDTH lives in.
   * The shell is the chassis's and survives the reload the app does on every
   * repo switch, so the pane has to come back with it — a surviving shell
   * behind a pane you have to reopen by hand looks exactly like a lost one.
   * Session storage survives that navigation and dies with the app, which is
   * the right lifetime for "am I in the middle of something". Keyed by repo,
   * because surviving that navigation is exactly what would otherwise carry
   * the previous repo's answer into the next one. Committing it
   * would also make opening a terminal once a commit on the data branch.
   */
  const [terminalOpen, setTerminalOpen] = useState(() =>
    readTerminalOpen(globalThis.sessionStorage, currentRepo()),
  );
  /**
   * Whether this window follows atc — the one control that stops atc moving
   * the view. Default ON; per repo, in its own sessionStorage key OUTSIDE the
   * versioned tab store, because the toggle is about the window, not about
   * any tab, and a tab-store version bump must not eat it. Only a deliberate
   * OFF is ever persisted (see `canvas/follow.ts`), so a stale value cannot
   * make a window mysteriously start following.
   */
  const [followEnabled, setFollowEnabled] = useState(() =>
    readFollowEnabled(globalThis.sessionStorage, currentRepo()),
  );
  const setFollow = useCallback((on: boolean) => {
    setFollowEnabled(on);
    writeFollowEnabled(globalThis.sessionStorage, currentRepo(), on);
  }, []);
  /**
   * Which region has the whole workspace, if any — the split row and the
   * activity drawer's strip of it together.
   *
   * Plain workspace state, deliberately. Not `layout/`: a maximize is a way of
   * looking at one thing for the next few minutes, and one that came back on a
   * different machine tomorrow would be a workspace that opened wrong. Not
   * session storage either, which is what the terminal's OPEN state uses and
   * for a reason that does not apply here — the shell survives the reload the
   * app does on every repo switch, so a pane that came back shut would look
   * like a lost session. Nothing survives a reload behind a maximize; it is
   * pure framing, and the resting arrangement is the honest thing to come back
   * to.
   *
   * The request rather than the answer: `effectiveMaximized` below is what the
   * page actually draws, because a maximize can name a pane that has since
   * closed.
   */
  const [maximizeRequest, setMaximizeRequest] = useState<Maximized>(null);
  /** Any of the four buttons. Swaps directly when another pane holds it. */
  const toggleMaximized = useCallback(
    (pane: MaximizePane) => setMaximizeRequest((was) => toggleMaximize(was, pane)),
    [],
  );
  /** Closing a pane restores first — never into a maximize of something shut. */
  const showTerminal = useCallback((open: boolean) => {
    if (!open) setMaximizeRequest((was) => closingPane(was, 'terminal'));
    setTerminalOpen(open);
    writeTerminalOpen(globalThis.sessionStorage, currentRepo(), open);
  }, []);
  const { setActivityOpen } = prefs;
  const showActivity = useCallback(
    (open: boolean) => {
      if (!open) setMaximizeRequest((was) => closingPane(was, 'activity'));
      setActivityOpen(open);
    },
    [setActivityOpen],
  );

  const graph = snapshot ?? EMPTY_SNAPSHOT;
  const tree = useMemo(() => buildTree(graph), [graph]);
  /**
   * The graph by id, and the node the panel is showing. Both derived up here
   * rather than beside the markup, because whether the panel is OPEN is one of
   * the three facts the effective maximize is composed from, and that has to
   * be known before the hooks below run.
   */
  const byId = useMemo(() => nodesById(graph), [graph]);
  const selected: NodeSnapshot | null = selectedId ? (byId.get(selectedId) ?? null) : null;
  /**
   * The maximize actually in force. A pane that is not on screen cannot have
   * the workspace — the selected node can leave the graph under a maximized
   * panel — so the answer is derived from what is open rather than reacted to.
   */
  const maximized = effectiveMaximized(maximizeRequest, {
    terminal: terminalOpen,
    panel: selected !== null,
    activity: prefs.activityOpen,
  });
  /** Whether the canvas region has a box: it is either resting or maximized. */
  const canvasShown = maximized === null || maximized === 'canvas';

  /**
   * The types the live config hides by default — the pre-engaged toggles, and
   * the state the ordinary filter machinery starts from. Empty until the
   * daemon's hello, like every other reading of the config.
   */
  const hiddenDefaults = useMemo(() => hiddenByDefaultTypes(info?.config ?? null), [info]);
  /** Every filter off except the pre-engaged ones — what clear-all restores. */
  const resting = useMemo(() => restingFilter(hiddenDefaults), [hiddenDefaults]);

  const { visibility, setVisibility } = prefs;
  /**
   * The filter, assembled rather than stored: the focus root is `focusId` when
   * subtree mode is on, so navigating the breadcrumb while focused re-roots to
   * wherever you navigated instead of leaving a second, stale idea of "here".
   *
   * The two visibility axes are assembled from (config default, stored
   * deviation) rather than from `predicates` — whose copies of these fields
   * are dead weight here. That is what makes a config change win on every
   * canvas the owner never touched: nothing absolute is ever stored, so there
   * is nothing stale to overrule the new default.
   */
  const filter = useMemo<FilterState>(
    () => ({
      ...predicates,
      hiddenTypes: hiddenTypesFor(hiddenDefaults, visibility),
      hideArchived: hideArchivedFor(visibility),
      root: subtree ? focusId : ROOT,
    }),
    [predicates, hiddenDefaults, visibility, subtree, focusId],
  );

  /**
   * The planning facets — frontier, needs-you, blocked-by — for every node,
   * resolved against the repo's live config once per broadcast. One
   * derivation shared by the filter, the layout sizing and the cards, so the
   * three cannot come to disagree.
   */
  const facets = useMemo(() => facetsBySnapshot(graph, info?.config ?? null), [graph, info]);

  /** The filtered graph, as a graph — what the canvas draws and the rail counts. */
  const projection = useMemo(() => projectTree(tree, filter, facets), [tree, filter, facets]);

  /**
   * The dropdowns' predictive counts. Same memo cadence as the projection —
   * per broadcast or per filter edit, never per render — which is what keeps
   * the two extra scans in `facetCounts` from becoming a per-frame cost.
   */
  const counts = useMemo(() => facetCounts(tree, filter, facets), [tree, filter, facets]);

  const filterStatuses = useMemo(() => statusFacetGroups(info?.config ?? null), [info]);
  const filterTypes = useMemo(() => (info ? filterableTypes(info.config) : []), [info]);

  /**
   * The rail hands back one whole `FilterState`, which is taken apart three
   * ways. The root is turned back into "is subtree mode on" — where you are is
   * already `focusId`'s job — and that answer is now a navigation, because the
   * mode lives in the URL. The two visibility axes are turned back into
   * deviations from the config's defaults and persisted — the one part of the
   * rail that survives a reload. The rest is workspace state, gone on reload.
   */
  const applyFilter = useCallback(
    (next: FilterState) => {
      // Dismissing the focus chip is the only way the rail reaches this leg:
      // it asks for the whole graph back, keeping the focus and the selection
      // exactly where they are. Only move when the answer actually changed,
      // so an unrelated filter edit does not push a history entry.
      const wants = next.root !== ROOT;
      if (wants !== subtree) {
        go(focusId, selectedId, wants ? 'subtree' : null);
      } else {
        // Every other leg the rail can reach is a filter EDIT — a status or
        // type toggle, needs-me, frontier, hide-archived, a revealed type, a
        // dismissed chip, clear-all, a keystroke in the search box — and a
        // filter edit re-frames the canvas (01m023hm25). Arming is all that
        // happens here; the canvas raises the intent, and only if the drawn
        // set actually came out different.
        //
        // The focus leg is deliberately not armed: it moves the tab, and a
        // move is a camera move on its own account. Arming it too would be two
        // answers to one gesture, and the second would land last.
        store.armFilterEdit();
      }
      store.setFilter({
        statuses: next.statuses,
        types: next.types,
        // Dead fields here — the live values are assembled from config and
        // deviations in the `filter` memo — kept empty so `predicates` never
        // grows a second copy of an axis that could drift.
        hiddenTypes: new Set<string>(),
        needsMe: next.needsMe,
        frontier: next.frontier,
        touchedWithin: next.touchedWithin,
        hideArchived: false,
        text: next.text,
        // Carried through, unlike the two dead axes above: `predicates` is the
        // neighbourhood's only home — nothing assembles it from config, and
        // nothing else can supply it — so a rail edit that dropped it here
        // would clear an anchor the reader set from the node menu every time
        // they touched a status.
        neighbourhood: next.neighbourhood,
        root: ROOT,
      });
      setVisibility(deviationsFrom(hiddenDefaults, next.hiddenTypes, next.hideArchived));
    },
    [hiddenDefaults, setVisibility, store, go, focusId, selectedId, subtree],
  );

  /**
   * Focusing something inside a collapsed group opens the way to it. Moved up
   * from the canvas with the collapse set; the old `visible.has(focusId)`
   * short-circuit is gone because it was only ever an early exit — a visible
   * node has no collapsed ancestor, so `shut` comes back empty and this
   * no-ops the same way.
   */
  useEffect(() => {
    if (focusId === ROOT || !tree.byId.has(focusId)) return;
    const shut = ancestorsOf(tree, focusId).filter((id) => collapsed.has(id));
    if (shut.length === 0) return;
    setCollapsed((previous) => {
      const next = new Set(previous);
      for (const id of shut) next.delete(id);
      return next;
    });
  }, [focusId, tree, collapsed]);

  /**
   * The rail's shape follows the CANVAS REGION's width — the split pane
   * narrows that region when the panel opens, and that squeeze is exactly
   * when the rail should get out of the way. Observed off the region element,
   * never `window.innerWidth`. Layout effect so the first paint of a narrow
   * window is already the strip.
   *
   * The transition is fed `railCollapsed` — the shape ACTUALLY ON SCREEN,
   * pin included — rather than its own last answer, because that is what the
   * measurement is of: `railCollapsedNext`'s second argument means "the rail
   * this width was measured beside". Feeding it the pin's shape is what makes
   * unpinning land on an answer that is already legal for the width in front of
   * the reader, instead of expanding for one frame and collapsing again.
   *
   * While another pane is maximized this region has no box at all, and a
   * measurement of zero would collapse the rail to its strip and expand it
   * again on restore — a maximize of the terminal reshaping a rail that never
   * moved. So the observer is only attached while the canvas is on screen, and
   * the rail keeps the shape it had until the region comes back.
   */
  const ready = snapshot !== null;
  useLayoutEffect(() => {
    if (!ready || !canvasShown) return;
    const region = regionRef.current;
    if (!region) return;
    const measure = () =>
      setRailAutoCollapsed(railCollapsedNext(region.clientWidth, railCollapsed));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    return () => observer.disconnect();
  }, [ready, railCollapsed, canvasShown]);

  /**
   * Ctrl+` — the terminal's key, and the one shortcut in this app that has to
   * work while something else has the keyboard.
   *
   * Capture phase on the window, which is the earliest any handler runs. xterm
   * listens on a hidden TEXTAREA, so a listener that waited for the bubble
   * would never see the keystroke that means "give the canvas its keyboard
   * back" — and the rail's own `/` and Cmd-F handler correctly skips textareas
   * for exactly that reason, which is what makes typing `/` in a shell type a
   * slash. This one must NOT skip them, so it goes in front instead.
   *
   * Stopping propagation is part of the contract: the keystroke is ours, and
   * neither xterm nor xyflow should also see it.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const intent = terminalShortcut(event, {
        open: terminalOpen,
        focused: terminalRef.current?.contains(document.activeElement) === true,
      });
      if (intent === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (intent === 'release') {
        // The pane stays open. Only the keyboard moves — closing the terminal
        // to get back to the canvas would mean choosing between them, and the
        // reason to have a shell beside a graph is to have both.
        //
        // Unless the terminal is MAXIMIZED, where there is no canvas on screen
        // to put the keyboard into: an element with no box cannot take focus,
        // and this key would quietly do nothing. Asking for the canvas back is
        // asking to see it, so the layout restores — the pane still does not
        // close — and the focus goes in on the next frame, once the region has
        // a box to receive it.
        if (maximized === 'terminal') {
          setMaximizeRequest(null);
          requestAnimationFrame(() => regionRef.current?.focus());
        } else {
          regionRef.current?.focus();
        }
      } else if (intent === 'focus') {
        terminalFocus.current?.();
      } else {
        // Opening focuses too, but not from here: the pane is not mounted yet
        // this tick, and it takes the keyboard itself once it is.
        showTerminal(true);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [terminalOpen, showTerminal, maximized]);

  /**
   * Escape restores the arrangement — the mirror image of the shortcut above,
   * and placed exactly opposite it.
   *
   * On the window in the BUBBLE phase, which is the LAST thing any keydown
   * reaches: every menu and prompt in this app closes on Escape from a
   * document listener, and each of them now calls `preventDefault` when it
   * does. So a keystroke that has already been answered arrives here marked,
   * and one Escape can never both close a popover and dismantle the layout
   * behind it. `restoresOnEscape` is the whole of the rule — including the two
   * exclusions that matter: a maximized TERMINAL is never restored this way
   * (xterm listens on a textarea, and Escape in a shell is the shell's), and
   * neither is an Escape typed into any other field.
   */
  useEffect(() => {
    if (maximized === null) return;
    const onKey = (event: KeyboardEvent) => {
      const chord = {
        key: event.key,
        defaultPrevented: event.defaultPrevented,
        typing: takesTyping(event.target as HTMLElement | null),
      };
      if (!restoresOnEscape(chord, maximized)) return;
      event.preventDefault();
      setMaximizeRequest(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [maximized]);

  /**
   * THE node menu, assembled once and handed to both of its mounts — the
   * canvas's right-click popover and the panel's kebab. It is here because
   * this is the only place that holds all four things its actions need: the
   * collapse set, the camera channel, the navigation, and the rpc. Neither
   * mount could build it, which is exactly why neither mount is allowed to.
   *
   * The full `tree`, not `projection.tree`: the panel's node can be filtered
   * off the canvas and still have a menu, and every question the builder asks
   * is about the graph rather than about what happens to be drawn.
   */
  const menu = useNodeMenu({
    tree,
    collapsed,
    setCollapsed,
    config: info?.config ?? null,
    camera,
    onFocus: focusSubtree,
    onOpenInNewTab: openInNewTab,
    onShowNeighbourhood: showNeighbourhood,
    onCreated: selectNode,
    rpc,
  });

  /**
   * `ork zoom <ref>`, arriving over the same socket every broadcast does.
   *
   * Wired here rather than in the canvas because it needs both halves of what
   * this page owns: the camera channel and the move. It raises the node menu's
   * `menu-zoom` and selects — one framing path in the app, and the camera lock
   * suppresses an agent's zoom exactly as it suppresses a reader's. See
   * `canvas/zoom.ts` for the whole of the reasoning.
   *
   * **A plain zoom lands on the ACTIVE TAB, and only there** — decision
   * `01m11eymwk`, and by construction rather than by a lookup. `camera.raise`
   * is the active tab's channel and `go` writes the active tab, so that arm
   * has no way to name an inactive one. `focusId` is that tab's own focus,
   * which is what keeps a zoom from re-rooting somebody's canvas from the
   * command line.
   *
   * **`--new-tab` is the one exception the ruling grants** (`01m12qxf1r` §6):
   * it opens a tab of its own so a node the reader's filter hides still gets
   * framed somewhere. It arrives as `openTab` and nowhere else — the plain arm
   * has no route to a spawn, which is what keeps the default polite by
   * construction rather than by remembering to.
   */
  useZoomEvents({
    subscribe,
    knows: (id) => byId.has(id),
    raise: camera.raise,
    select: (id) => go(focusId, id),
    openTab: openNeighbourhoodTab,
  });

  /**
   * atc follow, on the same channel — the user attached to a tethered session
   * and this window should show that node's tab.
   *
   * The event reaches exactly one transition: `followStep` over the live tab
   * state decides raise-or-spawn (`tabs.ts`), `setActive` performs a raise —
   * no camera event anywhere on that arm, so an existing tab's view is never
   * touched — and a miss spawns through `openNeighbourhoodTab`, the SAME
   * handler `--new-tab` uses, with the anchor frame raised after it by the
   * listener (`canvas/follow.ts`, where the ordering is argued). The toggle
   * is read at delivery, so flipping it needs no resubscription; the camera
   * lock is deliberately absent here — follow never consults it.
   */
  useFollowEvents({
    subscribe,
    enabled: () => followEnabled,
    knows: (id) => byId.has(id),
    step: (anchor) => followStep(store.getState(), anchor),
    activate: store.setActive,
    openTab: openNeighbourhoodTab,
    raise: camera.raise,
  });

  /**
   * Presence, on the same channel — the fleet's live picture, held OUTSIDE
   * React state on purpose: it can tick every quarter second while workers
   * chatter, and routing it through page state would re-render everything
   * below on each tick. The store fans out through `PresenceContext` and
   * `useSyncExternalStore` instead, so a lastMsg change re-renders exactly
   * the cards it touches; the one page-level read is the atc health the
   * follow control doubles as the indicator for.
   */
  const [presence] = useState(() => new PresenceStore());
  usePresenceEvents({ subscribe, store: presence });
  const atcHealth = usePresenceHealth(presence);

  /** What is on screen, not what exists: the buttons sit beside the filter. */
  const collapseAll = useCallback(() => {
    const t = projection.tree;
    setCollapsed(new Set(t.ordered.map((n) => n.fm.id).filter((id) => isContainer(t, id))));
  }, [projection]);
  const expandAll = useCallback(() => setCollapsed(new Set()), []);

  if (!snapshot) {
    return (
      <div className="flex h-full items-center justify-center text-ink-400">
        {status === 'offline' ? `daemon offline${error ? ` — ${error}` : ''}` : 'connecting…'}
      </div>
    );
  }

  const focus = focusId === ROOT ? null : byId.get(focusId);
  const crumbs = lineage(snapshot, focusId);

  /**
   * What each of the four regions is doing in this arrangement — one call per
   * region, all four from the same rule, and none of them a mount decision.
   * `resting` is every region's own width and height, untouched: maximizing
   * writes no geometry anywhere, which is the whole of why restoring puts back
   * the exact arrangement the reader had.
   */
  const terminalLayout = paneLayout('terminal', maximized);
  const canvasLayout = paneLayout('canvas', maximized);
  const panelLayout = paneLayout('panel', maximized);
  const activityLayout = paneLayout('activity', maximized);

  /** Crumb links: the mode and the selection both survive the climb. */
  const crumbSearch = canvasSearch(selectedId, subtree ? 'subtree' : null);

  const focusTitle =
    projection.root === ROOT
      ? null
      : (tree.byId.get(projection.root)?.fm.title ?? projection.root);
  /**
   * The anchor's title for the rail's chip, looked up the way the focus's is
   * and for the same reason: the filter state holds an id and only this page
   * has the graph to name it in.
   *
   * `null` when the graph does not hold the node — deleted, or pulled out from
   * under the tab by a sync. The chip shows the short id then rather than
   * hiding: the axis is still filtering, and N1's walk keeps nothing, so the
   * canvas is empty and the chip is the only way back. The WHOLE tree, not the
   * projection: an anchor filtered off its own canvas (archived, with hide
   * archived engaged) is still a node with a name.
   */
  const anchorTitle = filter.neighbourhood
    ? (tree.byId.get(filter.neighbourhood.anchor)?.fm.title ?? null)
    : null;
  const showing = { shown: projection.tree.ordered.length, total: tree.ordered.length };

  return (
    /* Presence reaches the canvas's cards and the node menu's chip through
       context rather than through xyflow node data — see the store above. */
    <PresenceContext.Provider value={presence}>
    <div className="flex h-full">
      {/* The rail replaces the old filter bar and view bar both: count anchor,
          search, view group, filters group, applied cluster. Left of the
          breadcrumb, full height, per the design of record. */}
      <FilterRail
        collapsed={railCollapsed}
        railMode={prefs.railMode}
        onToggleRailMode={() => prefs.setRailMode(toggleRailMode(prefs.railMode))}
        state={filter}
        onChange={applyFilter}
        types={filterTypes}
        statuses={filterStatuses}
        hiddenDefaults={hiddenDefaults}
        resting={resting}
        focusTitle={focusTitle}
        anchorTitle={anchorTitle}
        showing={showing}
        counts={counts}
        view={prefs.view}
        onViewChange={prefs.setView}
        onCollapseAll={collapseAll}
        onExpandAll={expandAll}
        activityOpen={prefs.activityOpen}
        onToggleActivity={() => showActivity(!prefs.activityOpen)}
        terminalOpen={terminalOpen}
        onToggleTerminal={() => showTerminal(!terminalOpen)}
        cameraLocked={camera.locked}
        onToggleCameraLock={() => camera.setLocked(!camera.locked)}
        followEnabled={followEnabled}
        onToggleFollow={() => setFollow(!followEnabled)}
        atcHealth={atcHealth}
        // The canvas's maximize, in the view group: it is the one of the four
        // regions with no header of its own to carry it, and the rail is the
        // one surface that stays put while anything is maximized.
        canvasMaximized={maximized === 'canvas'}
        onToggleCanvasMaximize={() => toggleMaximized('canvas')}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-1 border-b border-ink-800 bg-ink-900 px-3 py-1.5 text-xs">
          {/* Home carries no mode: going to the root is leaving the subtree,
              and dropping the mode here is what makes "no subtree mode at the
              root" structural instead of an effect that has to notice. The
              selection still rides — the pane is not part of where you are. */}
          <Link to="/n/$nodeId" params={{ nodeId: ROOT }} search={canvasSearch(selectedId, null)} className="text-ink-400 hover:text-ink-50">
            ⌂
          </Link>
          {crumbs.map((node) => (
            <span key={node.fm.id} className="flex items-center gap-1">
              <span className="text-ink-700">/</span>
              {/* A crumb keeps the mode: climbing to an ancestor while focused
                  re-roots the subtree there, which is what the filter memo has
                  always done with `focusId`. */}
              <Link
                to="/n/$nodeId"
                params={{ nodeId: node.fm.id }}
                search={crumbSearch}
                className={
                  node.fm.id === focusId ? 'text-ink-50' : 'text-ink-400 hover:text-ink-50'
                }
              >
                {node.fm.title}
              </Link>
            </span>
          ))}
          {focusId !== ROOT && !focus && <span className="text-danger">unknown node {focusId}</span>}
          {/* The node count moved into the rail's anchor; the parse problems
              have nowhere else to be seen, so they stay. */}
          {snapshot.problems.length > 0 && (
            <span className="ml-auto text-danger">{snapshot.problems.length} parse problems</span>
          )}
        </div>
        {/* While the rail is a strip, the applied cluster moves out of it into
            this row — active filters must never be hidden behind a popover. */}
        {railCollapsed && (
          <AppliedStrip
            state={filter}
            onChange={applyFilter}
            resting={resting}
            focusTitle={focusTitle}
            anchorTitle={anchorTitle}
          />
        )}
        {/* The maximize area: the split row and the activity drawer together.
            This is what a maximized pane swallows, and the whole of it — the
            rail and the breadcrumb above are outside, and stay. */}
        <div className="flex min-h-0 flex-1 flex-col">
          {/* A split, not an overlay: the canvas owns the left region entirely and
              the focused node the right, with a draggable divider between them.
              Nothing sits on top of the canvas, and nothing animates — the panel
              appears at its remembered width, statically.

              The row steps aside whole when the activity feed is maximized: its
              three regions are already boxless by then, but a `flex-1` row with
              nothing in it would still hold the height the drawer is asking for. */}
          <div
            className="flex min-h-0 flex-1"
            style={activityLayout === 'fills' ? HIDDEN_PANE : undefined}
          >
            {/* The terminal takes the left of the canvas the way the node panel
                takes the right: a region of a divided window, not an overlay,
                with a draggable divider and a remembered width. The row reads
                rail | terminal | canvas | panel, and nothing in it animates. */}
            {terminalOpen && (
              <>
                {/* The CSS bounds mirror `clampTerminalWidth` for the sizes no
                    drag chooses, and they subtract the panel as the drag does:
                    a stored width from a wider window still leaves the canvas
                    its minimum beside an open panel. On a window too small for
                    every minimum both panes keep their floors — min-width wins
                    over max-width — and the canvas is the one that is squeezed.

                    Maximized, those bounds lift and the region takes the row;
                    hidden, it has no box at all. Both are styles on the SAME
                    element in the SAME place in the tree — the shell, its socket
                    and xterm's scrollback all live in a subtree that is never
                    unmounted, and xterm follows the new box through the
                    ResizeObserver its fit already hangs on. */}
                <div
                  ref={terminalRef}
                  className="flex shrink-0"
                  style={
                    terminalLayout === 'resting'
                      ? {
                          width: prefs.terminalWidth,
                          minWidth: MIN_TERMINAL_WIDTH,
                          maxWidth: `calc(100% - ${MIN_CANVAS_WIDTH + (selected ? prefs.panelWidth : 0)}px)`,
                        }
                      : PANE_STYLE[terminalLayout]
                  }
                >
                  <TerminalPane
                    onClose={() => showTerminal(false)}
                    maximized={maximized}
                    onToggleMaximize={() => toggleMaximized('terminal')}
                    focusRef={terminalFocus}
                  />
                </div>
                {/* No divider while anything is maximized: there is no split for
                    it to move, and a drag would write a width into a pane the
                    reader cannot see. */}
                <SplitDivider
                  pane={terminalRef}
                  other={panelRef}
                  side="left"
                  hidden={maximized !== null}
                  fallback={prefs.terminalWidth}
                  clamp={clampTerminalWidth}
                  onCommit={prefs.setTerminalWidth}
                  onReset={() => prefs.setTerminalWidth(DEFAULT_TERMINAL_WIDTH)}
                />
              </>
            )}
            {/* Focusable so Ctrl+` has somewhere to put the keyboard back:
                `tabIndex={-1}` is programmatic focus only, so nothing about the
                tab order changes and the focus ring never appears.

                Maximized it needs no style of its own — `flex-1` already takes
                whatever the other regions have vacated. Hidden, it keeps the
                provider, the camera's latch and everything xyflow has measured:
                the canvas is never unmounted, only boxless. */}
            <div
              ref={regionRef}
              tabIndex={-1}
              className="min-w-0 flex-1 outline-none"
              style={canvasLayout === 'hidden' ? HIDDEN_PANE : undefined}
            >
              <Canvas
                focusId={focusId}
                selectedId={selectedId}
                onSelect={(id) => go(focusId, id)}
                onDrillIn={(id) => go(id)}
                tree={tree}
                facets={facets}
                projection={projection}
                // The rail's gesture, as a serial the canvas can tell apart from
                // the reflow a broadcast causes: one re-frames, the other is
                // ambient and moves nothing.
                filterEdit={filterEdit}
                camera={camera}
                menu={menu}
                collapsed={collapsed}
                setCollapsed={setCollapsed}
                prefs={prefs}
                // The canvas's region changes shape exactly when either pane
                // opens or closes, either committed split moves, the rail
                // collapses to its strip — by width or by the reader's own hand,
                // it is one value either way — or the activity drawer opens along
                // the bottom. Selecting a *different* node changes none of those,
                // and the camera stays put. Both panes contribute their WIDTH
                // rather than a flag, so a divider drag re-frames the canvas at
                // the one moment it changes size: the release.
                //
                // The maximize token is the fifth part, and it changes on every
                // transition — into a maximize, out of one, and between two — so
                // the canvas re-frames what it was showing in the region that
                // exists now. Restoring is therefore a re-frame like any other,
                // rather than a special case somebody has to remember.
                refit={`${selected ? prefs.panelWidth : 0}|${railCollapsed ? 'strip' : 'rail'}|${prefs.activityOpen ? 'feed' : 'nofeed'}|${terminalOpen ? prefs.terminalWidth : 0}|${maximizeToken(maximized)}`}
                // Which tab this canvas is drawing, so it can tell a switch
                // from a gesture, plus the one piece of a tab that lives inside
                // xyflow rather than in the store — see the canvas's own note.
                // `store.stashViewport` is stable for the life of the window
                // like every other store method, so it is passed straight
                // through rather than wrapped.
                tabId={tab.id}
                tabViewport={tab.viewport}
                stashViewport={store.stashViewport}
              />
            </div>
            {selected && (
              <>
                <SplitDivider
                  pane={panelRef}
                  other={terminalRef}
                  side="right"
                  hidden={maximized !== null}
                  fallback={prefs.panelWidth}
                  clamp={clampPanelWidth}
                  onCommit={prefs.setPanelWidth}
                  onReset={() => prefs.setPanelWidth(DEFAULT_PANEL_WIDTH)}
                />
                {/* The CSS bounds mirror `clampPanelWidth`, for the sizes no drag
                    chooses: a stored width wider than this window still leaves the
                    canvas its minimum, and on a window too small for both minimums
                    the panel keeps its floor (min-width wins over max-width). The
                    terminal is subtracted for the same reason the drag subtracts
                    it — three regions, and each divider only bargains with the
                    canvas over what the other pane has left.

                    Maximized they lift and the panel takes the row; hidden it
                    has no box. Never unmounted, either way: leaving edit mode
                    flushes the draft, and an unmount is one of the ways out of
                    it — so a maximize that tore this pane down would turn a
                    change of framing into a save. */}
                <div
                  ref={panelRef}
                  className="flex shrink-0"
                  style={
                    panelLayout === 'resting'
                      ? {
                          width: prefs.panelWidth,
                          minWidth: MIN_PANEL_WIDTH,
                          maxWidth: `calc(100% - ${MIN_CANVAS_WIDTH + (terminalOpen ? prefs.terminalWidth : 0)}px)`,
                        }
                      : PANE_STYLE[panelLayout]
                  }
                >
                  {/* A relation link selects its target AND frames it: following
                      a relation is a request to go and look at the other end,
                      and a selection the reader cannot see is no answer. The
                      focus does not move — the canvas is still where it was, the
                      camera has gone to the far end of the edge. Ids the graph
                      does not know (a stale ULID quoted in a body) are inert
                      rather than a route to an empty page; a target that is on
                      the graph but not on this canvas selects without a move,
                      which the camera works out for itself. */}
                  <NodePanel
                    node={selected}
                    // Mount two of the node menu. The same object the canvas
                    // has, so the kebab cannot come to offer a different list.
                    menu={menu}
                    // The one navigation that clears the selection. Everything
                    // else carries it: the panel closes here and nowhere else —
                    // and closing restores first, so the row is never given to a
                    // panel that has just gone.
                    onClose={() => {
                      setMaximizeRequest((was) => closingPane(was, 'panel'));
                      go(focusId, null);
                    }}
                    maximized={maximized}
                    onToggleMaximize={() => toggleMaximized('panel')}
                    onOpen={(id) => {
                      if (!byId.has(id)) return;
                      camera.raise({ kind: 'link-click', id });
                      go(focusId, id);
                    }}
                  />
                </div>
              </>
            )}
          </div>
          {/* The activity drawer: up from the bottom edge of this region — under
              the canvas+panel split, right of the filter rail. No slide, no
              fade: WKWebView, so it appears at its full height instantly and
              the refit string above re-frames the shrunken canvas.

              Its own maximize takes the split row's height as well as its own;
              another pane's leaves it boxless but mounted, log and subscription
              intact. */}
          {prefs.activityOpen && (
            <ActivityDrawer
              snapshot={snapshot}
              config={info?.config ?? null}
              selectedId={selectedId}
              layout={activityLayout}
              maximized={maximized}
              onToggleMaximize={() => toggleMaximized('activity')}
              // A person picking an entry is a person picking a node, so the
              // camera brings it into view: the smallest pan that shows it, no
              // zoom change, and nothing at all when it is already on screen.
              // The focus does not move — the drawer selects, it does not
              // navigate. Ids the graph does not know are inert.
              onSelect={(id) => {
                if (!byId.has(id)) return;
                camera.raise({ kind: 'user-select', id });
                go(focusId, id);
              }}
              onClose={() => showActivity(false)}
            />
          )}
        </div>
      </div>
    </div>
    </PresenceContext.Provider>
  );
}

/**
 * The draggable boundary between a pane and the canvas.
 *
 * One component for both dividers, because the arithmetic is the same one
 * subtraction and one sign apart, and two copies of it would be two places to
 * get the three-region case wrong.
 *
 * The drag never goes through React: pointer capture on this element, a native
 * `pointermove` listener for the duration, and the clamped width written
 * straight onto the pane element's style — the canvas region is `flex-1`, so
 * both sides resize live at zero re-renders per pixel. React hears about it
 * exactly once, at release, when the width is committed to the prefs (which
 * persist it) and the canvas re-frames its region. Nothing here animates:
 * WKWebView, and the drag *is* the motion.
 */
function SplitDivider({
  pane,
  other,
  side,
  hidden,
  fallback,
  clamp,
  onCommit,
  onReset,
}: {
  /** The region this divider resizes. */
  pane: RefObject<HTMLDivElement | null>;
  /**
   * The pane on the far side of the canvas, when one is open — its width is
   * not ours to spend. Null while it is closed, which React guarantees by
   * clearing the ref when that element unmounts.
   */
  other: RefObject<HTMLDivElement | null>;
  /** Which side of the divider the pane sits on, and so which way it grows. */
  side: 'left' | 'right';
  /**
   * Whether something is maximized. There is no split to move then, and a
   * drag would write a width onto a pane nobody can see — so the divider takes
   * no box, exactly like the regions it is between.
   */
  hidden: boolean;
  fallback: number;
  clamp: (desired: number, total: number) => number;
  onCommit: (width: number) => void;
  onReset: () => void;
}) {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Cancelling the pointer gesture is what keeps the drag from also
    // selecting every piece of text it sweeps across.
    event.preventDefault();
    const divider = event.currentTarget;
    const startX = event.clientX;
    const startWidth = pane.current?.offsetWidth ?? fallback;
    // What this pane and the canvas have to share: the whole row less the
    // other pane. Measured at the grab — neither the other pane nor the cards
    // under the drag move, so this stays true for as long as the drag lasts.
    const total =
      (divider.parentElement?.clientWidth ?? window.innerWidth) -
      (other.current?.offsetWidth ?? 0);
    let width = startWidth;
    divider.setPointerCapture(event.pointerId);
    const move = (ev: PointerEvent) => {
      // A pane right of its divider grows as the pointer goes left, and a
      // pane left of it grows as the pointer goes right.
      const travelled = side === 'right' ? startX - ev.clientX : ev.clientX - startX;
      width = clamp(startWidth + travelled, total);
      if (pane.current) pane.current.style.width = `${width}px`;
    };
    const done = () => {
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', done);
      divider.removeEventListener('pointercancel', done);
      onCommit(width);
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', done);
    divider.addEventListener('pointercancel', done);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title="drag to resize · double-click to reset"
      style={hidden ? HIDDEN_PANE : undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className="w-1.5 shrink-0 cursor-col-resize touch-none bg-ink-800 hover:bg-ink-600 active:bg-ink-600"
    />
  );
}
