import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  Background,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useConnection,
  useReactFlow,
  type Edge,
  type EdgeTypes,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { type NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import type { TabId } from '../tabs/tabs.js';
import {
  CanvasActionsContext,
  ConnectingContext,
  DropTargetContext,
  SpotlightContext,
  type CanvasActions,
} from './actions.js';
import { EDGE_STYLE, flowEdgesOf, spotlightOf } from './overlay.js';
import { buildElkGraph } from './autoLayout.js';
import {
  BRING_INTO_VIEW_MARGIN,
  FRAME_ALL_FIT,
  FRAME_NODE_FIT,
  PAN_OPTIONS,
  bringIntoView,
  frameRectOf,
  showingFor,
  type CameraChannel,
  type CameraTarget,
  type CameraViewport,
} from './camera.js';
import {
  absolutePositionsOf,
  composeEdges,
  composeNodes,
  sizesOf,
  withContainerSizes,
  type ComposedEdge,
  type OrkFlowNode,
} from './compose.js';
import { computeLayout } from './elkClient.js';
import {
  hiddenDescendantCounts,
  hiddenRelationCounts,
  type FilterProjection,
} from './filter.js';
import { boundsOf, type XY } from './geometry.js';
import {
  armReframe,
  reframeOutcome,
  type DrawingNow,
  type PendingReframe,
} from './reframe.js';
import { FloatingEdge } from './FloatingEdge.js';
import { GroupCard, NodeCard } from './NodeCard.js';
import type { NodeMenuAction } from './nodeMenu.js';
import type { NodeMenuHost } from './useNodeMenu.js';
import {
  ConfirmBody,
  CreateBody,
  EdgeKindBody,
  MenuBody,
  NodeMenuBody,
  NoteBody,
  PromptShell,
  type EdgeKind,
  type MenuItem,
} from './Prompts.js';
import {
  descendantStatusCounts,
  resolveVisibility,
  subtreeIds,
  type GraphTree,
} from './tree.js';
import { buildTreeElkGraph, treeEdgesOf, type TreeEdge } from './treeLayout.js';
import type { CanvasPrefs } from './useCanvasView.js';
import { DEFAULT_VIEW, sameView, type CanvasView } from './viewMode.js';
import {
  boxesOf,
  connectMutation,
  dropMutation,
  edgeKinds,
  edgeRemovalBlock,
  isDeliberateDrag,
  nodeAt,
  removeEdgeMutation,
  type Mutation,
  type NodeBox,
} from './writer.js';
import { chipsBySnapshot, type NodeFacets } from './wayfinder.js';

// Module scope: xyflow remounts every node if these object identities change.
const nodeTypes: NodeTypes = { ork: NodeCard, orkGroup: GroupCard };
const edgeTypes: EdgeTypes = { floating: FloatingEdge };

/** Nested mode has no structure edges. One shared empty array, so the memo holds. */
const NO_TREE_EDGES: readonly TreeEdge[] = [];

/**
 * A burst of CLI writes arrives as a burst of graph broadcasts. Laying out on
 * each one would queue work the next one invalidates, so relayout waits for the
 * burst to stop. Short enough to feel immediate on a single edit.
 */
const RELAYOUT_DEBOUNCE_MS = 120;

function onFlowError(code: string, message: string): void {
  const root = document.querySelector('.react-flow') as HTMLElement | null;
  // A canvas with no box at all is a canvas another pane has been maximized
  // over — the state the page asked for, not a fault, and xyflow says so on
  // every commit for as long as it lasts. Everything else still warns.
  if (root && root.offsetWidth === 0 && root.offsetHeight === 0) return;
  const box = root ? `${root.offsetWidth}x${root.offsetHeight}` : 'no container';
  console.warn(`ork: reactflow ${code} — ${message} (container ${box})`);
}

export interface CanvasProps {
  focusId: string;
  selectedId: string | null;
  /** A person picked this card. Never null: the panel closes only from its
      own close button, so nothing in here deselects. */
  onSelect: (id: string) => void;
  onDrillIn: (id: string) => void;
  /**
   * The full graph and the filtered projection of it, computed at the page —
   * once, because the rail's counts and cluster read the very same objects.
   * The canvas draws `projection.tree` and writes against `tree`, exactly as
   * it did when it derived both itself.
   */
  tree: GraphTree;
  facets: ReadonlyMap<string, NodeFacets>;
  projection: FilterProjection;
  /**
   * The serial of the last filter gesture — bumped by the rail's single entry
   * at the page, on every edit except the focus chip's (which navigates, and
   * a navigation frames on its own account).
   *
   * A count rather than a flag because two edits in a row are two gestures and
   * this canvas has to be able to tell them apart, and a bare marker rather
   * than the filter itself because the page cannot say anything more than
   * "this happened": whether the edit changed what is DRAWN is a question only
   * the drawing can answer, and answering it is what `reframe.ts` is for.
   */
  filterEdit: number;
  /**
   * The camera. Every move the canvas makes goes through it, and every gesture
   * in here that means something to the camera raises an intent on it — the
   * page raises the rest (focus, link clicks, drawer entries) on the same
   * channel, so there is one place that decides and one place that moves.
   */
  camera: CameraChannel;
  /**
   * The node menu — built at the page and handed to both of its mounts, this
   * one and the panel's kebab. The canvas contributes the popover it is drawn
   * in and the pointer it is drawn at, and nothing else: not the items, not
   * their order, not what any of them does.
   */
  menu: NodeMenuHost;
  /**
   * The collapse set, lifted to the page so the rail's collapse/expand-all
   * can reach it. Still workspace state: never committed, never in the URL,
   * gone on reload.
   */
  collapsed: ReadonlySet<string>;
  setCollapsed: Dispatch<SetStateAction<ReadonlySet<string>>>;
  /**
   * The persisted canvas preferences, owned by the page. A prop rather than a
   * hook call here because `useCanvasPrefs` is the single writer of the whole
   * `layout/` document — the page needs the split width from the same
   * document, and a second hook instance would carry its own stale copy of
   * "the rest of the file" and clobber this one's keys a save at a time.
   */
  prefs: CanvasPrefs;
  /**
   * Changes when the canvas's region changes shape — the split divider was
   * released, the panel opened or closed, or the rail collapsed to its strip.
   * It raises the camera's `region-refit`, which puts back whatever the camera
   * was showing, in the region that exists now. A value to compare, not a
   * size: the region's actual geometry belongs to the DOM and xyflow's own
   * resize handling, and the camera only needs to know "now".
   */
  refit: string;
  /**
   * Which tab this canvas is drawing.
   *
   * One canvas serves every tab — that is the design the ruling picked, and
   * the reason the alternative (a `CanvasPage` per tab) was rejected. So this
   * component sees a switch as its props changing underneath it, and it has to
   * be able to TELL: a focus that changed because the reader drilled in is a
   * camera move, and the identical change because they clicked another tab is
   * a restore. Nothing else here can distinguish the two.
   */
  tabId: TabId;
  /**
   * Where that tab's viewport was when it was last left, or null for a tab
   * that has never been left — which reads as "stay exactly where you are".
   */
  tabViewport: CameraViewport | null;
  /**
   * Hand a tab's viewport back as it is left. Named by id rather than implied,
   * because it is called on the commit the ACTIVE tab has already changed.
   */
  stashViewport: (id: TabId, viewport: CameraViewport) => void;
}

/**
 * A question the canvas is asking at the point of the gesture. One at a time —
 * every gesture that opens one replaces whatever was open.
 */
type Prompt =
  /** The pane's own menu — one item, and nothing to do with a node. */
  | { kind: 'menu'; at: XY; items: MenuItem[] }
  /** THE node menu, built by `menu.itemsFor` and rendered by `NodeMenu`. */
  | { kind: 'node-menu'; at: XY; id: string }
  /**
   * Archive, asked before it is done. The panel's kebab asks the same question
   * in its own dropdown: the item is one item, the confirmation is chrome.
   */
  | { kind: 'confirm-archive'; at: XY; id: string }
  /** `parent` is the container the gesture happened in; null is top level. */
  | { kind: 'create'; at: XY; parent: string | null }
  /** A connection was dragged from one card to another; the relation is missing. */
  | { kind: 'connect'; at: XY; source: string; target: string }
  /** A drawn relation was picked. Removal is the only thing on offer. */
  | { kind: 'edge'; at: XY; edge: ComposedEdge };

/** Where a gesture happened, whichever kind of pointer reported it. */
function clientPointOf(event: MouseEvent | TouchEvent): XY {
  if ('changedTouches' in event) {
    const touch = event.changedTouches[0];
    return { x: touch?.clientX ?? 0, y: touch?.clientY ?? 0 };
  }
  return { x: event.clientX, y: event.clientY };
}

export function Canvas(props: CanvasProps) {
  // The provider outlives every focus change: focus is a camera move on one
  // persistent canvas, so nothing here remounts and the viewport survives.
  return (
    <ReactFlowProvider>
      <CanvasBody {...props} />
    </ReactFlowProvider>
  );
}

/**
 * The canvas is a pure function of the graph and the local collapse set: the
 * layout engine places everything, every time, and nothing is stored. Cards can
 * be dragged, but only to say what they belong inside — a drag ends by putting
 * the card back where the engine had it — so there is still no second source of
 * geometry to keep in step, and the whole class of stale-position bugs with it.
 *
 * It is also the writer. Every gesture that changes the graph goes out as one
 * op and comes back as a broadcast; nothing is applied locally, so a refused
 * write leaves the canvas exactly as it was, with the reason on screen.
 */
function CanvasBody({
  focusId,
  selectedId,
  onSelect,
  onDrillIn,
  tree,
  facets,
  projection,
  filterEdit,
  camera,
  menu,
  collapsed,
  setCollapsed,
  prefs,
  refit,
  tabId,
  tabViewport,
  stashViewport,
}: CanvasProps) {
  const { snapshot, info, rpc } = useOrk();
  const { fitBounds, getViewport, setViewport, screenToFlowPosition } = useReactFlow();

  /** How this canvas is drawn — the one preference the drawing itself reads. */
  const { view: canvasView } = prefs;
  /**
   * The last layout, and the view it was computed for.
   *
   * They travel together because a position means different things in the two
   * modes — relative to the parent box under nesting, absolute when flat — so
   * the canvas draws the mode its coordinates belong to rather than the mode
   * that was last asked for. Switching therefore holds the old picture for the
   * frame or two the new layout takes, instead of drawing the new mode against
   * the old numbers.
   */
  const [laid, setLaid] = useState<{ view: CanvasView; positions: ReadonlyMap<string, XY> }>(() => ({
    view: DEFAULT_VIEW,
    positions: new Map(),
  }));
  const positions = laid.positions;
  const drawnMode = laid.view.mode;
  /**
   * The card the pointer is over, in tree mode: the relations it touches come
   * up to full strength. Held here rather than read per edge, for the reason
   * `ConnectingContext` gives — one subscription, and it changes on a hover
   * rather than on every store update.
   */
  const [hovered, setHovered] = useState<string | null>(null);
  const [nodes, setNodes] = useState<OrkFlowNode[]>([]);
  /**
   * The layout `nodes` was composed from.
   *
   * `nodes` is built in an effect, so for one commit after a layout lands the
   * array on screen is still the previous drawing. Only the camera cares —
   * everything else catches up a frame later and nobody notices — but the
   * camera latches after it moves, so framing that one stale commit is the
   * difference between a viewport that follows the drawing and one that parks
   * over wherever the last drawing happened to be.
   */
  const [nodesFrom, setNodesFrom] = useState<ReadonlyMap<string, XY> | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  /** The last write the daemon refused. Shown on the prompt that caused it, or
   *  on the canvas when the gesture had no prompt. */
  const [writeError, setWriteError] = useState<string | null>(null);
  const frame = useRef<HTMLDivElement>(null);

  /**
   * The whole point of the projection: everything downstream — visibility,
   * composition, the ELK input — runs on a smaller *graph*, not on the real one
   * with things marked hidden. Filtering therefore changes what is laid out and
   * nothing about how, and the layout engine never learns filters exist.
   * Computed at the page now, beside the rail that reads the same object.
   */
  const viewTree = projection.tree;

  const { visible, representative } = useMemo(
    () => resolveVisibility(viewTree, collapsed),
    [viewTree, collapsed],
  );
  // Two sets of counts: what a card is holding now, and what it would be
  // holding unfiltered. A badge that showed the second while expanding revealed
  // the first would be the one lie a filter must not tell.
  const counts = useMemo(() => descendantStatusCounts(viewTree), [viewTree]);
  const fullCounts = useMemo(() => descendantStatusCounts(tree), [tree]);
  const hiddenDescendants = useMemo(
    () => hiddenDescendantCounts(fullCounts, counts),
    [fullCounts, counts],
  );
  const hiddenRelations = useMemo(
    () =>
      hiddenRelationCounts(
        snapshot ?? { nodes: [], problems: [] },
        tree,
        new Set(viewTree.byId.keys()),
      ),
    [snapshot, tree, viewTree],
  );
  const edges = useMemo<ComposedEdge[]>(
    () => composeEdges(snapshot ?? { nodes: [], problems: [] }, representative),
    [snapshot, representative],
  );
  /**
   * Which `meta:` entries each card draws, resolved against the repo's config
   * once per broadcast. Not per card: the layout engine sizes boxes from the
   * count before anything is drawn, so both it and the cards have to be reading
   * one answer.
   */
  const chips = useMemo(
    () => chipsBySnapshot(snapshot ?? { nodes: [], problems: [] }, info?.config ?? null),
    [snapshot, info],
  );

  // The worker reply lands outside React's data flow, so what it needs is
  // mirrored here — after commit, never during render. Both trees: the layout
  // reasons about the projection, and every write reasons about the real graph.
  const view = useRef({
    tree,
    viewTree,
    visible,
    collapsed,
    edges,
    hiddenRelations,
    chips,
    facets,
    canvasView,
  });
  useEffect(() => {
    view.current = {
      tree,
      viewTree,
      visible,
      collapsed,
      edges,
      hiddenRelations,
      chips,
      facets,
      canvasView,
    };
  });

  // ── layout ───────────────────────────────────────────────────────────

  const runningRef = useRef(false);
  const staleRef = useRef(false);

  const relayout = useCallback(function run(): void {
    // One layout in flight at a time. A change that arrives mid-run marks the
    // result stale rather than racing it, and the run repeats when it lands.
    if (runningRef.current) {
      staleRef.current = true;
      return;
    }
    // The projected tree, not the real one: the engine is handed exactly the
    // graph that is on screen and reflows to it.
    const {
      viewTree: t,
      visible: v,
      collapsed: c,
      edges: e,
      hiddenRelations: h,
      chips: m,
      facets: f,
      canvasView: w,
    } = view.current;
    if (v.size === 0) return;
    runningRef.current = true;
    // `hiddenRelations` and the meta chips go with it: those cards draw an extra
    // chip each, and a card the engine sizes short is a card that overlaps the
    // row under it. Both modes need them, and for the same reason.
    //
    // What tree mode does not hand over is `edges`. Relations are drawn over
    // the result and never given a say in it — the whole point of the mode.
    void computeLayout(
      w.mode === 'tree'
        ? buildTreeElkGraph({
            tree: t,
            visible: v,
            direction: w.direction,
            hiddenRelations: h,
            chips: m,
            facets: f,
          })
        : buildElkGraph({
            tree: t,
            visible: v,
            collapsed: c,
            edges: e,
            hiddenRelations: h,
            chips: m,
            facets: f,
          }),
    )
      .then((placed) => {
        // The opening shot needs nothing special any more: the focus change
        // raised on mount stays a pending request until a layout it can be
        // measured against arrives, which is this one.
        setLaid({ view: w, positions: placed });
      })
      .catch((err: unknown) => console.warn('ork: layout failed', err))
      .finally(() => {
        runningRef.current = false;
        if (staleRef.current) {
          staleRef.current = false;
          run();
        }
      });
  }, []);

  useEffect(() => {
    const timer = setTimeout(relayout, RELAYOUT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // Collapsing reflows, filtering reflows, and so does any change to the
    // graph itself. `chips` is in here for the case the others miss: a config
    // that arrives after the graph changes what every card is sized to without
    // changing a single node. `canvasView` is the whole of the mode switch:
    // asking for a different drawing is asking for a different layout.
  }, [viewTree, visible, collapsed, edges, chips, facets, canvasView, relayout]);

  // ── the flow arrays ──────────────────────────────────────────────────

  useEffect(() => {
    setNodes(
      composeNodes({
        tree: viewTree,
        visible,
        collapsed,
        counts,
        positions,
        selectedId,
        contextOnly: projection.contextOnly,
        hiddenDescendants,
        hiddenRelations,
        chips,
        facets,
        flat: drawnMode === 'tree',
      }),
    );
    setNodesFrom(positions);
  }, [
    viewTree,
    visible,
    collapsed,
    counts,
    positions,
    drawnMode,
    selectedId,
    projection,
    hiddenDescendants,
    hiddenRelations,
    chips,
    facets,
  ]);

  /**
   * What is on screen, and whether it is the drawing the graph is asking for.
   *
   * "Current" is two questions — does the composition on screen belong to the
   * layout on screen, and has every visible node been given a place in it —
   * and they used to be two of the applying effect's early returns. The filter
   * re-frame needs the same answer at the same moment, because a frame taken
   * of a stale picture is exactly the bug those guards exist to prevent, so
   * the answer is named once here and both readers use it. The layout runs a
   * beat behind the graph (what is visible changes on the spot; the positions
   * for it arrive after the debounce and a round trip to the worker) and
   * `nodes` runs a commit behind the layout, because it is composed in an
   * effect.
   *
   * "Nothing is drawn at all" is deliberately NOT one of them. An empty canvas
   * is perfectly current — there was nothing to place — and the two readers
   * want different things from that: the applying effect has no bounds to fit
   * and waits, while `reframe.ts` must consume the gesture, because the canvas
   * does not lay out an empty graph and no drawing is ever coming.
   */
  const drawn = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes]);
  const drawingCurrent = useMemo(() => {
    if (nodesFrom !== positions) return false;
    for (const id of visible) if (!positions.has(id)) return false;
    return true;
  }, [nodesFrom, positions, visible]);
  const drawing = useMemo<DrawingNow>(
    () => ({ drawn, laidFrom: positions, current: drawingCurrent }),
    [drawn, positions, drawingCurrent],
  );

  /**
   * The edge a prompt is currently about. Edge selection is not xyflow's here —
   * the edge array is derived, and there is no `onEdgesChange` to accept a
   * selection change into — so the picked edge is drawn thicker and the popover
   * standing over it is the rest of the answer.
   */
  const pickedEdge = prompt?.kind === 'edge' ? prompt.edge.id : null;

  /**
   * Containment, as lines. Empty in nested mode, where the boxes say it — which
   * is what keeps the two modes from ever drawing it twice.
   */
  const structure = useMemo<readonly TreeEdge[]>(
    () => (drawnMode === 'tree' ? treeEdgesOf(viewTree, visible) : NO_TREE_EDGES),
    [drawnMode, viewTree, visible],
  );

  /**
   * Whether relations are an overlay over a skeleton, or the drawing itself.
   *
   * Only tree mode mutes them. In nested mode they are the only edges there
   * are, and dimming the lot would be hiding the drawing rather than layering
   * it.
   */
  const overlay = drawnMode === 'tree';

  /**
   * The card whose relations are being asked about — the pointer's, or the
   * selection's when the pointer is elsewhere. Null is the resting state, and
   * in tree mode the resting state is everything muted: the overlay is there
   * to say the coupling exists, and it says that at a fifth strength.
   */
  const emphasised = overlay ? (hovered ?? selectedId) : null;

  /**
   * The cards the spotlight leaves lit. Null at rest and throughout nested mode,
   * which is what makes every card's fade a single `null` check.
   */
  const spotlight = useMemo(
    () => (overlay ? spotlightOf(edges, emphasised) : null),
    [overlay, edges, emphasised],
  );

  const flowEdges = useMemo<Edge[]>(
    () => flowEdgesOf({ structure, edges, pickedEdge, overlay, emphasised }),
    [edges, structure, pickedEdge, overlay, emphasised],
  );

  /**
   * Selection, xyflow's own measurements, and — for as long as a reparent drag
   * lasts — the dragged card's position. Container sizes are held still for the
   * duration of that drag: they are derived from where the children are, and a
   * card on its way out of its group would otherwise stretch the box across the
   * canvas behind it, one frame at a time.
   */
  const dragging = useRef(false);
  const onNodesChange = useCallback((changes: NodeChange<OrkFlowNode>[]) => {
    setNodes((current) => {
      const next = applyNodeChanges(changes, current);
      return dragging.current ? next : withContainerSizes(next);
    });
  }, []);

  // ── the camera ───────────────────────────────────────────────────────
  // Every move the viewport makes is below, and every one of them is an intent
  // raised somewhere and applied here. There is no other camera code in this
  // file, and no other file moves this canvas.
  //
  // What is NOT here is as deliberate as what is: nothing watches the snapshot
  // or `selectedId`. Those are the table's `hold` rows, and a hold is
  // implemented by not looking. The filter used to be in that list and no
  // longer is — 01m023hm25 — but what watches it is a marker the rail arms,
  // never the filter itself: a graph change that reflows the canvas is still
  // ambient, and still moves nothing.

  const { request: cameraRequest, raise, settle } = camera;

  /** What the camera is showing, and how — what a region change puts back. */
  const showingRef = useRef<CameraTarget | null>(null);

  /**
   * Focus is a camera move: that is the whole of what focus means here. The
   * one raiser that is an effect rather than a gesture, because the focus can
   * arrive without a gesture at all — a reload, a deep link, the back button —
   * and every one of those wants the same frame. Where it came from does not
   * change the answer, so watching the route is not the mistake it would be
   * for a selection.
   *
   * It covers the double-click drill-in too, which reaches the camera as the
   * focus change it causes; the table's `drill-in` row is the same frame.
   *
   * **Not across a change of tab.** The reader clicking another tab moves the
   * focus in exactly the same way as drilling in does, and the two must not
   * get the same answer: a switch restores the tab you left, and framing its
   * focus would throw away the viewport that tab was left at. So the raiser
   * remembers which tab it last framed for and stays quiet when that is not
   * this one — a marker keyed by tab, which is what makes a focus change
   * inside the new tab still frame, on the very next commit.
   */
  const framedRef = useRef<{ tab: TabId; focus: string } | null>(null);
  useEffect(() => {
    const previous = framedRef.current;
    framedRef.current = { tab: tabId, focus: focusId };
    // `previous === null` is the mount, and a canvas opening on a focus frames
    // it — reload, deep link and first paint all want that.
    if (previous !== null && previous.tab !== tabId) return;
    raise({ kind: 'focus-change', focusId });
  }, [focusId, tabId, raise]);

  /**
   * The drawing changed shape: nested ⇄ tree, or the tree's direction. Keyed
   * on the view the *positions* were computed for rather than the one that was
   * asked for, so the frame is taken of the new picture and not of the old one
   * a beat before it is replaced.
   *
   * The first drawing is not a switch — the mount's focus change already has a
   * frame pending for it — hence the remembered previous view rather than a
   * bare dependency.
   */
  const drawnView = laid.view;
  const drawnRef = useRef<CanvasView | null>(null);
  useEffect(() => {
    const previous = drawnRef.current;
    drawnRef.current = drawnView;
    if (previous === null || sameView(previous, drawnView)) return;
    setHovered(null);
    raise({ kind: 'view-mode-switch' });
  }, [drawnView, raise]);

  /**
   * The canvas's region changed shape — the divider was released, the panel
   * opened or closed, the rail collapsed to its strip, the drawer appeared.
   * Deferred rather than raised inline: xyflow measures its container with a
   * ResizeObserver, and `fitBounds` frames against that MEASUREMENT rather
   * than against the DOM, so a frame taken before it has run is a frame for
   * the region as it was.
   *
   * **Two frames, not one.** A ResizeObserver is delivered after layout, which
   * is after this frame's animation callbacks have already run — so a single
   * `requestAnimationFrame` is still ahead of the measurement it is waiting
   * for, and the refit re-frames against the same stale size it was raised to
   * correct. The second frame is the first one that is unambiguously after it.
   *
   * The bug that found this: opening a node in a new tab from a window whose
   * panel is CLOSED. The new tab arrives selected, so the panel opens in the
   * same beat as the frame, and both the frame and the refit meant to fix it
   * were computed for the full width — landing the node half a panel to the
   * right, underneath the panel that had just opened. It is not specific to
   * tabs; any frame raised in the same commit as a region change had it, and
   * one animation frame was simply enough to hide it in the flows that pay a
   * layout round trip before they can be applied.
   */
  useEffect(() => {
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() =>
        raise({ kind: 'region-refit', showing: showingRef.current }),
      );
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [refit, raise]);

  /**
   * A filter edit frames what is left of the canvas — 01m023hm25.
   *
   * Two halves, because the question spans two moments. The rail's gesture
   * ARMS a marker with the picture the reader was looking at; the drawing
   * RESOLVES it once it has caught up, and raises the intent only if the set
   * of cards actually came out different. `reframe.ts` is the whole of the
   * decision; what is here is the wiring that gives it the two pictures.
   */
  const [reframe, setReframe] = useState<PendingReframe | null>(null);
  /**
   * This commit's drawing, for the arming effect to read without watching it.
   *
   * Arming must depend on the gesture and on nothing else — an effect that
   * also watched the drawing would re-arm on every recompose, and the "before"
   * picture would chase the "after" one until they matched and no filter edit
   * ever framed anything. Declared above the arm so the ref is this commit's
   * by the time it runs; and in the commit a filter edit lands, this commit's
   * drawing is still the one the reader was looking at, because the new
   * composition is set from an effect and does not exist until the next
   * render.
   */
  const drawingRef = useRef(drawing);
  useEffect(() => {
    drawingRef.current = drawing;
  }, [drawing]);

  /** Which tab the marker above was last read for — see the guard below. */
  const armedRef = useRef<TabId | null>(null);
  useEffect(() => {
    const previous = armedRef.current;
    armedRef.current = tabId;
    // 0 is the mount: nobody has touched the rail, and the frame that belongs
    // to a canvas nobody has touched is the focus change raised above.
    if (filterEdit === 0) return;
    // The counter is per-tab, so switching from a tab with seven edits to one
    // with two changes it — and that is not a gesture, it is a different tab's
    // history arriving. Arming on it would frame the canvas on every switch
    // between two filtered tabs, which is the opposite of restoring the one
    // you left. Making the counter SHARED would fix the symptom by putting one
    // tab's gesture on another tab's camera; keying the marker by tab is the
    // fix that says what is actually true.
    if (previous !== tabId) return;
    setReframe((pending) => armReframe(pending, drawingRef.current));
  }, [filterEdit, tabId]);

  useEffect(() => {
    if (!reframe) return;
    const outcome = reframeOutcome(reframe, drawing);
    if (outcome === 'wait') return;
    setReframe(null);
    // Raised rather than pre-checked. The lock lives inside `raise`, and an
    // intent that asks and is refused is the only version of the lock that
    // covers every event — including the ones added after it.
    if (outcome === 'frame') raise({ kind: 'filter-set-change' });
  }, [reframe, drawing, raise]);

  /**
   * Leaving one tab for another.
   *
   * "Switching restores the tab you left" is half a store problem and half
   * this one. The store keeps where a tab was POINTED — focus, selection,
   * mode, filter, lock — and puts all of it back by itself, because the page
   * simply draws whichever tab is active. What it cannot keep is where the
   * canvas actually IS: a viewport lives inside xyflow, and there is one
   * xyflow here serving every tab. So this reads the viewport out of it at the
   * last moment it still belongs to the tab being left, and hands it back the
   * moment that tab comes round again.
   *
   * A LAYOUT effect, for the reason the URL mirror is one: after paint, every
   * switch would show one frame of the outgoing tab's viewport under the
   * incoming tab's canvas.
   *
   * What a switch must NOT do is frame anything, and the two raisers that
   * could — the focus change above and the filter marker below — refuse to
   * fire across a change of tab for exactly that reason. A switch is not a
   * gesture about where the camera should be; it is a request for the camera
   * the reader already had.
   */
  const shownTabRef = useRef<TabId | null>(null);
  useLayoutEffect(() => {
    const left = shownTabRef.current;
    shownTabRef.current = tabId;
    if (left === null || left === tabId) return;
    // Where it actually was, not where it was last asked to go: the reader may
    // have panned by hand since, and that pan is theirs.
    stashViewport(left, getViewport());
    // A re-frame armed by a filter edit in the tab being left would otherwise
    // resolve against the drawing of the tab being arrived in, and frame a
    // canvas nobody filtered.
    setReframe(null);
    // A tab that arrives with a request already banked has asked to be
    // somewhere it is not yet: a tab spawned AT a node (`openTab` with a
    // target), which is born wanting a frame because the focus raiser above
    // deliberately stays quiet across a change of tab.
    //
    // `showingRef` still describes the tab being LEFT, and a region change in
    // the same beat answers with that — which is not a hypothetical here, it
    // is the ordinary case: the new tab arrives with a selection, the panel
    // opens for it, and `refit` changes on the very next commit. Last raise
    // wins, so the outgoing tab's framing would quietly replace the frame this
    // tab was opened for, and the reader would land on the whole graph instead
    // of the node they right-clicked.
    //
    // Named from the pending move rather than nulled, because the refit is not
    // noise to be silenced — it is the correction that makes this frame land.
    // `fitBounds` frames against the size xyflow has MEASURED, and xyflow
    // measures with a ResizeObserver that has not seen the panel open yet, so
    // the frame taken in a moment is computed for the region as it was. The
    // refit is what re-takes it in the region that now exists; a null here
    // holds instead, and the node ends up sitting under the panel.
    //
    // Not done for `+`, which banks nothing: that tab is a copy of the view
    // already on screen, so the outgoing description is still a true one.
    if (cameraRequest) showingRef.current = showingFor(cameraRequest.intent);
    // A tab that has never been left has nothing to put back, and staying
    // exactly where we are is the right answer for it: that is what a tab
    // opened with `+` is — a copy of this view, which is already on screen.
    if (!tabViewport) return;
    setViewport(tabViewport);
    // Two things the restore invalidates. `showingRef` describes the viewport
    // that WAS on screen, and this is a different one — so a region change now
    // holds rather than putting back a framing this tab never had. And a
    // request banked in this tab before it was put away is a move it asked for
    // in a drawing that has since been replaced; the viewport we just restored
    // is the better answer to the same question, so the request is settled
    // rather than left to fire a beat later and undo it.
    showingRef.current = null;
    if (cameraRequest) settle(cameraRequest.seq);
  }, [tabId, tabViewport, stashViewport, getViewport, setViewport, cameraRequest, settle]);

  /**
   * Applying the pending intent — the one place this app moves the viewport.
   *
   * Frames come from the canvas's own geometry rather than from `fitView` or
   * from xyflow's node measurements. `fitView` frames what xyflow has
   * *measured*, and that is a subset of the drawing for two compounding
   * reasons: `onlyRenderVisibleElements` means an off-screen card is never in
   * the DOM to be measured, and these node objects are rebuilt from scratch on
   * every layout, so on the commit that installs them nothing carries a
   * measurement at all. It showed up as switching to tree mode zooming to the
   * limit on one corner of the new drawing. The positions below are the ones
   * ELK returned and the sizes are the ones the cards are drawn to, so this
   * frames the whole picture without waiting for a paint.
   *
   * It runs again on every commit until it succeeds, which is what the two
   * early returns are for: the layout runs a beat behind the graph — what is
   * visible changes on the spot, the positions for it arrive after the
   * debounce and a round trip to the worker — and `nodes` runs a commit behind
   * the layout, because it is composed in an effect. A frame taken of either
   * stale picture parks the viewport over wherever the last drawing happened
   * to be. `drawingCurrent` is that test, named once and shared with the
   * filter re-frame, which must not take a frame of a stale picture either.
   */
  useEffect(() => {
    if (!cameraRequest) return;
    const { seq, intent } = cameraRequest;
    if (nodes.length === 0) return;
    if (!drawingCurrent) return;
    // The third way of being early, and the only one that is not about the
    // drawing: this region can have no box at all, because another pane is
    // maximized over it. Every frame below is computed against the region's
    // size, so one taken now would park the viewport at the minimum zoom over
    // nothing — and the reader would see it the moment the region came back.
    // The request is held rather than settled, and `refit` (which carries the
    // maximize state) brings this effect back the moment there is a region to
    // frame in.
    const region = frame.current?.getBoundingClientRect();
    if (!region || region.width === 0 || region.height === 0) return;
    // Past here the drawing is current, so a target with no geometry in it is
    // not a target that is late — it is one that is not on this canvas at all
    // (filtered out, or inside a collapsed group). That intent is dropped
    // rather than retried, so it cannot fire minutes later when a filter is
    // cleared and the node reappears.
    const absolute = absolutePositionsOf(nodes);
    const sizes = sizesOf(nodes);

    if (intent.kind === 'frame-all') {
      const whole = boundsOf(nodes.map((n) => ({ ...absolute.get(n.id)!, ...sizes.get(n.id)! })));
      if (whole) {
        fitBounds(whole, FRAME_ALL_FIT);
        showingRef.current = showingFor(intent);
      }
      settle(seq);
      return;
    }

    const at = absolute.get(intent.id);
    const size = sizes.get(intent.id);
    if (!at || !size) {
      settle(seq);
      return;
    }
    const rect = { ...at, ...size };

    if (intent.kind === 'frame-node') {
      fitBounds(frameRectOf(rect), FRAME_NODE_FIT);
      showingRef.current = showingFor(intent);
      settle(seq);
      return;
    }

    // bring-into-view: `region` above is measured off the frame this canvas
    // fills, which is the same box xyflow projects the viewport into.
    const next = bringIntoView({
      viewport: getViewport(),
      region,
      node: rect,
      margin: BRING_INTO_VIEW_MARGIN,
    });
    // A pan that moved nothing leaves the subject alone: the camera never left
    // the framing it was holding, so that is still what a region change puts
    // back. One that did move becomes the subject — see `CameraTarget`.
    if (next) {
      setViewport(next, PAN_OPTIONS);
      showingRef.current = showingFor(intent);
    }
    settle(seq);
    // `refit` is in here for the region guard above and for nothing else: a
    // frame that could not be taken because this canvas had no box is early,
    // not unanswerable, and the region changing shape is exactly when it can
    // be taken. Everything the body reads is otherwise a dependency already.
  }, [cameraRequest, nodes, drawingCurrent, refit, fitBounds, getViewport, setViewport, settle]);

  // ── collapse is workspace state: local, never committed, never in the URL ──

  const actions = useMemo<CanvasActions>(
    () => ({
      toggleCollapse: (id) =>
        setCollapsed((previous) => {
          const next = new Set(previous);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
    }),
    [setCollapsed],
  );

  // ── writing ──────────────────────────────────────────────────────────

  /**
   * Every canvas write goes out the same way and nothing is applied locally:
   * the daemon commits, broadcasts, and the snapshot that comes back is what
   * the canvas draws. A refused write therefore leaves the canvas exactly as it
   * was, with the reason on screen — there is no optimistic state to unwind.
   */
  const commit = useCallback(
    async (mutation: Mutation | null): Promise<NodeSnapshot | null> => {
      if (!mutation) return null;
      setWriteError(null);
      try {
        return await rpc<NodeSnapshot>(mutation.op, mutation.args);
      } catch (err) {
        setWriteError((err as Error).message);
        return null;
      }
    },
    [rpc],
  );

  const kinds = useMemo<EdgeKind[]>(
    () =>
      (info ? edgeKinds(info.config) : []).map((name) => {
        const style = EDGE_STYLE[name] ?? EDGE_STYLE.relates!;
        return { name, color: style.stroke, dash: style.dash };
      }),
    [info],
  );

  const closePrompt = useCallback(() => {
    setPrompt(null);
    setWriteError(null);
  }, []);

  const openCreate = useCallback((at: XY, parent: string | null) => {
    setWriteError(null);
    setPrompt({ kind: 'create', at, parent });
  }, []);

  /**
   * Right-click is the one gesture the canvas had spare: single-click selects,
   * double-click drills in, and both are spoken for.
   *
   * On a card this is the node menu — the whole of it comes from
   * `menu.itemsFor`, and this callback's only remaining job is to say which
   * node and where the pointer was. On the pane there is no node, so there is
   * no node menu: what is left is the one thing open canvas can offer, and it
   * keeps the plain popover it always had.
   */
  const openMenu = useCallback(
    (event: { clientX: number; clientY: number; preventDefault: () => void }, target: string | null) => {
      event.preventDefault();
      setWriteError(null);
      const at = { x: event.clientX, y: event.clientY };
      if (target && view.current.tree.byId.has(target)) {
        setPrompt({ kind: 'node-menu', at, id: target });
        return;
      }
      // Actions only, no target in the label — the same rule the node menu
      // follows, for the same reason: the menu opens where the gesture landed.
      const items: MenuItem[] = [
        { label: 'new node here', onSelect: () => openCreate(at, null) },
      ];
      setPrompt({ kind: 'menu', at, items });
    },
    [openCreate],
  );

  /**
   * A picked node-menu item, on this mount.
   *
   * The two that need a second question are answered here, in this surface's
   * own chrome; everything else goes straight to the host, which is the only
   * thing in the app that performs a menu action. A refusal keeps the popover
   * open with the reason on it — there is nothing to unwind, because nothing
   * was applied locally.
   */
  const onMenuPick = useCallback(
    (id: string, at: XY, action: NodeMenuAction) => {
      if (action.kind === 'create-inside') {
        openCreate(at, id);
        return;
      }
      if (action.kind === 'archive') {
        setWriteError(null);
        setPrompt({ kind: 'confirm-archive', at, id });
        return;
      }
      setWriteError(null);
      void menu.run(id, action).then((error) => {
        if (error) setWriteError(error);
        else setPrompt(null);
      });
    },
    [menu, openCreate],
  );

  /**
   * The drop lands in two callbacks: `onConnect` is the only one that says the
   * connection was legal, `onConnectEnd` is the only one that says where the
   * pointer was. xyflow fires them in that order, so the pair is complete by
   * the time the picker opens.
   */
  const connected = useRef<{ source: string; target: string } | null>(null);
  /** Read once here rather than in every card — see `ConnectingContext`. */
  const connectingFrom = useConnection((connection) =>
    connection.inProgress ? connection.fromNode.id : null,
  );

  const openEdge = useCallback(
    (event: { clientX: number; clientY: number; preventDefault: () => void }, id: string) => {
      event.preventDefault();
      const edge = view.current.edges.find((candidate) => candidate.id === id);
      if (!edge) return;
      setWriteError(null);
      setPrompt({ kind: 'edge', at: { x: event.clientX, y: event.clientY }, edge });
    },
    [],
  );

  /** Why the picked relation cannot be removed as drawn, if it cannot. */
  const edgeBlock = prompt?.kind === 'edge' ? edgeRemovalBlock(prompt.edge) : null;

  // ── the reparent drag ────────────────────────────────────────────────

  /** Where the dragged card started, to tell a drag from a wobbled click. */
  const grabbed = useRef<XY | null>(null);
  /**
   * The boxes a drop is tested against, frozen at the moment of the grab. The
   * cards that are not being dragged do not move, and container sizes are held
   * still for the duration, so this stays true for as long as a drag lasts —
   * and the work done on each frame stays a walk over an array already built.
   * (A broadcast landing mid-drag would relayout underneath it, but that moves
   * the targets under the cursor either way; a drag is not a transaction.)
   *
   * `excluded` is the dragged card and everything under it: the card is under
   * the cursor for the whole drag, and nothing can be dropped inside itself.
   */
  const targets = useRef<{ boxes: NodeBox[]; excluded: ReadonlySet<string> } | null>(null);
  /** The container a release right now would land in — drawn as the highlight. */
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const onDragStart = (_: MouseEvent | TouchEvent, dragged: OrkFlowNode) => {
    dragging.current = true;
    grabbed.current = dragged.position;
    targets.current = { boxes: boxesOf(nodes), excluded: subtreeIds(tree, dragged.id) };
  };

  /** What the card would land inside if it were released now; null for nowhere. */
  const targetUnder = (event: MouseEvent | TouchEvent): string | null => {
    const frozen = targets.current;
    if (!frozen) return null;
    return nodeAt(screenToFlowPosition(clientPointOf(event)), frozen.boxes, frozen.excluded);
  };

  /**
   * With a drop on open canvas doing nothing, the highlight is the only thing
   * that says so before the release. It marks the container the card would
   * land in, using the same answer the drop itself will use.
   */
  const onDrag = (event: MouseEvent | TouchEvent) => {
    const under = targetUnder(event);
    // Set only when the drag crosses out of one container into another. This
    // runs on every frame, and every card re-renders on the answer.
    setDropTarget((previous) => (previous === under ? previous : under));
  };

  /**
   * A drag ends by putting the card back exactly where the layout engine had
   * it — every time, whether or not it committed anything. Dragging is a way to
   * say "this belongs in there", not a way to place anything: the position it
   * was released at is discarded on the spot, and if the drop meant something,
   * the reparent comes back through the graph and the layout is redone.
   */
  const onDragStop = (event: MouseEvent | TouchEvent, dragged: OrkFlowNode) => {
    dragging.current = false;
    const home = positions.get(dragged.id);
    setNodes((all) =>
      withContainerSizes(
        home ? all.map((n) => (n.id === dragged.id ? { ...n, position: home } : n)) : all,
      ),
    );

    const from = grabbed.current;
    const under = targetUnder(event);
    grabbed.current = null;
    targets.current = null;
    setDropTarget(null);
    if (!from || !isDeliberateDrag(from, dragged.position)) return;
    // `dropMutation`, not `reparentMutation`: nothing under the cursor means
    // nothing happens, because a drag that missed its container is
    // indistinguishable from one aimed at open canvas.
    void commit(dropMutation(dragged.id, under, tree));
  };

  return (
    <CanvasActionsContext.Provider value={actions}>
      <ConnectingContext.Provider value={connectingFrom}>
        <DropTargetContext.Provider value={dropTarget}>
        <SpotlightContext.Provider value={spotlight}>
          <div
            ref={frame}
            className="relative h-full w-full"
            // The pane has no double-click of its own — xyflow offers no
            // `onPaneDoubleClick` — and it is the only surface where one is free:
            // on a node it drills in, and zoom-on-double-click is off.
            onDoubleClick={(event) => {
              if (!(event.target as HTMLElement).classList.contains('react-flow__pane')) return;
              openCreate({ x: event.clientX, y: event.clientY }, null);
            }}
            // The chassis is a WKWebView, which answers a right-click with the
            // system menu unless someone says otherwise. The handlers below
            // already suppress it on a node, an edge and the pane; this is the
            // backstop for everything else the canvas draws — the toolbar, the
            // minimap, the popovers. It cannot swallow those handlers: xyflow
            // binds them as ordinary React props and none of them stops
            // propagation, so each runs on its own surface first and this runs
            // after.
            onContextMenu={(event) => event.preventDefault()}
          >
            <ReactFlow
              nodes={nodes}
              edges={flowEdges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChange}
              // A person picked this card: the camera brings it fully into
              // view and does nothing else. Raised here, at the gesture, and
              // not from a `selectedId` effect — that is what tells this apart
              // from the app selecting something (a node just created, a
              // restored `?sel=`), which moves nothing.
              onNodeClick={(_, node) => {
                raise({ kind: 'user-select', id: node.id });
                onSelect(node.id);
              }}
              onNodeDoubleClick={(_, node) => onDrillIn(node.id)}
              // Only in tree mode, where it drives the relation overlay.
              // Nested mode has nothing to do with the answer, and a state
              // update per card the pointer crosses is not free.
              onNodeMouseEnter={(_, node) => {
                if (drawnMode === 'tree') setHovered(node.id);
              }}
              onNodeMouseLeave={() => {
                if (drawnMode === 'tree') setHovered(null);
              }}
              // No pane-click deselect, deliberately: the panel closes only
              // from its own close button, so a click on empty canvas means
              // nothing to the selection.
              onNodeContextMenu={(event, node) => openMenu(event, node.id)}
              onPaneContextMenu={(event) => openMenu(event, null)}
              onEdgeClick={(event, edge) => openEdge(event, edge.id)}
              onEdgeContextMenu={(event, edge) => openEdge(event, edge.id)}
              onConnect={(connection) => {
                connected.current = { source: connection.source, target: connection.target };
              }}
              onConnectEnd={(event) => {
                const pair = connected.current;
                connected.current = null;
                if (!pair) return;
                setWriteError(null);
                setPrompt({ kind: 'connect', at: clientPointOf(event), ...pair });
              }}
              onNodeDragStart={onDragStart}
              onNodeDrag={onDrag}
              onNodeDragStop={onDragStop}
              onError={onFlowError}
              // Drag exists only to say what a card belongs inside. Positions are
              // still never stored and never read back — `onNodeDragStop` puts the
              // card back where the layout engine had it before anything else
              // happens, so there is no second source of geometry.
              nodesDraggable
              nodesConnectable
              // Double-click drills in. It has to be off: d3-zoom's own dblclick
              // handler sits on the pane, above every node and below React's root
              // listener, and ends with stopImmediatePropagation — so with it on,
              // the browser's dblclick zooms the viewport and React never dispatches
              // it, taking `onNodeDoubleClick` with it.
              zoomOnDoubleClick={false}
              // Nothing is removed by a keystroke. xyflow's own delete key would
              // drop the node from the local array without asking and without
              // telling the daemon, which is a lie until the next relayout; and
              // with no undo in the graph, a real removal has to be confirmed.
              deleteKeyCode={null}
              fitView
              minZoom={0.05}
              maxZoom={2}
              onlyRenderVisibleElements
              proOptions={{ hideAttribution: false }}
              colorMode="dark"
            >
              {/* No toolbar over the canvas any more: the filter rail owns
                  every control that used to float here, and the canvas keeps
                  the whole region for the drawing. */}
              <Background gap={24} size={1} color="oklch(0.28 0.012 260)" />
              <MiniMap pannable zoomable className="!bg-ink-900" nodeColor="#3a3f4d" maskColor="rgba(10,12,18,0.7)" />
            </ReactFlow>

            {prompt?.kind === 'menu' && (
              <PromptShell at={prompt.at} heading="canvas" onDismiss={closePrompt}>
                <MenuBody items={prompt.items} />
              </PromptShell>
            )}
            {/* The node menu, mount one of two. The items are the host's and
                the rows are `NodeMenu`'s; what belongs to the canvas is the
                popover, standing where the right-click landed. */}
            {prompt?.kind === 'node-menu' && (
              <PromptShell
                at={prompt.at}
                heading={short(titleOf(tree, prompt.id))}
                error={writeError}
                onDismiss={closePrompt}
              >
                <NodeMenuBody
                  items={menu.itemsFor(prompt.id)}
                  onPick={(action) => onMenuPick(prompt.id, prompt.at, action)}
                  presenceId={prompt.id}
                />
              </PromptShell>
            )}
            {prompt?.kind === 'confirm-archive' && (
              <PromptShell
                at={prompt.at}
                heading="archive"
                error={writeError}
                onDismiss={closePrompt}
              >
                <ConfirmBody
                  question={`Archive “${short(titleOf(tree, prompt.id))}”?`}
                  note="There is no delete; archive puts it away without changing what happened to it."
                  confirmLabel="archive"
                  onCancel={closePrompt}
                  onConfirm={() => {
                    void menu.run(prompt.id, { kind: 'archive' }).then((error) => {
                      if (error) setWriteError(error);
                      else closePrompt();
                    });
                  }}
                />
              </PromptShell>
            )}
            {prompt?.kind === 'create' && (
              <PromptShell
                at={prompt.at}
                heading={
                  prompt.parent
                    ? `new node in “${short(titleOf(tree, prompt.parent))}”`
                    : 'new node'
                }
                error={writeError}
                onDismiss={closePrompt}
              >
                {/* Through the host, like the panel's create form: one create
                    path, so a node made from the kebab and one made here land
                    the same way. No camera intent — the app is selecting this,
                    not the person, and the card was just laid out where they
                    were already looking. */}
                <CreateBody
                  types={menu.createTypes}
                  bornAt={menu.bornAt}
                  onCancel={closePrompt}
                  onSubmit={(draft) => {
                    void menu.create(prompt.parent, draft).then((error) => {
                      if (error) setWriteError(error);
                      else closePrompt();
                    });
                  }}
                />
              </PromptShell>
            )}
            {prompt?.kind === 'connect' && (
              <PromptShell
                at={prompt.at}
                heading={`${short(titleOf(tree, prompt.source))} → ${short(titleOf(tree, prompt.target))}`}
                error={writeError}
                onDismiss={closePrompt}
              >
                <EdgeKindBody
                  kinds={kinds}
                  onPick={(kind) => {
                    void commit(connectMutation(prompt.source, prompt.target, kind)).then((made) => {
                      if (made) closePrompt();
                    });
                  }}
                />
              </PromptShell>
            )}
            {prompt?.kind === 'edge' && (
              <PromptShell
                at={prompt.at}
                heading={`${prompt.edge.kind} relation`}
                error={writeError}
                onDismiss={closePrompt}
              >
                {edgeBlock ? (
                  <NoteBody text={edgeBlock} />
                ) : (
                  <ConfirmBody
                    question={`Remove the ${prompt.edge.kind} relation from “${short(titleOf(tree, prompt.edge.source))}” to “${short(titleOf(tree, prompt.edge.target))}”?`}
                    note="There is no undo."
                    confirmLabel="remove"
                    onCancel={closePrompt}
                    onConfirm={() => {
                      void commit(removeEdgeMutation(prompt.edge)).then((done) => {
                        if (done) closePrompt();
                      });
                    }}
                  />
                )}
              </PromptShell>
            )}
            {!prompt && writeError && (
              <div className="absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded border border-ink-700 bg-ink-900 px-2 py-1 text-[11px] shadow-lg">
                <span style={{ color: 'var(--color-danger)' }}>{writeError}</span>
                <button
                  type="button"
                  onClick={() => setWriteError(null)}
                  className="ml-2 text-ink-400 hover:text-ink-50"
                >
                  ✕
                </button>
              </div>
            )}
          </div>
        </SpotlightContext.Provider>
        </DropTargetContext.Provider>
      </ConnectingContext.Provider>
    </CanvasActionsContext.Provider>
  );
}

/** Node titles are a sentence; a menu label is not. */
function short(title: string): string {
  return title.length > 28 ? `${title.slice(0, 27)}…` : title;
}

function titleOf(tree: GraphTree, id: string): string {
  return tree.byId.get(id)?.fm.title ?? id;
}
