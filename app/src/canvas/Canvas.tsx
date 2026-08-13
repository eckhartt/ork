import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  MiniMap,
  Panel,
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
import type { NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { ROOT } from '../data/graph.js';
import {
  CanvasActionsContext,
  ConnectingContext,
  DropTargetContext,
  type CanvasActions,
} from './actions.js';
import { buildElkGraph } from './autoLayout.js';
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
  NO_FILTER,
  hiddenDescendantCounts,
  hiddenRelationCounts,
  projectTree,
  type FilterState,
} from './filter.js';
import { FilterBar } from './FilterBar.js';
import { boundsOf, expandTo, type XY } from './geometry.js';
import { FloatingEdge } from './FloatingEdge.js';
import { GroupCard, NodeCard } from './NodeCard.js';
import {
  ConfirmBody,
  CreateBody,
  EdgeKindBody,
  MenuBody,
  NoteBody,
  PromptShell,
  type EdgeKind,
  type MenuItem,
} from './Prompts.js';
import {
  ancestorsOf,
  buildTree,
  descendantStatusCounts,
  isContainer,
  resolveVisibility,
  subtreeIds,
  type GraphTree,
} from './tree.js';
import { buildTreeElkGraph, treeEdgesOf, type TreeEdge } from './treeLayout.js';
import { useCanvasView } from './useCanvasView.js';
import { ViewBar } from './ViewBar.js';
import { DEFAULT_VIEW, type CanvasView } from './viewMode.js';
import {
  boxesOf,
  connectMutation,
  createMutation,
  creatableTypes,
  dropMutation,
  edgeKinds,
  edgeRemovalBlock,
  filterableTypes,
  isDeliberateDrag,
  nodeAt,
  removeEdgeMutation,
  reparentMutation,
  type Mutation,
  type NodeBox,
} from './writer.js';
import { chipsBySnapshot } from './wayfinder.js';

// Module scope: xyflow remounts every node if these object identities change.
const nodeTypes: NodeTypes = { ork: NodeCard, orkGroup: GroupCard };
const edgeTypes: EdgeTypes = { floating: FloatingEdge };

// Static edge styling only — the spike's second finding: dash-offset
// animation repaints the world in WKWebView. Relation kinds are colors.
const EDGE_STYLE: Record<string, { stroke: string; strokeWidth: number; dash?: string }> = {
  relates: { stroke: 'oklch(0.5 0.02 260)', strokeWidth: 1 },
  implements: { stroke: 'oklch(0.65 0.14 250)', strokeWidth: 1.5 },
  supersedes: { stroke: 'oklch(0.62 0.15 320)', strokeWidth: 1.5, dash: '6 3' },
  blocks: { stroke: 'oklch(0.6 0.19 25)', strokeWidth: 2 },
};

/**
 * A relation that ends inside something collapsed: same colour, dashed, counted.
 *
 * Denser than it looks like it needs to be, on purpose. The anchor sits exactly
 * on the node outline — measured, not assumed — but a dash pattern can put its
 * gap at the very end of the path, and a 5px gap zoomed 4x reads as an edge
 * stopping 20px short in mid-air. More on than off keeps the ending legible.
 */
const LIFTED_DASH = '4 3';

/**
 * The tree skeleton: containment, drawn as a line.
 *
 * Ink rather than one of the kind colours above, because it is not a relation
 * and must not be read as one. It is also the one thing on a tree canvas that
 * never changes strength — the relations move around it.
 */
const TREE_EDGE_STYLE = { stroke: 'oklch(0.5 0.015 260)', strokeWidth: 1.5 } as const;

/**
 * How much of a relation is left when nothing is asking about it.
 *
 * Tree mode draws every relation all the time, which is the honest thing to do
 * and would be unreadable at full strength: on a real map the relations
 * outnumber the tree edges and cross it everywhere. Muted, they read as texture
 * — you can see that this part of the map is tangled and that part is not —
 * and the node under the pointer brings its own back to full.
 *
 * Low enough to sit under the skeleton, high enough to survive being zoomed
 * out. An opacity swap and nothing else: no transition, no animation.
 */
const RELATION_MUTED = 0.22;

/** Nested mode has no structure edges. One shared empty array, so the memo holds. */
const NO_TREE_EDGES: readonly TreeEdge[] = [];

/**
 * A burst of CLI writes arrives as a burst of graph broadcasts. Laying out on
 * each one would queue work the next one invalidates, so relayout waits for the
 * burst to stop. Short enough to feel immediate on a single edit.
 */
const RELAYOUT_DEBOUNCE_MS = 120;

/** How much canvas a focus move keeps in shot around a small target. */
const FOCUS_MIN_VIEW = { width: 900, height: 620 };

function onFlowError(code: string, message: string): void {
  const root = document.querySelector('.react-flow') as HTMLElement | null;
  const box = root ? `${root.offsetWidth}x${root.offsetHeight}` : 'no container';
  console.warn(`ork: reactflow ${code} — ${message} (container ${box})`);
}

export interface CanvasProps {
  focusId: string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onDrillIn: (id: string) => void;
}

/**
 * A question the canvas is asking at the point of the gesture. One at a time —
 * every gesture that opens one replaces whatever was open.
 */
type Prompt =
  | { kind: 'menu'; at: XY; items: MenuItem[] }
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
function CanvasBody({ focusId, selectedId, onSelect, onDrillIn }: CanvasProps) {
  const { snapshot, info, rpc } = useOrk();
  const { fitBounds, screenToFlowPosition } = useReactFlow();

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  /** Status, type and text. The focus root is not stored here — see below. */
  const [predicates, setPredicates] = useState<FilterState>(NO_FILTER);
  /**
   * Whether the focused node is the whole canvas or just where the camera is
   * pointed. This is the entire difference between drill-in and focus, and it
   * is why there are two concepts here rather than three: `focusId` says where
   * you are — it is the route, the breadcrumb and the camera target — and this
   * says whether anything outside it exists. Isolate-by-dimming was the same
   * idea done with opacity, which kept the noise on screen *and* in the layout;
   * absence is what the ruling asks for and it reflows as well.
   */
  const [subtree, setSubtree] = useState(false);
  /**
   * How this canvas is drawn. The one piece of canvas state that is not
   * workspace state: it lives in `layout/` on the data branch, because how you
   * like to look at a map is a fact about the map.
   */
  const [canvasView, setCanvasView] = useCanvasView();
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

  const tree = useMemo<GraphTree>(
    () => buildTree(snapshot ?? { nodes: [], problems: [] }),
    [snapshot],
  );

  /**
   * The filter, assembled rather than stored: the focus root is `focusId` when
   * subtree mode is on, so navigating the breadcrumb while focused re-roots to
   * wherever you navigated instead of leaving a second, stale idea of "here".
   */
  const filter = useMemo<FilterState>(
    () => ({ ...predicates, root: subtree ? focusId : ROOT }),
    [predicates, subtree, focusId],
  );

  /**
   * The whole point of the projection: everything downstream — visibility,
   * composition, the ELK input — runs on a smaller *graph*, not on the real one
   * with things marked hidden. Filtering therefore changes what is laid out and
   * nothing about how, and the layout engine never learns filters exist.
   */
  const projection = useMemo(() => projectTree(tree, filter), [tree, filter]);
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
    canvasView,
  });
  useEffect(() => {
    view.current = { tree, viewTree, visible, collapsed, edges, hiddenRelations, chips, canvasView };
  });

  // ── layout ───────────────────────────────────────────────────────────

  const runningRef = useRef(false);
  const staleRef = useRef(false);
  const settledRef = useRef(false);
  /** The focus the camera is currently framing; cleared to ask for a re-frame. */
  const cameraRef = useRef<string | null>(null);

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
          })
        : buildElkGraph({
            tree: t,
            visible: v,
            collapsed: c,
            edges: e,
            hiddenRelations: h,
            chips: m,
          }),
    )
      .then((placed) => {
        setLaid({ view: w, positions: placed });
        if (!settledRef.current) {
          // The opening shot was framed before anything had been laid out.
          settledRef.current = true;
          cameraRef.current = null;
        }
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
  }, [viewTree, visible, collapsed, edges, chips, canvasView, relayout]);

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
  ]);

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

  const flowEdges = useMemo<Edge[]>(() => {
    // Structure first, so the relations drawn after it land on top of it.
    const out: Edge[] = structure.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'floating' as const,
      style: TREE_EDGE_STYLE,
    }));
    for (const edge of edges) {
      const style = EDGE_STYLE[edge.kind] ?? EDGE_STYLE.relates!;
      const picked = edge.id === pickedEdge;
      // Always full strength in nested mode. In tree mode, only for the
      // relations of whatever is being pointed at or is selected — with
      // nothing chosen, the whole overlay rests muted.
      const strong = !overlay || edge.source === emphasised || edge.target === emphasised;
      out.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: 'floating' as const,
        // The label goes with the strength. A kind name over every relation on
        // a muted overlay is a second drawing competing with the first, and the
        // colour already says which kind it is.
        data: strong ? { label: edge.count > 1 ? `${edge.kind} ×${edge.count}` : edge.kind } : {},
        style: {
          stroke: style.stroke,
          strokeWidth: picked ? style.strokeWidth + 2 : style.strokeWidth,
          strokeDasharray: edge.lifted ? LIFTED_DASH : style.dash,
          ...(strong ? {} : { opacity: RELATION_MUTED }),
        },
      });
    }
    return out;
  }, [edges, structure, pickedEdge, overlay, emphasised]);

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

  // ── focus is a camera move ───────────────────────────────────────────

  useEffect(() => {
    // Focusing something inside a collapsed group opens the way to it.
    if (focusId === ROOT || visible.has(focusId) || !tree.byId.has(focusId)) return;
    const shut = ancestorsOf(tree, focusId).filter((id) => collapsed.has(id));
    if (shut.length === 0) return;
    setCollapsed((previous) => {
      const next = new Set(previous);
      for (const id of shut) next.delete(id);
      return next;
    });
  }, [focusId, tree, visible, collapsed]);

  /**
   * Navigating home is leaving the subtree, so the mode goes with it. Without
   * this it would sit armed and invisible — the chip has nothing to name at the
   * root — and the next drill-in would re-root the canvas out of nowhere.
   */
  useEffect(() => {
    if (subtree && focusId === ROOT) setSubtree(false);
  }, [subtree, focusId]);

  /**
   * A filter reflows the whole canvas, and the camera was framing the old one —
   * narrow to three nodes and they can easily be off screen entirely. Clearing
   * the latch asks the effect below for a fresh frame once the layout lands.
   */
  useEffect(() => {
    cameraRef.current = null;
  }, [filter]);

  /**
   * A mode switch redraws the whole canvas at a different scale and shape, and
   * the camera was framing the old one — a tree of the same graph is several
   * times wider than the nested drawing of it, so the old viewport can easily
   * be looking at empty space. Latched on the view the *positions* were
   * computed for, not the one that was asked for, so the re-frame happens once
   * the new picture is actually there.
   */
  useEffect(() => {
    cameraRef.current = null;
    setHovered(null);
  }, [laid.view]);

  useEffect(() => {
    if (nodes.length === 0 || cameraRef.current === focusId) return;
    if (focusId !== ROOT && !visible.has(focusId)) return;
    // Two ways the drawing can be behind the graph, and the camera must not
    // frame either of them: it latches once it has moved, so a frame taken of
    // a stale picture is the last frame there is.
    //
    // The layout runs a beat behind a filter — what is visible changes on the
    // spot, the positions for it arrive after the debounce and a round trip to
    // the worker — and `nodes` runs a commit behind the layout, because it is
    // composed in an effect. Together they are why clearing a filter used to
    // leave the viewport parked over the corner the filtered view occupied.
    if (nodesFrom !== positions) return;
    for (const id of visible) if (!positions.has(id)) return;
    const absolute = absolutePositionsOf(nodes);
    const sizes = sizesOf(nodes);
    if (focusId === ROOT) {
      // Framed from the canvas's own geometry rather than with `fitView`.
      //
      // `fitView` frames what xyflow has *measured*, and that is a subset of
      // the drawing for two compounding reasons: `onlyRenderVisibleElements`
      // means an off-screen card is never in the DOM to be measured, and these
      // node objects are rebuilt from scratch on every layout, so on the commit
      // that installs them nothing carries a measurement at all. It showed up
      // as switching to tree mode zooming to the limit on one corner of the new
      // drawing — nested mode hid it, because a container node carries its size
      // in `style` and needs no measuring.
      //
      // The estimate below is the same one ELK laid these cards out to and is
      // never smaller than what is drawn, so this frames the whole picture
      // without waiting for a paint.
      const whole = boundsOf(nodes.map((n) => ({ ...absolute.get(n.id)!, ...sizes.get(n.id)! })));
      if (!whole) return;
      cameraRef.current = focusId;
      fitBounds(whole, { padding: 0.12, duration: 0 });
      return;
    }
    const at = absolute.get(focusId);
    const size = sizes.get(focusId);
    // Only mark the camera done once it has actually moved, so a frame where
    // the node is not measurable yet is retried rather than skipped.
    if (!at || !size) return;
    cameraRef.current = focusId;
    fitBounds(expandTo({ ...at, ...size }, FOCUS_MIN_VIEW.width, FOCUS_MIN_VIEW.height), {
      duration: 0,
    });
  }, [focusId, nodes, nodesFrom, visible, positions, fitBounds]);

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
    [],
  );

  /** What is on screen, not what exists: the button sits beside the filter. */
  const collapseAll = useCallback(() => {
    const { viewTree: t } = view.current;
    setCollapsed(new Set(t.ordered.map((n) => n.fm.id).filter((id) => isContainer(t, id))));
  }, []);

  /**
   * Filter and focus are workspace state too — same rules as the collapse set
   * above, and the same reason: none of it is a fact about the graph.
   *
   * The bar hands back one whole `FilterState`; the root in it is not stored,
   * it is turned back into "is subtree mode on", because where you are is
   * already `focusId`'s job.
   */
  const applyFilter = useCallback((next: FilterState) => {
    setPredicates({
      statuses: next.statuses,
      types: next.types,
      needsMe: next.needsMe,
      text: next.text,
      root: ROOT,
    });
    setSubtree(next.root !== ROOT);
  }, []);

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

  const types = useMemo(() => (info ? creatableTypes(info.config) : []), [info]);
  const filterTypes = useMemo(() => (info ? filterableTypes(info.config) : []), [info]);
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
   * double-click drills in, and both are spoken for. What was right-clicked is
   * what a new node goes inside — the pane means top level.
   */
  const openMenu = useCallback(
    (event: { clientX: number; clientY: number; preventDefault: () => void }, target: string | null) => {
      event.preventDefault();
      setWriteError(null);
      const at = { x: event.clientX, y: event.clientY };
      const tree = view.current.tree;
      const inside = target ? tree.byId.get(target) : null;
      // Actions only, no target in the label. The menu opens on what was
      // right-clicked, so naming it again says nothing the gesture has not
      // already said — and a node title is a sentence, which turns a menu of
      // verbs into a menu of paragraphs to read past. The create popover still
      // names it, where it is confirmation rather than a choice.
      const items: MenuItem[] = [
        {
          label: inside ? 'new node inside' : 'new node here',
          onSelect: () => openCreate(at, inside?.fm.id ?? null),
        },
      ];
      // Focus makes this node the whole canvas: it becomes the root, its
      // descendants are the graph, and everything else stops existing rather
      // than fading. It is the strong form of the drill-in that double-click
      // already does, so it moves the same `focusId` — one idea of "here".
      if (inside) {
        items.push({
          label: 'focus',
          onSelect: () => {
            setPrompt(null);
            setSubtree(true);
            onDrillIn(inside.fm.id);
          },
        });
      }
      // The only way out of a group. A drag onto open canvas deliberately does
      // nothing, so detaching has to be chosen by name.
      if (inside && (tree.parentOf.get(inside.fm.id) ?? ROOT) !== ROOT) {
        items.push({
          label: 'move out to the top level',
          onSelect: () => {
            setPrompt(null);
            void commit(reparentMutation(inside.fm.id, null, tree));
          },
        });
      }
      setPrompt({ kind: 'menu', at, items });
    },
    [commit, openCreate, onDrillIn],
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
              onNodeClick={(_, node) => onSelect(node.id)}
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
              onPaneClick={() => onSelect(null)}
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
              <Panel position="top-left">
                <FilterBar
                  state={filter}
                  onChange={applyFilter}
                  types={filterTypes}
                  focusTitle={
                    projection.root === ROOT ? null : titleOf(tree, projection.root)
                  }
                  onUnfocus={() => setSubtree(false)}
                  showing={{ shown: viewTree.ordered.length, total: tree.ordered.length }}
                  onCollapseAll={collapseAll}
                  onExpandAll={() => setCollapsed(new Set())}
                />
              </Panel>
              {/* Opposite corner from the filters, because it is a different
                  kind of control: these two are remembered on the data branch,
                  everything in the filter bar dies with the reload. */}
              <Panel position="top-right">
                <ViewBar view={canvasView} onChange={setCanvasView} />
              </Panel>
              <Background gap={24} size={1} color="oklch(0.28 0.012 260)" />
              <MiniMap pannable zoomable className="!bg-ink-900" nodeColor="#3a3f4d" maskColor="rgba(10,12,18,0.7)" />
            </ReactFlow>

            {prompt?.kind === 'menu' && (
              <PromptShell at={prompt.at} heading="canvas" onDismiss={closePrompt}>
                <MenuBody items={prompt.items} />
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
                <CreateBody
                  types={types}
                  onCancel={closePrompt}
                  onSubmit={(draft) => {
                    void commit(createMutation({ ...draft, parent: prompt.parent })).then((made) => {
                      if (!made) return;
                      closePrompt();
                      // Type and title is all this asked for; the panel is where the
                      // rest of a new node gets written.
                      onSelect(made.fm.id);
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
