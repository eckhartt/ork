import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { StatusFacetGroup } from '../data/taxonomy.js';
import {
  facetSummary,
  isNarrowed,
  sameFilter,
  toggleFacet,
  type FilterState,
} from './filter.js';
import { CATEGORY_COLOR } from './palette.js';

/**
 * The canvas toolbar: what is collapsed, what is filtered, and what is focused.
 *
 * Almost every control here writes local workspace state — no op leaves for
 * the daemon, nothing reaches the graph, and none of it survives a reload.
 * The exceptions are the pre-engaged visibility toggles (hide-archived and one
 * per hidden-by-default type), whose deviations from the default the canvas
 * persists to `layout/`. The canvas is a pure function of (graph, collapse
 * set, filter), and this is where the third argument is typed.
 */

export interface FilterBarProps {
  state: FilterState;
  onChange: (next: FilterState) => void;
  /** Node types from the live taxonomy. Empty until the daemon has answered. */
  types: readonly string[];
  /**
   * Status names from the live taxonomy, grouped by category. Empty until the
   * daemon has answered, exactly like the types above — this bar has no status
   * vocabulary of its own to fall back on.
   */
  statuses: readonly StatusFacetGroup[];
  /**
   * Types the config hides by default — one pre-engaged toggle each, from the
   * live taxonomy like everything else here. The toggle exists whether or not
   * it is currently engaged: a revealed hidden-by-default type still shows its
   * control, or there would be no way to hide it again.
   */
  hiddenDefaults: readonly string[];
  /**
   * The resting state: every filter off except the pre-engaged ones. What the
   * clear button restores, and what "is anything filtered?" is measured
   * against — the pre-engaged toggles are the default look, not a narrowing
   * somebody asked for.
   */
  resting: FilterState;
  /** The focused node's title, or null when the whole graph is on screen. */
  focusTitle: string | null;
  onUnfocus: () => void;
  /** Nodes drawn, and nodes there are — the filter stating its own result. */
  showing: { shown: number; total: number };
  onCollapseAll: () => void;
  onExpandAll: () => void;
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
 * One facet, behind a dropdown: a trigger saying what is currently chosen, and
 * a popover of options to change it.
 *
 * Not a native `<select multiple>`. That control cannot be styled to match
 * anything around it, renders as a scrolling list box rather than a menu, and
 * on this platform needs a modifier key held to pick a second value — which is
 * exactly the gesture nobody discovers. These are checkboxes in a popover, and
 * picking one leaves it open, because the whole point of a facet is choosing
 * more than one thing.
 */
interface FacetGroup {
  /** A heading over this run of options; null for a facet with one flat run. */
  label: string | null;
  /** The swatch every option under this heading takes, where there is one. */
  color?: string;
  options: readonly string[];
}

function FacetSelect({
  name,
  groups,
  selected,
  onToggle,
}: {
  name: string;
  groups: readonly FacetGroup[];
  selected: ReadonlySet<string>;
  onToggle: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    // Capture, for the same reason PromptShell does it: a pointerdown on the
    // pane belongs to xyflow, which would pan the canvas out from under an
    // open menu before this ever heard about it.
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  // The taxonomy's own order, flattened: what the trigger lists when it fits,
  // and the order it counts in when it does not.
  const options = groups.flatMap((group) => group.options);
  const summary = facetSummary(options, selected);
  const narrowed = selected.size > 0;

  return (
    <div ref={wrap} className="relative">
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        title={`filter by ${name}`}
        className="flex items-center gap-1 rounded border border-ink-800 px-2 py-1"
        style={{
          background: narrowed ? 'var(--color-ink-800)' : 'var(--color-ink-900)',
          color: narrowed ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
        }}
      >
        <span className="text-ink-400">{name}:</span>
        <span className="max-w-32 truncate">{summary}</span>
        <span className="text-ink-600">▾</span>
      </button>
      {open && (
        // Anchored under its own trigger rather than at the pointer: this menu
        // belongs to the button, and the bar sits at the top of the canvas, so
        // downwards is always room enough.
        <div className="absolute left-0 top-full z-20 mt-1 min-w-40 rounded-md border border-ink-700 bg-ink-900 p-1 shadow-lg">
          {options.length === 0 ? (
            <div className="px-1.5 py-1 text-[11px] text-ink-400">
              Waiting for the daemon’s taxonomy.
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.label ?? ''}>
                {/* The heading is the thing a list of names cannot say: that a
                    doc's `filed` and a feature's `done` are one state under two
                    words. It is a label, not a control — ticking is by name,
                    which is what the checkbox beside each name means. */}
                {group.label && (
                  <div className="flex items-center gap-1.5 px-1.5 pt-1.5 pb-0.5 text-[10px] uppercase tracking-wide text-ink-600">
                    {group.color && (
                      <span
                        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: group.color }}
                      />
                    )}
                    <span>{group.label}</span>
                  </div>
                )}
                {group.options.map((option) => {
                  const on = selected.has(option);
                  return (
                    <button
                      key={option}
                      type="button"
                      onClick={() => onToggle(option)}
                      className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-ink-200 hover:bg-ink-800 hover:text-ink-50"
                    >
                      <span
                        className="flex h-3 w-3 shrink-0 items-center justify-center rounded-[3px] border text-[9px] leading-none"
                        style={{
                          borderColor: on ? 'var(--color-ink-500)' : 'var(--color-ink-700)',
                          background: on ? 'var(--color-ink-700)' : 'transparent',
                          color: 'var(--color-ink-50)',
                        }}
                      >
                        {on ? '✓' : ''}
                      </span>
                      {group.color && (
                        <span
                          className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ background: group.color }}
                        />
                      )}
                      <span className="truncate">{option}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function FilterBar({
  state,
  onChange,
  types,
  statuses,
  hiddenDefaults,
  resting,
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

  // Two different questions since the toggles started pre-engaged. The counts
  // answer "is anything off screen?" — which the default state honestly is,
  // when the config hides something — and the clear button answers "did you
  // narrow this yourself?", which compares against the resting state instead.
  const narrowed = isNarrowed(state);
  const touched = !sameFilter(state, resting);
  const missing = narrowed && showing.shown === 0;

  // One row now: the two facets went behind dropdowns, which is the point of
  // the change — the bar sits over the canvas, and ten chips permanently
  // covering the top-left corner cost more than they said.
  return (
    <div className="flex max-w-[70vw] flex-wrap items-center gap-1 text-[11px]">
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
      {/* Both facets are the repo's config read back to it — the status names
          are per type now, so this bar knows no more about the vocabulary than
          it does about the types. The grouping and the swatch are the one thing
          it does know: which category each name belongs to. */}
      <FacetSelect
        name="status"
        groups={statuses.map((group) => ({
          label: group.category,
          color: CATEGORY_COLOR[group.category],
          options: group.names,
        }))}
        selected={state.statuses}
        onToggle={(status) => onChange({ ...state, statuses: toggleFacet(state.statuses, status) })}
      />
      <FacetSelect
        name="type"
        groups={[{ label: null, options: types }]}
        selected={state.types}
        onToggle={(type) => onChange({ ...state, types: toggleFacet(state.types, type) })}
      />
      {/* A facet with one value, so it is a button rather than a dropdown — but
          the same kind of thing as the two above and in the same intersection:
          turned on beside a status facet you get the needs-you tickets *of that
          status*, not the union of the two. */}
      {/* The wider one first: frontier is everything takeable, needs-you is the
          takeable work that is also flagged for a person. Both select on the
          facet the accent is painted from, so the filter and the glow can never
          disagree about what is takeable. */}
      <ToolbarButton
        onClick={() => onChange({ ...state, frontier: !state.frontier })}
        active={state.frontier}
        title="only takeable work — unblocked, unclaimed, unarchived, ready to start"
      >
        frontier
      </ToolbarButton>
      <ToolbarButton
        onClick={() => onChange({ ...state, needsMe: !state.needsMe })}
        active={state.needsMe}
        title="only what is flagged for a person and has nothing blocking it"
      >
        needs you
      </ToolbarButton>
      {/* The other axis: archived is a flag beside the statuses, not one of
          them. This toggle starts ENGAGED — hiding archived is the canvas's
          default look, the same default the CLI listings keep — and one click
          here reveals them, dimmed, with the counts saying what came back.
          The deviation from the default is remembered per canvas. */}
      <ToolbarButton
        onClick={() => onChange({ ...state, hideArchived: !state.hideArchived })}
        active={state.hideArchived}
        title="archived nodes are off the canvas by default — click to show them, dimmed"
      >
        hide archived
      </ToolbarButton>
      {/* One pre-engaged toggle per type the config hides by default — the
          same idiom as hide-archived, driven by the taxonomy rather than a
          list this bar knows. Engaged is the config's resting state; a click
          reveals, and the deviation is remembered per canvas. The toggle
          stays visible while revealed, or there would be no way back. */}
      {hiddenDefaults.map((type) => (
        <ToolbarButton
          key={type}
          onClick={() =>
            onChange({ ...state, hiddenTypes: toggleFacet(state.hiddenTypes, type) })
          }
          active={state.hiddenTypes.has(type)}
          title={`${type} nodes are hidden by default — click to show them`}
        >
          hide {type}
        </ToolbarButton>
      ))}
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
      {touched && (
        <ToolbarButton
          onClick={() => onChange(resting)}
          title="clear every filter and focus, back to the default visibility"
        >
          clear
        </ToolbarButton>
      )}
      {narrowed && (
        <span className={missing ? 'text-danger' : 'text-ink-400'}>
          {missing ? 'nothing matches' : `${showing.shown} of ${showing.total}`}
        </span>
      )}
    </div>
  );
}
