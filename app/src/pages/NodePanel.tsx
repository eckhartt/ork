import type { NodeSnapshot } from '@ork/core';

/**
 * Read-only detail pane (build step 3). Step 4 swaps the body <pre> for a
 * CodeMirror editor; frontmatter stays machine-owned chrome either way —
 * the raw YAML is never offered for hand editing.
 */
export function NodePanel({
  node,
  onClose,
  onOpen,
}: {
  node: NodeSnapshot;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  return (
    <aside className="flex w-96 flex-col border-l border-ink-800 bg-ink-900">
      <div className="flex items-start gap-2 border-b border-ink-800 px-3 py-2">
        <div>
          <div className="text-[10px] uppercase tracking-wide text-ink-400">
            {node.fm.type} · {node.fm.status}
            {node.derived.blocked && <span style={{ color: 'var(--color-danger)' }}> · blocked</span>}
            {node.derived.superseded && <span> · superseded</span>}
          </div>
          <div className="text-sm text-ink-50">{node.fm.title}</div>
        </div>
        <button onClick={onClose} className="ml-auto rounded px-1.5 text-ink-400 hover:bg-ink-800">
          ✕
        </button>
      </div>
      <dl className="space-y-1 border-b border-ink-800 px-3 py-2 text-xs text-ink-200">
        <div className="flex gap-2">
          <dt className="w-14 shrink-0 text-ink-400">id</dt>
          <dd className="truncate font-mono text-[11px]">{node.fm.id}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-14 shrink-0 text-ink-400">file</dt>
          <dd className="truncate font-mono text-[11px]">{node.file}</dd>
        </div>
        {Object.entries(node.fm.bindings ?? {}).map(([key, value]) => (
          <div key={key} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">{key}</dt>
            <dd>{String(value)}</dd>
          </div>
        ))}
        {(node.fm.edges ?? []).map((edge) => (
          <div key={`${edge.type}:${edge.to}`} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">{edge.type}</dt>
            <dd>
              <button className="font-mono text-[11px] underline decoration-ink-700 hover:text-ink-50" onClick={() => onOpen(edge.to)}>
                {edge.to.slice(0, 10).toLowerCase()}…
              </button>
            </dd>
          </div>
        ))}
        {Object.entries(node.fm.meta ?? {}).map(([key, value]) => (
          <div key={key} className="flex gap-2">
            <dt className="w-14 shrink-0 text-ink-400">meta.{key}</dt>
            <dd>{JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        {node.body ? (
          <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-ink-200">{node.body}</pre>
        ) : (
          <span className="text-xs text-ink-400">(no body)</span>
        )}
      </div>
    </aside>
  );
}
