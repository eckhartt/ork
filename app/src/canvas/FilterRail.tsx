import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { StatusFacetGroup } from '../data/taxonomy.js';
import { isNarrowed, toggleFacet, type FilterState } from './filter.js';
import { CATEGORY_COLOR, typeColor } from './palette.js';
import {
  anythingToClear,
  appliedChips,
  clearAllFilters,
  countAnchor,
  dismissChip,
  facetLabel,
  overflowChips,
  toggleGroupAll,
  type AppliedChip,
  type FacetCounts,
} from './rail.js';
import {
  ActivityIcon,
  CollapseIcon,
  FilterIcon,
  FrontierIcon,
  LayoutIcon,
  LockIcon,
  NeedsYouIcon,
  SearchIcon,
  TerminalIcon,
} from './railIcons.js';
import type { CanvasView, TreeDirection, ViewMode } from './viewMode.js';

/**
 * The left rail: what the filter bar and the view bar became.
 *
 * One column, grouped — the count anchor on top, search, a *view* group (the
 * nested/tree switch that used to be stranded on the far right, with
 * collapse/expand), a *filters* group, and the applied cluster pinned to the
 * bottom. At narrow region widths the rail collapses to a 52px icon strip and
 * the applied cluster moves into a horizontal row above the canvas
 * (`AppliedStrip`), because active filters must never hide behind a popover.
 *
 * Same contract as the old bar: almost everything here writes workspace state
 * that dies with the reload. The exceptions are the pre-engaged visibility
 * toggles (hide-archived and one per hidden-by-default type from config) whose
 * deviations persist to `layout/`, and the view mode — both routed through the
 * page's single `useCanvasPrefs` instance, never a second writer.
 *
 * The applied cluster is DERIVED from the filter state on every render —
 * `appliedChips` in `rail.ts` — never a second stored list.
 */

export interface FilterRailProps {
  /** Strip or wide — derived from the canvas region's width by the page. */
  collapsed: boolean;
  state: FilterState;
  onChange: (next: FilterState) => void;
  /** Node types from the live taxonomy. Empty until the daemon has answered. */
  types: readonly string[];
  /** Status names from the live taxonomy, grouped by category — the rail has
   *  no status vocabulary of its own to fall back on. */
  statuses: readonly StatusFacetGroup[];
  /** Types the config hides by default — one pre-engaged toggle each. */
  hiddenDefaults: readonly string[];
  /** Every filter off except the pre-engaged ones — what clear-all restores. */
  resting: FilterState;
  /** The focused node's title, or null when the whole graph is on screen. */
  focusTitle: string | null;
  /** Nodes drawn, and nodes there are — the count anchor's two lines. */
  showing: { shown: number; total: number };
  /** Predictive per-status / per-type counts for the dropdowns. */
  counts: FacetCounts;
  view: CanvasView;
  onViewChange: (next: CanvasView) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  /** Whether the activity drawer is open — the toggle lives in the view group. */
  activityOpen: boolean;
  onToggleActivity: () => void;
  /**
   * Whether the terminal pane is open, beside the activity toggle. The two are
   * independent: the feed owns the bottom of the canvas region and the
   * terminal the left of it, so both can be open at once and neither closes
   * the other. Reads back its state rather than owning it — Ctrl+` and the
   * pane's own close button both move it.
   */
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  /**
   * Whether the camera is locked: on, nothing moves the view automatically —
   * no focus framing, no drill-in, no re-frame when the region changes — and
   * hand pan and zoom are untouched. It sits in the view group because it is
   * about how you look at the graph rather than about which of it is on
   * screen, and it never appears in the applied cluster: it is not a filter,
   * and a chip that cleared with "clear all filters" would be a lie.
   */
  cameraLocked: boolean;
  onToggleCameraLock: () => void;
}

/** Which popover is open. One at a time — opening any closes the rest. */
type RailMenu = 'status' | 'type' | 'search' | 'view' | 'applied' | null;

const GROUP_LABEL = 'font-mono text-[10px] uppercase tracking-[0.09em] text-ink-600';

const MODE_TITLE: Record<ViewMode, string> = {
  nested: 'containment as boxes inside boxes',
  tree: 'containment as edges between plain cards, laid out flat',
};

const DIRECTION_TITLE: Record<TreeDirection, string> = {
  RIGHT: 'grow left to right — siblings stack down the screen',
  DOWN: 'grow top to bottom — siblings spread across it',
};

const LOCK_TITLE = {
  off: 'camera lock — hold the view still: focus, drill-in, links and layout changes stop moving it',
  on: 'camera locked — the view stays where you put it; click to let focus and layout move it again',
} as const;

/**
 * Close on Escape or a pointerdown outside `wrap`. Capture-phase pointerdown
 * for the reason PromptShell gives: a pointerdown on the pane belongs to
 * xyflow, which would pan the canvas out from under an open menu before this
 * ever heard about it.
 */
function useDismiss(open: boolean, close: () => void, wrap: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, close, wrap]);
}

/** The popover shell: only place in the rail that carries a shadow. */
function Pop({
  anchor,
  className,
  children,
}: {
  /** `right` hangs off the trigger's top; `bottom-right` off its bottom —
   *  for the strip's bottom-pinned applied button. */
  anchor: 'right' | 'bottom-right';
  className?: string;
  children: ReactNode;
}) {
  const place = anchor === 'right' ? 'left-full top-0 ml-2' : 'bottom-0 left-full ml-2';
  return (
    <div
      className={`absolute z-30 rounded-[7px] border border-ink-700 bg-ink-900 p-[5px] shadow-pop ${place} ${className ?? 'w-[236px]'}`}
    >
      {children}
    </div>
  );
}

/** The 13×13 checkbox. Colour is the category/type's own in the dropdowns. */
function Check({ on, color }: { on: boolean; color?: string }) {
  return (
    <span
      className="flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-[3px] border text-[9px] leading-none"
      style={{
        borderColor: on ? (color ?? 'var(--color-ink-400)') : 'var(--color-ink-600)',
        background: on ? (color ?? 'var(--color-ink-800)') : 'transparent',
        color: on && color ? 'var(--color-ink-950)' : 'var(--color-ink-50)',
      }}
    >
      {on ? '✓' : ''}
    </span>
  );
}

/** A boolean filter as a real checkbox row — these are independent booleans,
 *  not a mutually exclusive set, and the row says so. */
function BoolRow({
  on,
  label,
  title,
  onToggle,
}: {
  on: boolean;
  label: string;
  title?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onToggle}
      className="flex h-6 items-center gap-[9px] text-left text-[12.5px] hover:text-ink-50"
      style={{ color: on ? 'var(--color-ink-50)' : 'var(--color-ink-400)' }}
    >
      <Check on={on} />
      <span className="truncate">{label}</span>
    </button>
  );
}

/**
 * The four boolean rows plus one `hide <type>` per hidden-by-default type from
 * config — never a hardcoded list. Shared between the wide rail and the
 * strip's filters popover so the two can never offer different filters.
 */
function BooleanRows({
  state,
  onChange,
  hiddenDefaults,
}: {
  state: FilterState;
  onChange: (next: FilterState) => void;
  hiddenDefaults: readonly string[];
}) {
  return (
    <>
      <BoolRow
        on={state.frontier}
        label="frontier"
        title="only takeable work — unblocked, unclaimed, unarchived, ready to start"
        onToggle={() => onChange({ ...state, frontier: !state.frontier })}
      />
      <BoolRow
        on={state.needsMe}
        label="needs you"
        title="only what is flagged for a person and has nothing blocking it"
        onToggle={() => onChange({ ...state, needsMe: !state.needsMe })}
      />
      <BoolRow
        on={state.hideArchived}
        label="hide archived"
        title="archived nodes are off the canvas by default — click to show them, dimmed"
        onToggle={() => onChange({ ...state, hideArchived: !state.hideArchived })}
      />
      {hiddenDefaults.map((type) => (
        <BoolRow
          key={type}
          on={state.hiddenTypes.has(type)}
          label={`hide ${type}`}
          title={`${type} nodes are hidden by default — click to show them`}
          onToggle={() =>
            onChange({ ...state, hiddenTypes: toggleFacet(state.hiddenTypes, type) })
          }
        />
      ))}
    </>
  );
}

/** A facet's trigger: reads the selection back, takes the filled treatment
 *  when it narrows anything. */
function FacetTrigger({
  label,
  active,
  title,
  onClick,
}: {
  label: string;
  active: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="flex h-[26px] w-full items-center justify-between gap-1 rounded-[5px] border px-2.5 text-xs hover:text-ink-50"
      style={{
        borderColor: active ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
        background: active ? 'var(--color-ink-800)' : undefined,
        color: active ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      <span className="truncate">{label}</span>
      <span className="text-[8px] text-ink-500">▾</span>
    </button>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onPick,
}: {
  value: T;
  options: readonly { value: T; label: string; title?: string }[];
  onPick: (next: T) => void;
}) {
  return (
    <div className="flex h-[26px] w-full rounded-[5px] border border-ink-800 bg-ink-900 p-[2px]">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          onClick={() => onPick(option.value)}
          className="flex-1 rounded-[3px] text-xs"
          style={{
            background: option.value === value ? 'var(--color-ink-800)' : undefined,
            color:
              option.value === value ? 'var(--color-ink-50)' : 'var(--color-ink-500)',
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function RailButton({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="flex h-[26px] flex-1 items-center justify-center rounded-[5px] border border-ink-800 text-xs text-ink-400 hover:bg-ink-900 hover:text-ink-50"
    >
      {children}
    </button>
  );
}

/** A 30px square button on the collapsed strip. */
function StripButton({
  onClick,
  title,
  active,
  children,
}: {
  onClick: () => void;
  title?: string;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="flex h-[30px] w-[30px] items-center justify-center rounded-[5px] border hover:text-ink-50"
      style={{
        borderColor: active ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
        background: active ? 'var(--color-ink-800)' : undefined,
        color: active ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      {children}
    </button>
  );
}

// ── dropdown bodies ──────────────────────────────────────────────────────

function WaitingNote() {
  return (
    <div className="px-2 py-1 text-[11px] text-ink-400">
      Waiting for the daemon’s taxonomy.
    </div>
  );
}

function GroupHeader({
  label,
  color,
  onAll,
}: {
  label: string;
  color?: string;
  onAll: () => void;
}) {
  return (
    <div className="flex h-6 items-center gap-2 px-2">
      {color && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} />
      )}
      <span className="font-mono text-[10px] uppercase tracking-[0.09em] text-ink-500">
        {label}
      </span>
      <button
        type="button"
        onClick={onAll}
        title="select every name in this group — again to clear them"
        className="ml-auto text-[10.5px] text-ink-600 hover:text-ink-200"
      >
        all
      </button>
    </div>
  );
}

function OptionRow({
  name,
  count,
  on,
  color,
  dot,
  onToggle,
}: {
  name: string;
  count: number;
  on: boolean;
  /** What the checkbox fills with when selected. */
  color: string;
  /** A 6px swatch beside the name — the type menu doubles as the legend. */
  dot?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="flex h-[26px] w-full items-center gap-[9px] rounded px-2 text-left text-[12.5px] hover:bg-ink-850"
      style={{
        background: on ? 'var(--color-ink-850)' : undefined,
        color: on ? 'var(--color-ink-50)' : 'var(--color-ink-200)',
      }}
    >
      <Check on={on} color={on ? color : undefined} />
      {dot && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: dot }} />
      )}
      <span className="truncate">{name}</span>
      <span
        className="ml-auto font-mono text-[10.5px]"
        title="how many nodes picking this would show, against the other active filters"
        style={{ color: count === 0 ? 'var(--color-ink-700)' : 'var(--color-ink-600)' }}
      >
        {count}
      </span>
    </button>
  );
}

function MenuFooter({ selected, onClear }: { selected: number; onClear: () => void }) {
  return (
    <div className="flex items-center justify-between px-2 pb-0.5 pt-1.5 text-[11.5px] text-ink-500">
      <span>{selected} selected</span>
      <button
        type="button"
        onClick={onClear}
        className="border-b border-dotted border-ink-700 hover:text-ink-50"
      >
        clear
      </button>
    </div>
  );
}

/**
 * The status menu: the repo's status names grouped by category, colour carried
 * once on the header dot and again in a selected row's checkbox — never per
 * item. `all` takes a whole group, because the common ask is "everything
 * active". Every name comes from `statusFacetGroups(config)`; nothing here
 * knows a status word.
 */
function StatusMenu({
  groups,
  selected,
  counts,
  onChange,
}: {
  groups: readonly StatusFacetGroup[];
  selected: ReadonlySet<string>;
  counts: ReadonlyMap<string, number>;
  onChange: (next: Set<string>) => void;
}) {
  if (groups.length === 0) return <WaitingNote />;
  return (
    <>
      {groups.map((group, index) => (
        <div key={group.category}>
          {index > 0 && <div className="mx-1.5 my-1 h-px bg-ink-850" />}
          <GroupHeader
            label={group.category}
            color={CATEGORY_COLOR[group.category]}
            onAll={() => onChange(toggleGroupAll(selected, group.names))}
          />
          {group.names.map((name) => (
            <OptionRow
              key={name}
              name={name}
              count={counts.get(name) ?? 0}
              on={selected.has(name)}
              color={CATEGORY_COLOR[group.category]}
              onToggle={() => onChange(toggleFacet(selected, name))}
            />
          ))}
        </div>
      ))}
      <MenuFooter selected={selected.size} onClear={() => onChange(new Set())} />
    </>
  );
}

/**
 * The type menu: flat, in the taxonomy's own order, each row carrying the
 * type's colour dot — the menu doubles as the canvas's legend, which is why
 * the order matches everywhere else in the app rather than sorting by count.
 */
function TypeMenu({
  types,
  selected,
  counts,
  onChange,
}: {
  types: readonly string[];
  selected: ReadonlySet<string>;
  counts: ReadonlyMap<string, number>;
  onChange: (next: Set<string>) => void;
}) {
  if (types.length === 0) return <WaitingNote />;
  return (
    <>
      <GroupHeader label="types" onAll={() => onChange(toggleGroupAll(selected, types))} />
      {types.map((type) => (
        <OptionRow
          key={type}
          name={type}
          count={counts.get(type) ?? 0}
          on={selected.has(type)}
          color={typeColor(type)}
          dot={typeColor(type)}
          onToggle={() => onChange(toggleFacet(selected, type))}
        />
      ))}
      <MenuFooter selected={selected.size} onClear={() => onChange(new Set())} />
    </>
  );
}

// ── the applied cluster ──────────────────────────────────────────────────

function Chip({ chip, onDismiss }: { chip: AppliedChip; onDismiss: () => void }) {
  return (
    <span className="flex h-[22px] items-center justify-between gap-1.5 rounded bg-ink-800 pl-[9px] pr-[5px] text-[11.5px] text-ink-50">
      <span className="flex min-w-0 items-center gap-1">
        {chip.prefix && <span className="shrink-0 text-ink-400">{chip.prefix}</span>}
        <span className="max-w-40 truncate">{chip.label}</span>
      </span>
      <button
        type="button"
        onClick={onDismiss}
        title={chip.kind === 'focus' ? 'show the whole graph again' : 'remove this filter'}
        className="text-[11px] text-ink-500 hover:text-ink-50"
      >
        ✕
      </button>
    </span>
  );
}

function ClearAll({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <button
      type="button"
      onClick={onClear}
      title="back to this repo's default view — your narrowings go, the config's defaults stay"
      className="self-center pt-0.5 text-[11.5px] text-ink-500 hover:text-ink-50"
    >
      <span className="border-b border-dotted border-ink-700">{label}</span>
    </button>
  );
}

/**
 * The horizontal applied cluster, above the canvas while the rail is a strip.
 * Beyond three chips the remainder folds into `+n more`; active filters are
 * never hidden behind a popover, only grouped into one.
 */
export function AppliedStrip({
  state,
  onChange,
  resting,
  focusTitle,
}: {
  state: FilterState;
  onChange: (next: FilterState) => void;
  resting: FilterState;
  focusTitle: string | null;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useDismiss(
    open,
    useCallback(() => setOpen(false), []),
    wrap,
  );
  const chips = appliedChips(state, focusTitle);
  const canClear = anythingToClear(state, resting);
  if (chips.length === 0 && !canClear) return null;
  const { lead, rest } = overflowChips(chips);
  return (
    <div className="flex flex-wrap items-center border-b border-ink-850 px-3 py-1.5">
      <div
        ref={wrap}
        className="flex flex-wrap items-center gap-[5px] rounded-md border border-ink-700 bg-ink-900 py-[3px] pl-2 pr-1"
      >
        <span className="pr-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-ink-500">
          applied
        </span>
        {lead.map((chip) => (
          <Chip key={chip.key} chip={chip} onDismiss={() => onChange(dismissChip(state, chip))} />
        ))}
        {rest.length > 0 && (
          <span className="relative">
            <button
              type="button"
              onClick={() => setOpen((was) => !was)}
              className="flex h-[22px] items-center gap-1 rounded bg-ink-850 px-2 text-[11.5px] text-ink-400 hover:text-ink-50"
            >
              +{rest.length} more <span className="text-[8px]">▾</span>
            </button>
            {open && (
              <div className="absolute left-0 top-full z-30 mt-1 flex min-w-44 flex-col gap-1 rounded-[7px] border border-ink-700 bg-ink-900 p-1.5 shadow-pop">
                {rest.map((chip) => (
                  <Chip
                    key={chip.key}
                    chip={chip}
                    onDismiss={() => onChange(dismissChip(state, chip))}
                  />
                ))}
              </div>
            )}
          </span>
        )}
        {canClear && (
          <span className="mx-1.5">
            <ClearAll label="clear" onClear={() => onChange(clearAllFilters(state, resting))} />
          </span>
        )}
      </div>
    </div>
  );
}

// ── the rail ─────────────────────────────────────────────────────────────

export function FilterRail({
  collapsed,
  state,
  onChange,
  types,
  statuses,
  hiddenDefaults,
  resting,
  focusTitle,
  showing,
  counts,
  view,
  onViewChange,
  onCollapseAll,
  onExpandAll,
  activityOpen,
  onToggleActivity,
  terminalOpen,
  onToggleTerminal,
  cameraLocked,
  onToggleCameraLock,
}: FilterRailProps) {
  const [menu, setMenu] = useState<RailMenu>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismiss(menu !== null, closeMenu, wrap);

  const toggleMenu = (next: Exclude<RailMenu, null>) =>
    setMenu((was) => (was === next ? null : next));

  /** An open popover's anchor disappears when the rail changes shape. */
  useEffect(() => {
    setMenu(null);
  }, [collapsed]);

  // The keyboard way in, carried over from the bar: `/` and Cmd-F focus
  // search from anywhere — unless something else is taking typing, or it
  // would eat the slash out of a title being written in the panel next door.
  // On the strip there is no inline field, so the keys open the popover and
  // its `autoFocus` does the rest.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true;
      if (typing) return;
      const wants =
        event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key === 'f');
      if (!wants) return;
      event.preventDefault();
      if (collapsed) {
        setMenu('search');
      } else {
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [collapsed]);

  const anchor = countAnchor(showing.shown, showing.total, isNarrowed(state));
  const chips = appliedChips(state, focusTitle);
  const canClear = anythingToClear(state, resting);

  const searchInput = (autoFocus: boolean) => (
    <div className="relative">
      <input
        ref={autoFocus ? undefined : searchRef}
        autoFocus={autoFocus}
        value={state.text}
        placeholder="search"
        aria-label="search nodes"
        onChange={(event) => onChange({ ...state, text: event.target.value })}
        // xyflow binds its own key handling at the document; a keystroke meant
        // for this box has no business reaching it.
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') {
            onChange({ ...state, text: '' });
            event.currentTarget.blur();
            if (autoFocus) setMenu(null);
          }
        }}
        className="h-[26px] w-full rounded-[5px] border border-ink-800 bg-ink-900 px-2.5 pr-7 text-xs text-ink-50 placeholder:text-ink-600"
      />
      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-[3px] border border-ink-800 px-1 font-mono text-[10px] text-ink-700">
        /
      </span>
    </div>
  );

  const statusBody = (
    <StatusMenu
      groups={statuses}
      selected={state.statuses}
      counts={counts.status}
      onChange={(next) => onChange({ ...state, statuses: next })}
    />
  );
  const typeBody = (
    <TypeMenu
      types={types}
      selected={state.types}
      counts={counts.type}
      onChange={(next) => onChange({ ...state, types: next })}
    />
  );
  /**
   * The drawer's toggle, in the view group: what the feed shows is a way of
   * looking at the graph, not a filter on it. The drawer also closes from its
   * own header, so this reads back the open state rather than owning it.
   */
  const activityToggle = (
    <button
      type="button"
      onClick={onToggleActivity}
      title="activity — what changed since you last looked"
      className="flex h-[26px] w-full items-center justify-center gap-[7px] rounded-[5px] border text-xs hover:text-ink-50"
      style={{
        borderColor: activityOpen ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
        background: activityOpen ? 'var(--color-ink-800)' : undefined,
        color: activityOpen ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      <ActivityIcon />
      activity
    </button>
  );

  /**
   * The terminal pane's toggle, beside the activity one: a shell in this repo
   * is a way of working here, and this is where the ways of working live.
   * Ctrl+` does the same thing and also moves the keyboard; this button only
   * opens and closes, because a button you clicked is a button you are still
   * looking at.
   */
  const terminalToggle = (
    <button
      type="button"
      onClick={onToggleTerminal}
      title="terminal — a shell in this repo, living in the chassis (ctrl-`)"
      className="flex h-[26px] w-full items-center justify-center gap-[7px] rounded-[5px] border text-xs hover:text-ink-50"
      style={{
        borderColor: terminalOpen ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
        background: terminalOpen ? 'var(--color-ink-800)' : undefined,
        color: terminalOpen ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      <TerminalIcon />
      terminal
    </button>
  );

  /**
   * The camera lock. Reads back its own state like the activity toggle, and
   * says what it will stop rather than what it is: "camera locked" is a
   * description, and the question someone with a canvas that stopped following
   * them is asking is why.
   */
  const cameraLockToggle = (
    <button
      type="button"
      onClick={onToggleCameraLock}
      title={cameraLocked ? LOCK_TITLE.on : LOCK_TITLE.off}
      className="flex h-[26px] w-full items-center justify-center gap-[7px] rounded-[5px] border text-xs hover:text-ink-50"
      style={{
        borderColor: cameraLocked ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
        background: cameraLocked ? 'var(--color-ink-800)' : undefined,
        color: cameraLocked ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
      }}
    >
      <LockIcon locked={cameraLocked} />
      {cameraLocked ? 'camera locked' : 'camera lock'}
    </button>
  );

  const viewBody = (
    <div className="flex flex-col gap-[7px] p-1">
      <span className={GROUP_LABEL}>view</span>
      <Segmented
        value={view.mode}
        options={[
          { value: 'nested', label: 'nested', title: MODE_TITLE.nested },
          { value: 'tree', label: 'tree', title: MODE_TITLE.tree },
        ]}
        onPick={(mode) => onViewChange({ ...view, mode })}
      />
      {view.mode === 'tree' && (
        <Segmented
          value={view.direction}
          options={[
            { value: 'RIGHT', label: '→', title: DIRECTION_TITLE.RIGHT },
            { value: 'DOWN', label: '↓', title: DIRECTION_TITLE.DOWN },
          ]}
          onPick={(direction) => onViewChange({ ...view, direction })}
        />
      )}
      <div className="flex gap-1.5">
        <RailButton onClick={onCollapseAll} title="collapse every group on screen">
          collapse
        </RailButton>
        <RailButton onClick={onExpandAll} title="open every group on screen">
          expand
        </RailButton>
      </div>
      {activityToggle}
      {terminalToggle}
    </div>
  );

  if (collapsed) {
    // ── the strip: 52px, icons, popovers — the applied cluster is not here,
    //    it moved to the `AppliedStrip` row above the canvas. ──
    return (
      <div
        ref={wrap}
        className="flex h-full w-[52px] shrink-0 flex-col items-center gap-3.5 border-r border-ink-850 px-2 py-3.5"
      >
        <div
          className="text-[18px] font-semibold leading-none"
          title={`${anchor.shown} ${anchor.sub}`}
          style={{
            color: anchor.missing ? 'var(--color-danger)' : 'var(--color-ink-50)',
          }}
        >
          {anchor.shown}
        </div>
        <div className="relative">
          <StripButton
            title="search ( / )"
            active={state.text.trim().length > 0}
            onClick={() => toggleMenu('search')}
          >
            <SearchIcon />
          </StripButton>
          {menu === 'search' && (
            <Pop anchor="right" className="w-56">
              {searchInput(true)}
            </Pop>
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <StripButton
            title={`layout: ${view.mode} — click to switch`}
            active={view.mode === 'tree'}
            onClick={() =>
              onViewChange({ ...view, mode: view.mode === 'nested' ? 'tree' : 'nested' })
            }
          >
            <LayoutIcon />
          </StripButton>
          <div className="relative">
            <StripButton title="collapse / expand" onClick={() => toggleMenu('view')}>
              <CollapseIcon />
            </StripButton>
            {menu === 'view' && (
              <Pop anchor="right" className="w-44">
                {viewBody}
              </Pop>
            )}
          </div>
          <StripButton
            title="activity — what changed since you last looked"
            active={activityOpen}
            onClick={onToggleActivity}
          >
            <ActivityIcon />
          </StripButton>
          {/* On the strip too, not behind the popover: a shell you are
              half-way through a command in is not something to go looking
              for, and the strip is exactly when the window is too narrow to
              have gone looking. */}
          <StripButton
            title="terminal — a shell in this repo, living in the chassis (ctrl-`)"
            active={terminalOpen}
            onClick={onToggleTerminal}
          >
            <TerminalIcon />
          </StripButton>
          {/* On the strip too, and not behind the popover: a locked camera is
              a mode, and a mode that only shows itself when you go looking for
              it is a canvas that has silently stopped following you. */}
          <StripButton
            title={cameraLocked ? LOCK_TITLE.on : LOCK_TITLE.off}
            active={cameraLocked}
            onClick={onToggleCameraLock}
          >
            <LockIcon locked={cameraLocked} />
          </StripButton>
        </div>
        <div className="flex flex-col gap-1.5">
          <StripButton
            title="only takeable work — unblocked, unclaimed, unarchived, ready to start"
            active={state.frontier}
            onClick={() => onChange({ ...state, frontier: !state.frontier })}
          >
            <FrontierIcon />
          </StripButton>
          <StripButton
            title="only what is flagged for a person and has nothing blocking it"
            active={state.needsMe}
            onClick={() => onChange({ ...state, needsMe: !state.needsMe })}
          >
            <NeedsYouIcon />
          </StripButton>
        </div>
        <div className="relative mt-auto">
          <StripButton
            title="filters"
            active={chips.length > 0}
            onClick={() => toggleMenu('applied')}
          >
            <FilterIcon />
          </StripButton>
          {chips.length > 0 && (
            <span className="pointer-events-none absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-type-feature text-[9px] font-semibold text-ink-950">
              {chips.length}
            </span>
          )}
          {menu === 'applied' && (
            <Pop anchor="bottom-right" className="w-56">
              <div className="flex flex-col gap-[7px] p-1">
                <span className={GROUP_LABEL}>filters</span>
                <BooleanRows state={state} onChange={onChange} hiddenDefaults={hiddenDefaults} />
                <div className="mt-0.5">
                  <FacetTrigger
                    label={facetLabel('status', state.statuses)}
                    active={state.statuses.size > 0}
                    title="filter by status"
                    onClick={() => setMenu('status')}
                  />
                </div>
                <FacetTrigger
                  label={facetLabel('type', state.types)}
                  active={state.types.size > 0}
                  title="filter by type"
                  onClick={() => setMenu('type')}
                />
              </div>
            </Pop>
          )}
          {menu === 'status' && (
            <Pop anchor="bottom-right" className="max-h-[80vh] w-[236px] overflow-y-auto">
              {statusBody}
            </Pop>
          )}
          {menu === 'type' && (
            <Pop anchor="bottom-right" className="max-h-[80vh] w-[236px] overflow-y-auto">
              {typeBody}
            </Pop>
          )}
        </div>
      </div>
    );
  }

  // ── the wide rail ──
  return (
    <div
      ref={wrap}
      className="flex h-full w-[216px] shrink-0 flex-col gap-4 border-r border-ink-850 px-3 py-3.5"
    >
      {/* The count anchor: the largest thing in the rail, replacing the
          easily-missed `13 of 214`. Both lines always — equal numbers included. */}
      <div className="flex flex-col items-start gap-0.5">
        <span
          className="text-[22px] font-semibold leading-none tracking-[-0.01em]"
          title={anchor.missing ? 'nothing matches' : undefined}
          style={{
            color: anchor.missing ? 'var(--color-danger)' : 'var(--color-ink-50)',
          }}
        >
          {anchor.shown}
        </span>
        <span className="text-xs text-ink-500">{anchor.sub}</span>
      </div>

      {searchInput(false)}

      <div className="flex flex-col gap-[7px]">
        <span className={GROUP_LABEL}>view</span>
        <Segmented
          value={view.mode}
          options={[
            { value: 'nested', label: 'nested', title: MODE_TITLE.nested },
            { value: 'tree', label: 'tree', title: MODE_TITLE.tree },
          ]}
          onPick={(mode) => onViewChange({ ...view, mode })}
        />
        {/* Only in tree mode, because nesting has no direction to run in and a
            control that does nothing where it is drawn is worse than one that
            is not there. */}
        {view.mode === 'tree' && (
          <Segmented
            value={view.direction}
            options={[
              { value: 'RIGHT', label: '→', title: DIRECTION_TITLE.RIGHT },
              { value: 'DOWN', label: '↓', title: DIRECTION_TITLE.DOWN },
            ]}
            onPick={(direction) => onViewChange({ ...view, direction })}
          />
        )}
        {/* Tree operations, not filters — grouping them under *view* is
            deliberate, and they never appear in the applied cluster. */}
        <div className="flex gap-1.5">
          <RailButton onClick={onCollapseAll} title="collapse every group on screen">
            collapse
          </RailButton>
          <RailButton onClick={onExpandAll} title="open every group on screen">
            expand
          </RailButton>
        </div>
        {activityToggle}
        {terminalToggle}
        {cameraLockToggle}
      </div>

      <div className="flex flex-col gap-[7px]">
        <span className={GROUP_LABEL}>filters</span>
        <BooleanRows state={state} onChange={onChange} hiddenDefaults={hiddenDefaults} />
        <div className="relative mt-0.5">
          <FacetTrigger
            label={facetLabel('status', state.statuses)}
            active={state.statuses.size > 0}
            title="filter by status"
            onClick={() => toggleMenu('status')}
          />
          {menu === 'status' && <Pop anchor="right">{statusBody}</Pop>}
        </div>
        <div className="relative">
          <FacetTrigger
            label={facetLabel('type', state.types)}
            active={state.types.size > 0}
            title="filter by type"
            onClick={() => toggleMenu('type')}
          />
          {menu === 'type' && <Pop anchor="right">{typeBody}</Pop>}
        </div>
      </div>

      {/* Pinned to the bottom: the single truth for what is filtering the
          graph, derived from the state above on every render. Chips stack —
          no overflow in the vertical placement. */}
      {(chips.length > 0 || canClear) && (
        <div className="mt-auto flex flex-col gap-[7px]">
          <span className={GROUP_LABEL}>applied {chips.length}</span>
          <div className="flex flex-col gap-1 rounded-md border border-ink-700 bg-ink-900 p-1.5">
            {chips.map((chip) => (
              <Chip
                key={chip.key}
                chip={chip}
                onDismiss={() => onChange(dismissChip(state, chip))}
              />
            ))}
            {canClear && (
              <ClearAll
                label="clear all"
                onClear={() => onChange(clearAllFilters(state, resting))}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
