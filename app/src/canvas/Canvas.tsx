import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  MiniMap,
  ReactFlow,
  applyNodeChanges,
  type Edge,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { NodeSnapshot } from '@ork/core';
import { useOrk } from '../data/connection.js';
import { childCounts, childrenOf } from '../data/graph.js';
import { NodeCard, type OrkFlowNode } from './NodeCard.js';

// Module scope: xyflow remounts every node if this object identity changes.
const nodeTypes: NodeTypes = { ork: NodeCard };

/** Layout schema cribs JSON Canvas field names (design doc §Data model). */
export interface CanvasLayout {
  nodes?: Record<string, { x: number; y: number; width?: number; height?: number }>;
}

// Static edge styling only — the spike's second finding: dash-offset
// animation repaints the world in WKWebView. Relation kinds are colors.
const EDGE_STYLE: Record<string, { stroke: string; strokeWidth: number; dash?: string }> = {
  relates: { stroke: 'oklch(0.5 0.02 260)', strokeWidth: 1 },
  implements: { stroke: 'oklch(0.65 0.14 250)', strokeWidth: 1.5 },
  supersedes: { stroke: 'oklch(0.62 0.15 320)', strokeWidth: 1.5, dash: '6 3' },
  blocks: { stroke: 'oklch(0.6 0.19 25)', strokeWidth: 2 },
};

function gridPosition(index: number, count: number): { x: number; y: number } {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count * 1.6)));
  return { x: (index % columns) * 300, y: Math.floor(index / columns) * 150 };
}

export interface CanvasProps {
  focusId: string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onDrillIn: (id: string) => void;
}

const LAYOUT_IDLE_MS = 4000;

export function Canvas({ focusId, selectedId, onSelect, onDrillIn }: CanvasProps) {
  const { snapshot, rpc } = useOrk();
  const [layout, setLayout] = useState<CanvasLayout | null>(null);
  const [layoutReady, setLayoutReady] = useState(false);
  const [nodes, setNodes] = useState<OrkFlowNode[]>([]);

  // Coalesced layout persistence: spatial arrangement is user intent and
  // must survive reinstalls, but its churn must not pollute semantic diffs —
  // write on idle or canvas close, never per drag.
  const pendingRef = useRef<Record<string, { x: number; y: number }> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushLayout = useCallback(() => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    const positions = pendingRef.current;
    if (!positions) return;
    pendingRef.current = null;
    const data: CanvasLayout = {
      nodes: Object.fromEntries(
        Object.entries(positions).map(([id, p]) => [id, { x: Math.round(p.x), y: Math.round(p.y) }]),
      ),
    };
    void rpc('writeLayout', [focusId, data]).catch(() => {});
  }, [focusId, rpc]);

  useEffect(() => {
    return flushLayout; // canvas close / focus change flushes
  }, [flushLayout]);
  useEffect(() => {
    const onUnload = () => flushLayout();
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [flushLayout]);

  useEffect(() => {
    setLayoutReady(false);
    let cancelled = false;
    rpc<CanvasLayout | null>('readLayout', [focusId])
      .then((data) => {
        if (cancelled) return;
        setLayout(data);
        setLayoutReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setLayout(null);
        setLayoutReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [focusId, rpc]);

  const children = useMemo(
    () => (snapshot ? childrenOf(snapshot, focusId) : []),
    [snapshot, focusId],
  );
  const counts = useMemo(() => (snapshot ? childCounts(snapshot) : new Map()), [snapshot]);

  // Rebuild flow nodes when graph/layout change, preserving in-session drags.
  useEffect(() => {
    if (!layoutReady) return;
    setNodes((previous) => {
      const dragged = new Map(previous.map((n) => [n.id, n.position]));
      return children.map((snap: NodeSnapshot, index) => ({
        id: snap.fm.id,
        type: 'ork' as const,
        position:
          dragged.get(snap.fm.id) ??
          layout?.nodes?.[snap.fm.id] ??
          gridPosition(index, children.length),
        data: { snap, childCount: counts.get(snap.fm.id) ?? 0 },
        selected: snap.fm.id === selectedId,
      }));
    });
  }, [children, counts, layout, layoutReady, selectedId]);

  const edges = useMemo<Edge[]>(() => {
    const visible = new Set(children.map((n) => n.fm.id));
    const out: Edge[] = [];
    for (const node of children) {
      for (const edge of node.fm.edges ?? []) {
        if (!visible.has(edge.to)) continue;
        const style = EDGE_STYLE[edge.type] ?? EDGE_STYLE.relates!;
        out.push({
          id: `${node.fm.id}:${edge.type}:${edge.to}`,
          source: node.fm.id,
          target: edge.to,
          label: edge.type,
          labelStyle: { fill: 'var(--color-ink-400)', fontSize: 9 },
          labelBgStyle: { fill: 'var(--color-ink-950)' },
          style: {
            stroke: style.stroke,
            strokeWidth: style.strokeWidth,
            strokeDasharray: style.dash,
          },
        });
      }
    }
    return out;
  }, [children]);

  const onNodesChange = useCallback(
    (changes: NodeChange<OrkFlowNode>[]) => {
      setNodes((current) => {
        const next = applyNodeChanges(changes, current);
        if (changes.some((c) => c.type === 'position' && c.dragging === false)) {
          pendingRef.current = Object.fromEntries(next.map((n) => [n.id, n.position]));
          if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
          idleTimerRef.current = setTimeout(flushLayout, LAYOUT_IDLE_MS);
        }
        return next;
      });
    },
    [flushLayout],
  );

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onNodeClick={(_, node) => onSelect(node.id)}
      onNodeDoubleClick={(_, node) => onDrillIn(node.id)}
      onPaneClick={() => onSelect(null)}
      fitView
      minZoom={0.15}
      maxZoom={2}
      onlyRenderVisibleElements
      proOptions={{ hideAttribution: false }}
      colorMode="dark"
      key={focusId /* refit the viewport per drill-in */}
    >
      <Background gap={24} size={1} color="oklch(0.28 0.012 260)" />
      <MiniMap pannable zoomable className="!bg-ink-900" nodeColor="#3a3f4d" maskColor="rgba(10,12,18,0.7)" />
    </ReactFlow>
  );
}
