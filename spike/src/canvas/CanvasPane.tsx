import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { generateGraph, type SpikeNode } from "./graph";
import { FrameRecorder } from "../fps";

const COUNTS = [100, 250, 400, 800, 1500];

const SpikeNodeCard = memo(({ data }: NodeProps<SpikeNode>) => (
  <div className={`spike-node kind-${data.kind}`}>
    <Handle type="target" position={Position.Top} />
    <span className="kind">{data.kind}</span>
    {data.title}
    <Handle type="source" position={Position.Bottom} />
  </div>
));

const nodeTypes = { spike: SpikeNodeCard };

const KIND_COLORS: Record<string, string> = {
  feature: "#4f8ef7",
  doc: "#9aa5b1",
  research: "#b07ce8",
  session: "#58c08b",
  group: "#6b7280",
  decision: "#e8b34f",
};

function CanvasInner({ active }: { active: boolean }) {
  const [count, setCount] = useState(400);
  const graph = useMemo(() => generateGraph(count), [count]);
  const [nodes, setNodes, onNodesChange] = useNodesState(graph.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(graph.edges);
  const [minimap, setMinimap] = useState(true);
  const [cullHidden, setCullHidden] = useState(false);
  const [animEdges, setAnimEdges] = useState(true);
  const [stress, setStress] = useState<"" | "sweep" | "jiggle">("");
  const [results, setResults] = useState<string[]>([]);
  const rf = useReactFlow();
  const stressRef = useRef(false);
  const needsFit = useRef(true);
  const [domCounts, setDomCounts] = useState({ nodes: 0, edges: 0 });

  // What actually made it into the DOM — the number culling is supposed to
  // shrink. If this doesn't drop when "cull offscreen" is on and most of the
  // graph is out of view, culling isn't engaging at all.
  useEffect(() => {
    const t = window.setInterval(() => {
      setDomCounts({
        nodes: document.querySelectorAll(".react-flow__node").length,
        edges: document.querySelectorAll(".react-flow__edge").length,
      });
    }, 500);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    setNodes(graph.nodes);
    needsFit.current = true;
  }, [graph, setNodes]);

  // Separate effect so toggling edge animation doesn't refit the viewport.
  // Animated edges run a perpetual dash-offset animation, which forces the
  // edge SVG to repaint every frame even when nothing else changes — the
  // prime suspect for idle fps collapse in WKWebView.
  useEffect(() => {
    setEdges(
      animEdges
        ? graph.edges
        : graph.edges.map((e) => ({ ...e, animated: false })),
    );
  }, [graph, animEdges, setEdges]);

  // The pane mounts display:none (terminal tab is the default), so fitView
  // against a zero-size container computes garbage. Fit only once the pane is
  // actually visible and laid out.
  useEffect(() => {
    if (!active || !needsFit.current) return;
    const t = window.setTimeout(() => {
      rf.fitView({ padding: 0.05 });
      needsFit.current = false;
    }, 60);
    return () => clearTimeout(t);
  }, [active, graph, rf]);

  const finish = (label: string, rec: FrameRecorder) => {
    stressRef.current = false;
    setStress("");
    const s = rec.summary();
    setResults((r) => [
      `${count} nodes / ${graph.edges.length} edges · ${label} · avg ${s.avgFps} fps · worst ${s.worstMs} ms (${s.frames} frames)`,
      ...r,
    ]);
  };

  // 10 s of continuous pan+zoom: the transform-only path, the motion a human
  // makes constantly on a canvas. Should be the cheap case.
  const sweep = () => {
    if (stressRef.current) return;
    stressRef.current = true;
    setStress("sweep");
    const rec = new FrameRecorder();
    const base = rf.getViewport();
    const start = performance.now();
    const loop = (now: number) => {
      if (!stressRef.current) return;
      const t = (now - start) / 1000;
      if (t > 10) {
        rf.setViewport(base);
        finish("pan/zoom sweep 10s", rec);
        return;
      }
      rec.sample(now);
      rf.setViewport({
        x: base.x + 500 * Math.sin(t * 0.9),
        y: base.y + 320 * Math.cos(t * 0.7),
        zoom: Math.max(0.05, base.zoom * (1 + 0.6 * Math.sin(t * 1.3))),
      });
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  };

  // 5 s of position updates on 10% of nodes every frame: the React
  // reconciliation path, the worst case (live layout changes, multi-drag).
  const jiggle = () => {
    if (stressRef.current) return;
    stressRef.current = true;
    setStress("jiggle");
    const rec = new FrameRecorder();
    const start = performance.now();
    const loop = (now: number) => {
      if (!stressRef.current) return;
      const t = (now - start) / 1000;
      if (t > 5) {
        setNodes(graph.nodes); // restore original positions
        finish("jiggle 10% of nodes 5s", rec);
        return;
      }
      rec.sample(now);
      setNodes((nds) =>
        nds.map((n, i) =>
          i % 10 === 0
            ? {
                ...n,
                position: {
                  x: n.position.x + Math.sin(t * 8 + i) * 4,
                  y: n.position.y + Math.cos(t * 7 + i) * 4,
                },
              }
            : n,
        ),
      );
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  };

  return (
    <>
      <div className="pane-controls">
        <span className="badge">xyflow</span>
        <select
          value={count}
          disabled={stress !== ""}
          onChange={(ev) => setCount(Number(ev.target.value))}
        >
          {COUNTS.map((c) => (
            <option key={c} value={c}>
              {c} nodes
            </option>
          ))}
        </select>
        <button className="primary" disabled={stress !== ""} onClick={sweep}>
          {stress === "sweep" ? "sweeping…" : "pan/zoom sweep"}
        </button>
        <button className="primary" disabled={stress !== ""} onClick={jiggle}>
          {stress === "jiggle" ? "jiggling…" : "jiggle nodes"}
        </button>
        <label>
          <input
            type="checkbox"
            checked={minimap}
            onChange={(ev) => setMinimap(ev.target.checked)}
          />
          minimap
        </label>
        <label>
          <input
            type="checkbox"
            checked={cullHidden}
            onChange={(ev) => setCullHidden(ev.target.checked)}
          />
          cull offscreen
        </label>
        <label>
          <input
            type="checkbox"
            checked={animEdges}
            onChange={(ev) => setAnimEdges(ev.target.checked)}
          />
          animated edges
        </label>
      </div>
      <div className="stat-row">
        <span>
          <b>{nodes.length}</b> nodes
        </span>
        <span>
          <b>{edges.length}</b> edges
        </span>
        <span>
          in DOM: <b>{domCounts.nodes}</b> nodes / <b>{domCounts.edges}</b>{" "}
          edges
        </span>
        <span>drag, pan and zoom by hand too — watch the fps meter</span>
      </div>
      <div className="pane-body">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={nodeTypes}
          onlyRenderVisibleElements={cullHidden}
          minZoom={0.03}
          maxZoom={2.5}
          fitView
          proOptions={{ hideAttribution: false }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} color="#232833" />
          <Controls />
          {minimap && (
            <MiniMap
              pannable
              zoomable
              nodeColor={(n) =>
                KIND_COLORS[(n.data as { kind?: string }).kind ?? ""] ?? "#555"
              }
              maskColor="rgba(12, 14, 18, 0.7)"
              bgColor="#14171d"
            />
          )}
        </ReactFlow>
      </div>
      {results.length > 0 && (
        <div className="results">
          {results.map((r, i) => (
            <div key={i}>{r}</div>
          ))}
        </div>
      )}
    </>
  );
}

export function CanvasPane({ active }: { active: boolean }) {
  return (
    <ReactFlowProvider>
      <CanvasInner active={active} />
    </ReactFlowProvider>
  );
}
