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
import { Link, useNavigate } from '@tanstack/react-router';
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
import { AppliedStrip, FilterRail } from '../canvas/FilterRail.js';
import { NO_FILTER, projectTree, type FilterState } from '../canvas/filter.js';
import { facetCounts, railCollapsedNext } from '../canvas/rail.js';
import { useCameraChannel } from '../canvas/useCamera.js';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
} from '../canvas/splitPane.js';
import { ancestorsOf, buildTree, isContainer } from '../canvas/tree.js';
import { useCanvasPrefs } from '../canvas/useCanvasView.js';
import { useNodeMenu } from '../canvas/useNodeMenu.js';
import {
  deviationsFrom,
  hiddenTypesFor,
  hideArchivedFor,
  restingFilter,
} from '../canvas/visibility.js';
import { facetsBySnapshot } from '../canvas/wayfinder.js';
import { filterableTypes } from '../canvas/writer.js';
import { canvasNavigation, canvasSearch, type CanvasNavigation } from './canvasSearch.js';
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
  focusId,
  selectedId,
  subtree,
}: {
  focusId: string;
  selectedId: string | null;
  /**
   * Whether the focused node is the whole canvas or just where the camera is
   * pointed — `?mode=subtree`, off the route rather than state here. This is
   * the entire difference between drill-in and focus: `focusId` says where you
   * are, and this says whether anything outside it exists.
   *
   * It is in the URL because it used to be state beside a `focusId` that was
   * not, and focusing from the root set the state and then navigated. For the
   * commits in between, subtree mode was on at the root — which is the one
   * combination that cannot be — and the effect that guarded the invariant
   * dutifully turned the mode back off mid-transition. The node got framed and
   * never rooted. One navigation carries both now, so the gap does not exist,
   * and the invariant holds structurally: the links that go home carry no mode.
   */
  subtree: boolean;
}) {
  const { snapshot, status, error, info, rpc } = useOrk();
  const navigate = useNavigate();
  /**
   * The camera — created here so the rail's lock and the surfaces that raise
   * intents (the panel's relation links, the activity drawer) can reach the
   * same channel the canvas applies from.
   */
  const camera = useCameraChannel();
  /**
   * Every canvas navigation, through one call. `canvasNavigation` builds the
   * whole descriptor — node, selection and mode together — which is what makes
   * "focus and mode change in one navigation" a property of the type rather
   * than a rule to remember.
   */
  const goTo = useCallback(
    (nav: CanvasNavigation) => void navigate({ to: nav.to, params: nav.params, search: nav.search }),
    [navigate],
  );
  /**
   * Move within the canvas, carrying the mode AND the selection. The mode
   * rides along so everything inside the subtree stays inside it; the
   * selection rides along because the panel closes only from its own close
   * button — a drill-in, a crumb, a focus, a menu action must never take it.
   * The places that mean to change either say so: `focusSubtree` turns the
   * mode on, the home link (which carries no mode) turns it off, and the
   * panel's close is the one navigation that passes `sel: null`.
   */
  const go = useCallback(
    (
      id: string,
      sel: string | null = selectedId,
      mode: 'subtree' | null = subtree ? 'subtree' : null,
    ) => goTo(canvasNavigation(id, { sel, mode })),
    [goTo, selectedId, subtree],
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

  /** Status, type and text. The focus root is not stored here — see below. */
  const [predicates, setPredicates] = useState<FilterState>(NO_FILTER);
  /** Collapse is workspace state: local, never committed, never in the URL. */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * Whether the rail is its 52px strip — derived from the canvas region's
   * width, never a user toggle. Kept as state because the honest answer has
   * hysteresis: see `railCollapsedNext`.
   */
  const [railCollapsed, setRailCollapsed] = useState(false);

  const graph = snapshot ?? EMPTY_SNAPSHOT;
  const tree = useMemo(() => buildTree(graph), [graph]);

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
      // exactly where they are. Only navigate when the answer actually
      // changed, so an unrelated filter edit does not push a history entry.
      const wants = next.root !== ROOT;
      if (wants !== subtree) {
        goTo(canvasNavigation(focusId, { sel: selectedId, mode: wants ? 'subtree' : null }));
      }
      setPredicates({
        statuses: next.statuses,
        types: next.types,
        // Dead fields here — the live values are assembled from config and
        // deviations in the `filter` memo — kept empty so `predicates` never
        // grows a second copy of an axis that could drift.
        hiddenTypes: new Set<string>(),
        needsMe: next.needsMe,
        frontier: next.frontier,
        hideArchived: false,
        text: next.text,
        root: ROOT,
      });
      setVisibility(deviationsFrom(hiddenDefaults, next.hiddenTypes, next.hideArchived));
    },
    [hiddenDefaults, setVisibility, goTo, focusId, selectedId, subtree],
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
   */
  const ready = snapshot !== null;
  useLayoutEffect(() => {
    if (!ready) return;
    const region = regionRef.current;
    if (!region) return;
    const measure = () =>
      setRailCollapsed((previous) => railCollapsedNext(region.clientWidth, previous));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    return () => observer.disconnect();
  }, [ready]);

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
    onCreated: selectNode,
    rpc,
  });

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

  const byId = nodesById(snapshot);
  const focus = focusId === ROOT ? null : byId.get(focusId);
  const crumbs = lineage(snapshot, focusId);
  const selected: NodeSnapshot | null = selectedId ? (byId.get(selectedId) ?? null) : null;

  /** Crumb links: the mode and the selection both survive the climb. */
  const crumbSearch = canvasSearch(selectedId, subtree ? 'subtree' : null);

  const focusTitle =
    projection.root === ROOT
      ? null
      : (tree.byId.get(projection.root)?.fm.title ?? projection.root);
  const showing = { shown: projection.tree.ordered.length, total: tree.ordered.length };

  return (
    <div className="flex h-full">
      {/* The rail replaces the old filter bar and view bar both: count anchor,
          search, view group, filters group, applied cluster. Left of the
          breadcrumb, full height, per the design of record. */}
      <FilterRail
        collapsed={railCollapsed}
        state={filter}
        onChange={applyFilter}
        types={filterTypes}
        statuses={filterStatuses}
        hiddenDefaults={hiddenDefaults}
        resting={resting}
        focusTitle={focusTitle}
        showing={showing}
        counts={counts}
        view={prefs.view}
        onViewChange={prefs.setView}
        onCollapseAll={collapseAll}
        onExpandAll={expandAll}
        activityOpen={prefs.activityOpen}
        onToggleActivity={() => prefs.setActivityOpen(!prefs.activityOpen)}
        cameraLocked={camera.locked}
        onToggleCameraLock={() => camera.setLocked(!camera.locked)}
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
          />
        )}
        {/* A split, not an overlay: the canvas owns the left region entirely and
            the focused node the right, with a draggable divider between them.
            Nothing sits on top of the canvas, and nothing animates — the panel
            appears at its remembered width, statically. */}
        <div className="flex min-h-0 flex-1">
          <div ref={regionRef} className="min-w-0 flex-1">
            <Canvas
              focusId={focusId}
              selectedId={selectedId}
              onSelect={(id) => go(focusId, id)}
              onDrillIn={(id) => go(id)}
              tree={tree}
              facets={facets}
              projection={projection}
              camera={camera}
              menu={menu}
              collapsed={collapsed}
              setCollapsed={setCollapsed}
              prefs={prefs}
              // The canvas's region changes shape exactly when the panel opens
              // or closes, the committed split moves, the rail collapses to
              // its strip, or the activity drawer opens along the bottom —
              // selecting a *different* node changes none of those, and the
              // camera stays put.
              refit={`${selected ? prefs.panelWidth : 0}|${railCollapsed ? 'strip' : 'rail'}|${prefs.activityOpen ? 'feed' : 'nofeed'}`}
            />
          </div>
          {selected && (
            <>
              <SplitDivider
                panel={panelRef}
                fallback={prefs.panelWidth}
                onCommit={prefs.setPanelWidth}
                onReset={() => prefs.setPanelWidth(DEFAULT_PANEL_WIDTH)}
              />
              {/* The CSS bounds mirror `clampPanelWidth`, for the sizes no drag
                  chooses: a stored width wider than this window still leaves the
                  canvas its minimum, and on a window too small for both minimums
                  the panel keeps its floor (min-width wins over max-width). */}
              <div
                ref={panelRef}
                className="flex shrink-0"
                style={{
                  width: prefs.panelWidth,
                  minWidth: MIN_PANEL_WIDTH,
                  maxWidth: `calc(100% - ${MIN_CANVAS_WIDTH}px)`,
                }}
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
                  // else carries it: the panel closes here and nowhere else.
                  onClose={() => go(focusId, null)}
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
            the refit string above re-frames the shrunken canvas. */}
        {prefs.activityOpen && (
          <ActivityDrawer
            snapshot={snapshot}
            config={info?.config ?? null}
            selectedId={selectedId}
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
            onClose={() => prefs.setActivityOpen(false)}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The draggable boundary between the two regions.
 *
 * The drag never goes through React: pointer capture on this element, a native
 * `pointermove` listener for the duration, and the clamped width written
 * straight onto the panel element's style — the canvas region is `flex-1`, so
 * both sides resize live at zero re-renders per pixel. React hears about it
 * exactly once, at release, when the width is committed to the prefs (which
 * persist it) and the canvas re-frames its region. Nothing here animates:
 * WKWebView, and the drag *is* the motion.
 */
function SplitDivider({
  panel,
  fallback,
  onCommit,
  onReset,
}: {
  panel: RefObject<HTMLDivElement | null>;
  fallback: number;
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
    const startWidth = panel.current?.offsetWidth ?? fallback;
    // The whole row, measured at the grab. The cards under the drag do not
    // move, so this stays true for as long as the drag lasts.
    const total = divider.parentElement?.clientWidth ?? window.innerWidth;
    let width = startWidth;
    divider.setPointerCapture(event.pointerId);
    const move = (ev: PointerEvent) => {
      // The divider sits left of the panel: dragging left grows the panel.
      width = clampPanelWidth(startWidth + (startX - ev.clientX), total);
      if (panel.current) panel.current.style.width = `${width}px`;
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
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className="w-1.5 shrink-0 cursor-col-resize touch-none bg-ink-800 hover:bg-ink-600 active:bg-ink-600"
    />
  );
}
