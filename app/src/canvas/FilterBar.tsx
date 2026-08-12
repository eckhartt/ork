import { useEffect, useRef, type ReactNode } from 'react';
import type { NodeStatus } from '@ork/core';
import { NO_FILTER, isNarrowed, type FilterState } from './filter.js';

/**
 * The canvas toolbar: what is collapsed, what is filtered, and what is focused.
 *
 * Every control here writes local workspace state and nothing else — no op
 * leaves for the daemon, nothing reaches the graph, and none of it survives a
 * reload. The canvas is a pure function of (graph, collapse set, filter), and
 * this is where the third argument is typed.
 */

export interface FilterBarProps {
  state: FilterState;
  onChange: (next: FilterState) => void;
  /** Node types from the live taxonomy. Empty until the daemon has answered. */
  types: readonly string[];
  /** The focused node's title, or null when the whole graph is on screen. */
  focusTitle: string | null;
  onUnfocus: () => void;
  /** Nodes drawn, and nodes there are — the filter stating its own result. */
  showing: { shown: number; total: number };
  onCollapseAll: () => void;
  onExpandAll: () => void;
}

function toggled<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

export function ToolbarButton({
  onClick,
  active,
  title,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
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

/**
 * One facet value. A chip is on or off and nothing else — no tri-state, no
 * exclude — because the whole filter is an intersection of unions and a third
 * state in one facet would make that sentence untrue.
 *
 * Colour comes from the value itself where it has one, so the status row reads
 * as the same vocabulary the cards use.
 */
function Chip({
  label,
  on,
  color,
  onClick,
}: {
  label: string;
  on: boolean;
  color?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]"
      style={{
        borderColor: on ? (color ?? 'var(--color-ink-600)') : 'var(--color-ink-800)',
        background: on ? 'var(--color-ink-800)' : 'transparent',
        color: on ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      {color && (
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ background: color, opacity: on ? 1 : 0.5 }}
        />
      )}
      {label}
    </button>
  );
}

/**
 * Every status, in core's own declaration order, with the colour the cards draw
 * it in.
 *
 * Typed as a *total* map over `NodeStatus` rather than listed loosely: a status
 * added to or removed from the core type breaks this build instead of quietly
 * dropping a chip out of the filter, so the row cannot drift from the taxonomy
 * without someone being told.
 *
 * It is written out here rather than read from `NODE_STATUSES` because that is
 * a runtime import, and `@ork/core`'s only entry point re-exports the store and
 * its `node:fs`/`node:child_process` dependencies — pulling one constant out of
 * it puts the whole daemon-side store in the browser bundle and fails the Tauri
 * build. Only `import type` is safe from that package here.
 */
const STATUS_COLOR: Record<NodeStatus, string> = {
  idea: 'var(--color-status-idea)',
  active: 'var(--color-status-active)',
  done: 'var(--color-status-done)',
  archived: 'var(--color-status-archived)',
};

const STATUSES = Object.keys(STATUS_COLOR) as NodeStatus[];

export function FilterBar({
  state,
  onChange,
  types,
  focusTitle,
  onUnfocus,
  showing,
  onCollapseAll,
  onExpandAll,
}: FilterBarProps) {
  const search = useRef<HTMLInputElement>(null);

  // The keyboard way in. `/` is the search key everywhere else and it is free
  // here — but only when nothing else is taking typing, or it would eat the
  // slash out of a node title being written in the panel next door.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true;
      if (typing) return;
      const wants = event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key === 'f');
      if (!wants) return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const narrowed = isNarrowed(state);
  const missing = narrowed && showing.shown === 0;

  return (
    <div className="flex max-w-[70vw] flex-col gap-1 text-[11px]">
      <div className="flex flex-wrap items-center gap-1">
        <ToolbarButton onClick={onCollapseAll}>collapse all</ToolbarButton>
        <ToolbarButton onClick={onExpandAll}>expand all</ToolbarButton>
        <input
          ref={search}
          value={state.text}
          placeholder="search  /"
          aria-label="search nodes"
          onChange={(event) => onChange({ ...state, text: event.target.value })}
          // xyflow binds its own key handling at the document; a keystroke meant
          // for this box has no business reaching it.
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Escape') {
              onChange({ ...state, text: '' });
              event.currentTarget.blur();
            }
          }}
          className="w-44 rounded border border-ink-800 bg-ink-900 px-1.5 py-1 text-ink-50 placeholder:text-ink-600"
        />
        {focusTitle !== null && (
          <span
            className="flex items-center gap-1 rounded border border-ink-700 bg-ink-800 px-1.5 py-1 text-ink-50"
            title="only this node and its descendants are on the canvas"
          >
            <span className="text-ink-400">focused</span>
            <span className="max-w-40 truncate">{focusTitle}</span>
            <button
              type="button"
              onClick={onUnfocus}
              className="text-ink-400 hover:text-ink-50"
              title="show the whole graph again"
            >
              ✕
            </button>
          </span>
        )}
        {narrowed && (
          <ToolbarButton onClick={() => onChange(NO_FILTER)} title="clear every filter and focus">
            clear
          </ToolbarButton>
        )}
        {narrowed && (
          <span className={missing ? 'text-danger' : 'text-ink-400'}>
            {missing ? 'nothing matches' : `${showing.shown} of ${showing.total}`}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {/* Statuses are a closed set in the core types, not in config — unlike
            the types below, which are whatever this repo declares. */}
        {STATUSES.map((status) => (
          <Chip
            key={status}
            label={status}
            color={STATUS_COLOR[status]}
            on={state.statuses.has(status)}
            onClick={() => onChange({ ...state, statuses: toggled(state.statuses, status) })}
          />
        ))}
        <span className="mx-0.5 text-ink-700">│</span>
        {/* Types are the live taxonomy, whatever this repo's config declares. */}
        {types.map((type) => (
          <Chip
            key={type}
            label={type}
            on={state.types.has(type)}
            onClick={() => onChange({ ...state, types: toggled(state.types, type) })}
          />
        ))}
      </div>
    </div>
  );
}
