import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { NodeSnapshot } from '@ork/core';

export type OrkFlowNode = Node<{ snap: NodeSnapshot; childCount: number }, 'ork'>;

const TYPE_COLOR: Record<string, string> = {
  feature: 'var(--color-type-feature)',
  doc: 'var(--color-type-doc)',
  research: 'var(--color-type-research)',
  session: 'var(--color-type-session)',
  group: 'var(--color-type-group)',
  decision: 'var(--color-type-decision)',
};

const STATUS_COLOR: Record<string, string> = {
  idea: 'var(--color-status-idea)',
  active: 'var(--color-status-active)',
  done: 'var(--color-status-done)',
  archived: 'var(--color-status-archived)',
};

/**
 * One node card. Styling is static by design — the spike proved perpetual
 * repaint (dash-offset animation) drowns WKWebView; relation kinds and
 * states are colors and glyphs, never motion.
 */
export function NodeCard({ data, selected }: NodeProps<OrkFlowNode>) {
  const { snap, childCount } = data;
  const typeColor = TYPE_COLOR[snap.fm.type] ?? 'var(--color-ink-400)';
  const archived = snap.fm.status === 'archived';
  return (
    <div
      className="w-60 rounded-lg border bg-ink-900 px-3 py-2 shadow-md"
      style={{
        borderColor: selected ? typeColor : 'var(--color-ink-700)',
        borderLeftWidth: 3,
        borderLeftColor: typeColor,
        opacity: archived ? 0.55 : 1,
      }}
    >
      <Handle type="target" position={Position.Top} className="!h-1.5 !w-1.5 !border-0 !bg-ink-700" />
      <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-ink-400">
        <span style={{ color: typeColor }}>{snap.fm.type}</span>
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ background: STATUS_COLOR[snap.fm.status] }}
        />
        <span>{snap.fm.status}</span>
        {childCount > 0 && (
          <span className="ml-auto rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-ink-200">
            {childCount} ▸
          </span>
        )}
      </div>
      <div className="mt-1 text-sm leading-snug text-ink-50">{snap.fm.title}</div>
      {(snap.derived.blocked || snap.derived.superseded || snap.fm.bindings?.pr) && (
        <div className="mt-1 flex flex-wrap gap-1 text-[10px]">
          {snap.derived.blocked && (
            <span className="rounded bg-ink-800 px-1.5 py-0.5" style={{ color: 'var(--color-danger)' }}>
              ⛔ blocked
            </span>
          )}
          {snap.derived.superseded && (
            <span className="rounded bg-ink-800 px-1.5 py-0.5 text-type-decision">↯ superseded</span>
          )}
          {snap.fm.bindings?.pr && (
            <span className="rounded bg-ink-800 px-1.5 py-0.5 text-ink-200">PR #{snap.fm.bindings.pr}</span>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Bottom} className="!h-1.5 !w-1.5 !border-0 !bg-ink-700" />
    </div>
  );
}
