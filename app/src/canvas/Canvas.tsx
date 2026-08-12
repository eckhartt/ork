import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useReactFlow,
  type Edge,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useOrk } from '../data/connection.js';
import { ROOT } from '../data/graph.js';
import { CanvasActionsContext, type CanvasActions } from './actions.js';
import { buildElkGraph, gapFill } from './autoLayout.js';
import {
  composeEdges,
  composeNodes,
  effectivePositions,
  samePositions,
  sizesOf,
  withContainerSizes,
  type ComposedEdge,
  type OrkFlowNode,
} from './compose.js';
import { computeLayout } from './elkClient.js';
import { expandTo, type XY } from './geometry.js';
import {
  TREE_CANVAS_ID,
  absolutePositions,
  layoutGeneration,
  migrateLegacyLayouts,
  mergePositions,
  positionsFromLayout,
  sanitizeLayout,
  type LegacyLayoutFile,
  type TreeLayout,
} from './layout.js';
import { FloatingEdge } from './FloatingEdge.js';
import { GroupCard, NodeCard } from './NodeCard.js';
import {
  ancestorsOf,
  buildTree,
  descendantStatusCounts,
  isContainer,
  resolveVisibility,
  subtreeIds,
  type GraphTree,
} from './tree.js';

// Module scope: xyflow remounts every node if this object identity changes.
const nodeTypes: NodeTypes = { ork: NodeCard, orkGroup: GroupCard };
const edgeTypes = { floating: FloatingEdge };

// Static edge styling only — the spike's second finding: dash-offset
// animation repaints the world in WKWebView. Relation kinds are colors.
const EDGE_STYLE: Record<string, { stroke: string; strokeWidth: number; dash?: string }> = {
  relates: { stroke: 'oklch(0.5 0.02 260)', strokeWidth: 1 },
  implements: { stroke: 'oklch(0.65 0.14 250)', strokeWidth: 1.5 },
  supersedes: { stroke: 'oklch(0.62 0.15 320)', strokeWidth: 1.5, dash: '6 3' },
  blocks: { stroke: 'oklch(0.6 0.19 25)', strokeWidth: 2 },
};

/** A relation that ends inside something collapsed: same colour, dashed, counted. */
const LIFTED_DASH = '2 5';
const DIMMED_EDGE_OPACITY = 0.15;

const LAYOUT_IDLE_MS = 4000;
/** How much canvas a focus move keeps in shot around a small target. */
const FOCUS_MIN_VIEW = { width: 900, height: 620 };

export interface CanvasProps {
  focusId: string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onDrillIn: (id: string) => void;
}

function onFlowError(code: string, message: string): void {
  const root = document.querySelector('.react-flow') as HTMLElement | null;
  const box = root ? `${root.offsetWidth}x${root.offsetHeight}` : 'no container';
  console.warn(`ork: reactflow ${code} — ${message} (container ${box})`);
}

export function Canvas(props: CanvasProps) {
  // The provider outlives every focus change: focus is a camera move on one
  // persistent canvas now, so nothing here remounts and the viewport survives.
  return (
    <ReactFlowProvider>
      <CanvasBody {...props} />
    </ReactFlowProvider>
  );
}

/** Probe the old per-focus layout files. There is no list op, but the graph
 *  names every canvas that could have one: a parent id, or ROOT. */
async function readLegacyLayouts(
  read: (canvasId: string) => Promise<unknown>,
  canvasIds: string[],
): Promise<LegacyLayoutFile[]> {
  const out: LegacyLayoutFile[] = [];
  for (let i = 0; i < canvasIds.length; i += 8) {
    const batch = canvasIds.slice(i, i + 8);
    const layouts = await Promise.all(
      batch.map((canvasId) =>
        read(canvasId)
          .then((raw) => sanitizeLayout(raw))
          .catch(() => null),
      ),
    );
    batch.forEach((canvasId, index) => out.push({ canvasId, layout: layouts[index]! }));
  }
  return out;
}

function CanvasBody({ focusId, selectedId, onSelect, onDrillIn }: CanvasProps) {
  const { snapshot, rpc, rpcOnUnload } = useOrk();
  const { fitBounds, fitView } = useReactFlow();

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [isolate, setIsolate] = useState(false);
  /**
   * Placed means someone meant it: read from the layout file, dragged there, or
   * put there by an explicit auto-arrange. This is the only thing ever written.
   */
  const [placed, setPlaced] = useState<ReadonlyMap<string, XY>>(() => new Map());
  /**
   * Where auto-layout currently flows the nodes nobody has placed. Recomputed
   * per load, never committed: auto-placement is not user intent, and storing
   * what the graph can compute is churn that carries no information. It also
   * means these regions re-flow as the graph grows, until someone pins them.
   */
  const [auto, setAuto] = useState<ReadonlyMap<string, XY>>(() => new Map());
  const [layoutReady, setLayoutReady] = useState(false);
  const [nodes, setNodes] = useState<OrkFlowNode[]>([]);

  // The provider hands out a new `rpc` on every graph broadcast. Nothing here
  // may depend on its identity: a callback that did would tear down and rerun
  // its effect — including the unmount flush — on every keystroke elsewhere.
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);

  const tree = useMemo<GraphTree>(
    () => buildTree(snapshot ?? { nodes: [], problems: [] }),
    [snapshot],
  );
  const { visible, representative } = useMemo(
    () => resolveVisibility(tree, collapsed),
    [tree, collapsed],
  );
  const counts = useMemo(() => descendantStatusCounts(tree), [tree]);
  const edges = useMemo<ComposedEdge[]>(
    () => composeEdges(snapshot ?? { nodes: [], problems: [] }, representative),
    [snapshot, representative],
  );
  const dimmed = useMemo<ReadonlySet<string>>(() => {
    if (!isolate || focusId === ROOT) return new Set<string>();
    const inFocus = subtreeIds(tree, focusId);
    return new Set([...visible].filter((id) => !inFocus.has(id)));
  }, [isolate, focusId, tree, visible]);

  // Callbacks below run outside React's data flow (timers, unload, worker
  // replies), so what they need is mirrored here rather than closed over.
  // Mirrored after commit, not during render, so a render React throws away
  // cannot leave these pointing at state that never existed.
  const view = useRef({ tree, visible, collapsed, edges, placed });
  const nodesRef = useRef<OrkFlowNode[]>(nodes);
  useEffect(() => {
    view.current = { tree, visible, collapsed, edges, placed };
    nodesRef.current = nodes;
  });

  const elkGraph = useCallback(() => {
    const { tree: t, visible: v, collapsed: c, edges: e } = view.current;
    return buildElkGraph({ tree: t, visible: v, collapsed: c, edges: e });
  }, []);

  // ── layout persistence ──────────────────────────────────────────────
  // Spatial arrangement is user intent and must survive reinstalls, but its
  // churn must not pollute semantic diffs — write on idle or canvas close.

  const layoutRef = useRef<TreeLayout | null>(null);
  const pendingRef = useRef(new Map<string, XY>());
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushLayout = useCallback((onUnload = false) => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (pendingRef.current.size === 0) return;
    // Merge, never replace: a wholesale write would drop the position of every
    // node inside a collapsed subtree, plus sizes and any hand-authored field.
    const merged = mergePositions(layoutRef.current, pendingRef.current);
    pendingRef.current = new Map();
    layoutRef.current = merged;
    if (onUnload) rpcOnUnload('writeLayout', [TREE_CANVAS_ID, merged]);
    else void rpcRef.current('writeLayout', [TREE_CANVAS_ID, merged]).catch(() => {});
  }, [rpcOnUnload]);

  const scheduleFlush = useCallback(() => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(() => flushLayout(), LAYOUT_IDLE_MS);
  }, [flushLayout]);

  useEffect(() => () => flushLayout(), [flushLayout]);
  useEffect(() => {
    // A dying document cannot await a fetch; this path goes out on a beacon.
    const onUnload = () => flushLayout(true);
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [flushLayout]);

  const commit = useCallback(
    (positions: Iterable<[string, XY]>) => {
      const entries = [...positions];
      if (entries.length === 0) return;
      setPlaced((previous) => new Map([...previous, ...entries]));
      for (const [id, p] of entries) pendingRef.current.set(id, p);
      scheduleFlush();
    },
    [scheduleFlush],
  );

  // ── load, migrating the old per-focus files once ─────────────────────

  const bootedRef = useRef(false);
  useEffect(() => {
    if (bootedRef.current || !snapshot) return;
    // Deliberately not cancelled on cleanup: StrictMode tears this effect down
    // and re-runs it on the same instance, and the re-run bails on the guard —
    // cancelling the first attempt would mean the layout never loads at all.
    bootedRef.current = true;
    void (async () => {
      const read = (canvasId: string) => rpcRef.current<unknown>('readLayout', [canvasId]);
      let layout = await read(TREE_CANVAS_ID)
        .then((raw) => sanitizeLayout(raw))
        .catch(() => null);

      if (layoutGeneration(layout) === 'unmigrated') {
        // First run on the single-tree model. The old files are already
        // parent-local, so folding them in preserves each arrangement exactly;
        // they are left on disk, so this stays reversible.
        const legacy = await readLegacyLayouts(read, [...view.current.tree.childrenOf.keys()]);
        const migrated = migrateLegacyLayouts(view.current.tree, legacy);
        if (Object.keys(migrated.nodes ?? {}).length > 0) {
          layout = migrated;
          void rpcRef.current('writeLayout', [TREE_CANVAS_ID, migrated]).catch(() => {});
        }
      }
      layoutRef.current = layout;
      setPlaced(positionsFromLayout(layout));
      setLayoutReady(true);
    })();
  }, [snapshot]);

  // ── auto-layout: fill gaps, never move a placed node ─────────────────

  const runningRef = useRef(false);
  const settledRef = useRef(false);
  /** The focus the camera is currently framing; cleared to ask for a re-frame. */
  const cameraRef = useRef<string | null>(null);
  useEffect(() => {
    if (!layoutReady || runningRef.current) return;
    if (![...visible].some((id) => !placed.has(id) && !auto.has(id))) return;
    runningRef.current = true;
    const { tree: t, visible: v } = view.current;
    void computeLayout(elkGraph())
      .then((laid) => {
        const filled = gapFill({
          tree: t,
          visible: v,
          stored: view.current.placed,
          auto: laid,
          sizes: sizesOf(nodesRef.current),
        });
        // Keeping the old map when nothing moved matters: a fresh map with the
        // same contents would re-trigger this effect, and a run that could not
        // place everything would then loop.
        setAuto((previous) => (samePositions(previous, filled) ? previous : filled));
        // The opening shot was framed around a graph that had not been laid
        // out yet. Re-frame once, when it settles — and only once, so a node
        // created later never yanks the camera out from under anyone.
        if (!settledRef.current) {
          settledRef.current = true;
          cameraRef.current = null;
        }
      })
      // Nothing goes unplaced if this fails — the fallback pack still positions
      // every node — but a silent failure here is a long afternoon later.
      .catch((err: unknown) => console.warn('ork: auto-layout failed', err))
      .finally(() => {
        runningRef.current = false;
      });
  }, [layoutReady, visible, placed, auto, elkGraph]);

  /**
   * The one sanctioned bulk write: an explicit request to rewrite the
   * arrangement, so its result becomes placed — including for nodes a human
   * had dragged, which nothing else is allowed to move.
   */
  const autoArrange = useCallback(() => {
    void computeLayout(elkGraph())
      .then((laid) => {
        setAuto(new Map());
        commit(laid);
      })
      .catch((err: unknown) => console.warn('ork: auto-arrange failed', err));
  }, [commit, elkGraph]);

  // ── the flow arrays ──────────────────────────────────────────────────

  const draggingRef = useRef(new Set<string>());
  useEffect(() => {
    setNodes((previous) => {
      const positions = effectivePositions(tree, visible, collapsed, placed, auto);
      // A graph broadcast mid-drag must not yank the node from under the cursor.
      for (const node of previous) {
        if (draggingRef.current.has(node.id)) positions.set(node.id, node.position);
      }
      return composeNodes({ tree, visible, collapsed, counts, positions, selectedId, dimmed });
    });
  }, [tree, visible, collapsed, counts, placed, auto, selectedId, dimmed]);

  const flowEdges = useMemo<Edge[]>(
    () =>
      edges.map((edge) => {
        const style = EDGE_STYLE[edge.kind] ?? EDGE_STYLE.relates!;
        const faded = dimmed.has(edge.source) || dimmed.has(edge.target);
        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          type: 'floating' as const,
          data: { label: edge.count > 1 ? `${edge.kind} ×${edge.count}` : edge.kind },
          style: {
            stroke: style.stroke,
            strokeWidth: style.strokeWidth,
            strokeDasharray: edge.lifted ? LIFTED_DASH : style.dash,
            opacity: faded ? DIMMED_EDGE_OPACITY : 1,
          },
        };
      }),
    [edges, dimmed],
  );

  const onNodesChange = useCallback((changes: NodeChange<OrkFlowNode>[]) => {
    setNodes((current) => withContainerSizes(applyNodeChanges(changes, current)));
  }, []);

  const onDragStop = useCallback(
    (_event: unknown, _node: OrkFlowNode, dragged: OrkFlowNode[]) => {
      for (const node of dragged) draggingRef.current.delete(node.id);
      // Only what was actually dragged is committed — never a sweep of every
      // on-screen node, which would bake computed positions in as user intent.
      commit(dragged.map((node) => [node.id, node.position] as [string, XY]));
    },
    [commit],
  );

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

  useEffect(() => {
    if (nodes.length === 0 || cameraRef.current === focusId) return;
    if (focusId !== ROOT && !visible.has(focusId)) return;
    if (focusId === ROOT) {
      cameraRef.current = focusId;
      void fitView({ padding: 0.12, duration: 0 });
      return;
    }
    // xyflow keeps the nesting internally; framing needs it in screen space.
    const at = absolutePositions(tree, new Map(nodes.map((n) => [n.id, n.position]))).get(focusId);
    const size = sizesOf(nodes).get(focusId);
    // Only mark the camera done once it has actually moved, so a frame where
    // the node is not measurable yet is retried rather than skipped.
    if (!at || !size) return;
    cameraRef.current = focusId;
    fitBounds(expandTo({ ...at, ...size }, FOCUS_MIN_VIEW.width, FOCUS_MIN_VIEW.height), {
      duration: 0,
    });
  }, [focusId, nodes, visible, tree, fitBounds, fitView]);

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

  const collapseAll = useCallback(() => {
    const { tree: t } = view.current;
    setCollapsed(new Set(t.ordered.map((n) => n.fm.id).filter((id) => isContainer(t, id))));
  }, []);

  return (
    <CanvasActionsContext.Provider value={actions}>
      <ReactFlow
        nodes={nodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={(_event, node) => draggingRef.current.add(node.id)}
        onNodeDragStop={onDragStop}
        onNodeClick={(_, node) => onSelect(node.id)}
        onNodeDoubleClick={(_, node) => onDrillIn(node.id)}
        onPaneClick={() => onSelect(null)}
        onError={onFlowError}
        fitView
        minZoom={0.05}
        maxZoom={2}
        onlyRenderVisibleElements
        proOptions={{ hideAttribution: false }}
        colorMode="dark"
      >
        <Panel position="top-left" className="flex gap-1 text-[11px]">
          <ToolbarButton onClick={collapseAll}>collapse all</ToolbarButton>
          <ToolbarButton onClick={() => setCollapsed(new Set())}>expand all</ToolbarButton>
          <ToolbarButton onClick={() => setIsolate((on) => !on)} active={isolate}>
            isolate
          </ToolbarButton>
          <ToolbarButton onClick={autoArrange}>auto-arrange</ToolbarButton>
        </Panel>
        <Background gap={24} size={1} color="oklch(0.28 0.012 260)" />
        <MiniMap pannable zoomable className="!bg-ink-900" nodeColor="#3a3f4d" maskColor="rgba(10,12,18,0.7)" />
      </ReactFlow>
    </CanvasActionsContext.Provider>
  );
}

function ToolbarButton({
  onClick,
  active,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  children: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded border border-ink-800 px-2 py-1 text-ink-400 hover:text-ink-50"
      style={{
        background: active ? 'var(--color-ink-800)' : 'var(--color-ink-900)',
        color: active ? 'var(--color-ink-50)' : undefined,
      }}
    >
      {children}
    </button>
  );
}
