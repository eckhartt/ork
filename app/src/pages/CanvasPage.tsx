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
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
} from '../canvas/splitPane.js';
import { ancestorsOf, buildTree, isContainer } from '../canvas/tree.js';
import { useCanvasPrefs } from '../canvas/useCanvasView.js';
import {
  deviationsFrom,
  hiddenTypesFor,
  hideArchivedFor,
  restingFilter,
} from '../canvas/visibility.js';
import { facetsBySnapshot } from '../canvas/wayfinder.js';
import { filterableTypes } from '../canvas/writer.js';
import { NodePanel } from './NodePanel.js';

/** Shared fallback, module-scope so the memos below keep their identity. */
const EMPTY_SNAPSHOT: GraphSnapshot = { nodes: [], problems: [] };

/**
 * The page owns the filter now, not the canvas: the rail sits to the LEFT of
 * the breadcrumb and canvas, full height, so the state it edits has to live
 * above both. The canvas stays a pure function of (graph, collapse set,
 * filter) — it just receives the arguments instead of assembling them.
 */
export function CanvasPage({ focusId, selectedId }: { focusId: string; selectedId: string | null }) {
  const { snapshot, status, error, info } = useOrk();
  const navigate = useNavigate();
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
  /**
   * Whether the focused node is the whole canvas or just where the camera is
   * pointed. This is the entire difference between drill-in and focus:
   * `focusId` says where you are — the route, the breadcrumb, the camera
   * target — and this says whether anything outside it exists.
   */
  const [subtree, setSubtree] = useState(false);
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
   * ways. The root is turned back into "is subtree mode on", because where
   * you are is already `focusId`'s job. The two visibility axes are turned
   * back into deviations from the config's defaults and persisted — the one
   * part of the rail that survives a reload. The rest is workspace state,
   * gone on reload.
   */
  const applyFilter = useCallback(
    (next: FilterState) => {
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
      setSubtree(next.root !== ROOT);
      setVisibility(deviationsFrom(hiddenDefaults, next.hiddenTypes, next.hideArchived));
    },
    [hiddenDefaults, setVisibility],
  );

  /**
   * Navigating home is leaving the subtree, so the mode goes with it. Without
   * this it would sit armed and invisible — the chip has nothing to name at
   * the root — and the next drill-in would re-root the canvas out of nowhere.
   */
  useEffect(() => {
    if (subtree && focusId === ROOT) setSubtree(false);
  }, [subtree, focusId]);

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

  const go = (id: string, sel: string | null = null) =>
    void navigate({ to: '/n/$nodeId', params: { nodeId: id }, search: sel ? { sel } : {} });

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
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-1 border-b border-ink-800 bg-ink-900 px-3 py-1.5 text-xs">
          <Link to="/n/$nodeId" params={{ nodeId: ROOT }} search={{}} className="text-ink-400 hover:text-ink-50">
            ⌂
          </Link>
          {crumbs.map((node) => (
            <span key={node.fm.id} className="flex items-center gap-1">
              <span className="text-ink-700">/</span>
              <Link
                to="/n/$nodeId"
                params={{ nodeId: node.fm.id }}
                search={{}}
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
              onFocusSubtree={(id) => {
                setSubtree(true);
                go(id);
              }}
              tree={tree}
              filter={filter}
              facets={facets}
              projection={projection}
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
                {/* A relation link selects its target — the panel swaps to that
                    node, the canvas keeps its focus and camera. Ids the graph
                    does not know (a stale ULID quoted in a body) are inert
                    rather than a route to an empty page. */}
                <NodePanel
                  node={selected}
                  onClose={() => go(focusId)}
                  onOpen={(id) => byId.has(id) && go(focusId, id)}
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
            // Select on the canvas — the app's ?sel= — never a camera move,
            // never a focus change. Ids the graph does not know are inert.
            onSelect={(id) => byId.has(id) && go(focusId, id)}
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
