import { Link, useNavigate } from '@tanstack/react-router';
import type { NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { lineage, nodesById, ROOT } from '../data/graph.js';
import { Canvas } from '../canvas/Canvas.js';
import { NodePanel } from './NodePanel.js';

export function CanvasPage({ focusId, selectedId }: { focusId: string; selectedId: string | null }) {
  const { snapshot, status, error } = useOrk();
  const navigate = useNavigate();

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

  return (
    <div className="flex h-full flex-col">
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
        <span className="ml-auto text-ink-400">
          {snapshot.nodes.length} nodes
          {snapshot.problems.length > 0 && (
            <span className="text-danger"> · {snapshot.problems.length} parse problems</span>
          )}
        </span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1">
          <Canvas
            focusId={focusId}
            selectedId={selectedId}
            onSelect={(id) => go(focusId, id)}
            onDrillIn={(id) => go(id)}
          />
        </div>
        {selected && <NodePanel node={selected} onClose={() => go(focusId)} onOpen={(id) => go(id)} />}
      </div>
    </div>
  );
}
