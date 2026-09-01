import type { ReactNode } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useCanvasActions, useConnectingFrom, useDropTarget, useSpotlight } from './actions.js';
import type { OrkCardNode, OrkGroupNode, OrkNodeData } from './compose.js';
import { CHIP_MAX_WIDTH, chipLayout, containerHeaderHeight } from './geometry.js';
import { SPOTLIGHT_DIM } from './overlay.js';
import {
  PRESENCE_DOT_CLASS,
  PRESENCE_DOT_COLOR,
  PRESENCE_DOT_TITLE,
  collapseState,
  useNodePresence,
} from './presence.js';
import { ARCHIVED_COLOR, CATEGORY_COLOR, CATEGORY_ORDER, TYPE_COLOR, categoryColor } from './palette.js';
import type { StatusCounts } from './tree.js';
import type { MetaChip, NodeFacets } from './wayfinder.js';

/**
 * A card the filter kept only because something under it matched. It is on
 * screen because xyflow cannot place a child without its parent, not because it
 * is part of the answer — so it is drawn as the container it is: dashed, and
 * with its type and title muted to the colour of everything else that is not a
 * result. Drawing it like a match would make the filter overstate itself.
 */
const CONTEXT_COLOR = 'var(--color-ink-600)';

/**
 * The incoming anchor, drawn nowhere. Edges float — they meet the card wherever
 * the line to the other end crosses it — so this exists only because xyflow
 * refuses to draw an edge whose handle it cannot resolve. It is deliberately
 * id-less, which is what an edge carrying no handle id resolves to; the drop
 * target below carries an id so it can never take that role instead.
 */
const anchorClass = '!h-0 !w-0 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0';

/**
 * The outgoing anchor, and the grab point for drag-to-connect: a dot on the
 * card's right edge, faint until the pointer is on the card. Static at every
 * step — the spike's rule is that nothing on this canvas animates.
 */
const grabClass =
  '!h-2.5 !w-2.5 !border !border-ink-600 !bg-ink-700 !opacity-30 group-hover:!opacity-100';

/**
 * While a connection is being dragged, the whole card is the place to drop it.
 *
 * Inline, because every one of these overrides something xyflow's own stylesheet
 * sets on a positioned handle, and two of them cannot be overridden from a class
 * at all: the `transform` that centres a handle on its edge is a different CSS
 * property from Tailwind's translate utilities, and the default border radius
 * makes a handle an ellipse — which would leave the card's corners undroppable.
 */
const dropStyle = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  transform: 'none',
  borderRadius: 8,
  border: 0,
  background: 'transparent',
  opacity: 0,
} as const;

/**
 * The drop target, mounted only for the duration of someone else's connection
 * drag: a handle takes pointer events, so one that covered the card permanently
 * would swallow every click the card already answers — select, drill in,
 * collapse. xyflow prefers the handle under the cursor over the nearest one, so
 * a card inside a group still wins over the group's own cover.
 *
 * Dropping a connection back on its own source is refused where every other
 * gesture is refused — in `writer.ts` — but there is no reason to offer the
 * target either.
 */
function DropTarget({ id }: { id: string }) {
  const from = useConnectingFrom();
  if (!from || from === id) return null;
  return <Handle type="target" id="drop" position={Position.Left} style={dropStyle} />;
}

/**
 * What a collapsed group shows instead of the subtree it is hiding: how much is
 * in there and what state it is in. Static swatches — the spike's rule is that
 * state is colors and glyphs, never motion.
 *
 * The count is of the *filtered* subtree, so it is exactly what expanding this
 * card reveals — and when a filter is holding some of them back, the real total
 * follows it in a quieter colour. A badge that kept saying 12 while expanding
 * showed 3 would be the one thing a filter must not do.
 *
 * Swatches are per **category**, because there is no longer one status list to
 * have four of: each type declares its own names, so a badge over a mixed group
 * would otherwise carry a swatch for `done` beside one for `filed` beside one
 * for `ruled` — three colours for one fact. Archived comes last and is counted
 * on its own axis: a node put away still carries the outcome it reached, so it
 * is in both its category's count and this one, and the swatches deliberately
 * do not sum to the total.
 */
function StatusBadge({ counts, hidden }: { counts: StatusCounts; hidden: number }) {
  return (
    <span className="flex items-center gap-1 rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-ink-200">
      <span>{counts.total}</span>
      {hidden > 0 && (
        <span style={{ color: CONTEXT_COLOR }} title={`${hidden} more hidden by the filter`}>
          /{counts.total + hidden}
        </span>
      )}
      {CATEGORY_ORDER.filter((category) => counts.byCategory[category] > 0).map((category) => (
        <span key={category} className="flex items-center gap-0.5" title={category}>
          <span
            className="inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: CATEGORY_COLOR[category] }}
          />
          <span className="text-ink-400">{counts.byCategory[category]}</span>
        </span>
      ))}
      {counts.archived > 0 && (
        <span
          className="flex items-center gap-0.5"
          title={`${counts.archived} archived — counted again in its own state above`}
        >
          <span
            className="inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: ARCHIVED_COLOR }}
          />
          <span className="text-ink-400">{counts.archived}</span>
        </span>
      )}
    </span>
  );
}

/** Stops the click reaching xyflow, which would select or drill into the node. */
function swallow(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

/**
 * Relations whose far end the filter removed.
 *
 * They are not drawn, and this is why they are not lost. A relation into a
 * *collapsed* group lifts onto the group and stays a line, honestly — the group
 * really does contain the far end. A relation into a *filtered-out* node has no
 * such stand-in: the nearest surviving ancestor may itself only be on screen as
 * a container, and drawing the line onto it would credit it with a relation it
 * does not have. So the line goes and the count stays, on the end still
 * standing: "this is blocked by something you filtered out" is exactly the
 * thing a view must not quietly drop.
 */
function OutsideViewChip({ count }: { count: number }) {
  return (
    <span
      className="rounded bg-ink-800 px-1.5 py-0.5 text-ink-400"
      title={`${count} relation${count === 1 ? '' : 's'} to nodes outside this view`}
    >
      ⇢ {count} outside
    </span>
  );
}

/**
 * One `meta:` entry the repo's config asked to see.
 *
 * The width cap is not cosmetic. Every other chip in this strip has text this
 * file wrote, so the size estimate could be tuned to it; a meta value is
 * whatever the repo put in the file, and one long enough to push a two-chip row
 * onto three is a card drawn taller than the box measured for it. The cap is
 * the number `CHIPS_PER_ROW` is derived from, so it comes from `geometry.ts`
 * rather than from a class that happens to agree with it. The full value is
 * still on the tooltip.
 *
 * `overflow-hidden` is what makes that cap true of the ink rather than only of
 * the box. The key cannot shrink to nothing — it is the label, and half a chip
 * reading "…-owner" says less than none — so a long enough key used to paint
 * straight through the capped box: measured at 181px of text in a 96px chip,
 * which crosses the card's own border once the key passes about forty
 * characters. Capped and clipped, a chip is 96px of paint as well as 96px of
 * layout, which is the premise `CHIPS_PER_ROW` rests on.
 */
function MetaChipView({ chip }: { chip: MetaChip }) {
  return (
    <span
      className="flex items-center gap-1 overflow-hidden rounded bg-ink-800 px-1.5 py-0.5"
      style={{ maxWidth: CHIP_MAX_WIDTH }}
      title={`${chip.key}: ${chip.value}`}
    >
      <span className="max-w-[65%] shrink-0 truncate text-ink-400">{chip.key}</span>
      <span className="truncate text-ink-200">{chip.value}</span>
    </span>
  );
}

/**
 * The chips the strip had no room for.
 *
 * What it replaces was the strip running off the edge of its box, and — once
 * that was clipped — a chip cut in half at the border, which hid the value and
 * the fact that anything followed it. This says the second part out loud. Same
 * language as "3/12" on a status badge and "n filtered" on a card the filter
 * emptied: the canvas draws what it has room for and never implies that is all
 * there is. The full set is on the node's panel.
 */
function MoreChip({ count }: { count: number }) {
  return (
    <span
      className="rounded bg-ink-800 px-1.5 py-0.5 text-ink-400"
      title={`${count} more chip${count === 1 ? '' : 's'}; the panel has all of them`}
    >
      +{count}
    </span>
  );
}

/**
 * The chips a strip carries, in the order they are drawn — which is also the
 * order they survive in. The node's own state first, then the keys the repo
 * configured, then the filter's own chrome, so the first thing to fall off the
 * end is the thing least about the node. `superseded` sits inside the state
 * run, which is why it is never the chip that falls.
 *
 * One list, drawn by the leaf card and by the container header alike. The
 * header used to leave out supersession and the PR binding, and a node does not
 * stop being superseded by acquiring a child — the honest-counts rule that put
 * a `+n` on the end of this strip is the same rule that says a container may
 * not quietly drop its own state.
 *
 * `chipCount` in `geometry.ts` counts this same list without building it, which
 * is how the estimate knows how many rows to reserve before anything renders.
 * The two agreeing is not obvious, so a test crosses the whole corpus.
 */
function stripChipsOf(data: {
  snap: OrkNodeData['snap'];
  facets: NodeFacets;
  chips: readonly MetaChip[];
  hiddenRelations: number;
}): ReactNode[] {
  const { snap, facets, chips, hiddenRelations } = data;
  const out: ReactNode[] = [];
  if (facets.needsMe) out.push(<NeedsMeChip key="needs-me" />);
  if (snap.derived.blocked) out.push(<BlockedChip key="blocked" count={facets.blockedBy} />);
  if (snap.derived.superseded) {
    out.push(
      <span key="superseded" className="rounded bg-ink-800 px-1.5 py-0.5 text-type-decision">
        ↯ superseded
      </span>,
    );
  }
  if (snap.fm.bindings?.pr) {
    out.push(
      <span key="pr" className="rounded bg-ink-800 px-1.5 py-0.5 text-ink-200">
        PR #{snap.fm.bindings.pr}
      </span>,
    );
  }
  for (const chip of chips) out.push(<MetaChipView key={`meta:${chip.key}`} chip={chip} />);
  if (hiddenRelations > 0) out.push(<OutsideViewChip key="outside" count={hiddenRelations} />);
  return out;
}

/**
 * A wrapping strip of chips, bounded by the same budget the size estimate
 * reserved, with a `+n` in the last place when the budget could not hold
 * everything. Nothing here clips: every chip is drawn whole or not at all.
 */
function ChipStrip({ items, className }: { items: ReactNode[]; className: string }) {
  if (items.length === 0) return null;
  const { shown, overflow } = chipLayout(items.length);
  return (
    <div className={className}>
      {items.slice(0, shown)}
      {overflow > 0 && <MoreChip count={overflow} />}
    </div>
  );
}

/**
 * A card whose children the filter took, rather than a collapse. It looks like
 * a leaf and is not one, so it says so — with no expand control, because there
 * is nothing here that expanding would bring back.
 */
function FilteredChip({ count }: { count: number }) {
  return (
    <span
      className="ml-auto rounded bg-ink-800 px-1.5 py-0.5 text-[10px]"
      style={{ color: CONTEXT_COLOR }}
      title={`${count} node${count === 1 ? '' : 's'} inside, hidden by the filter`}
    >
      {count} filtered
    </span>
  );
}

/**
 * What a card that is about to receive a dragged node looks like: a plain
 * colour swap, no transition, no glow. It matters more than it looks: a drop
 * onto open canvas now does nothing at all, so this outline is how the gesture
 * says in advance whether releasing here will mean anything.
 */
const DROP_TARGET_COLOR = 'var(--color-status-active)';

/**
 * The frontier accent: the open questions nothing is holding up.
 *
 * An accent rather than a chip, and for a reason that outlives this feature —
 * frontier is the state you look for by *scanning*, from far enough out that
 * ten-pixel text is a smudge. A ring and a thicker left bar survive that zoom;
 * a badge does not. It also costs no height, which keeps the card estimate
 * exactly where it was.
 */
const READY_COLOR = 'var(--color-ready)';

/**
 * A tier above the frontier accent, for the frontier tickets that are waiting
 * on a person rather than on a session. Amber against the frontier's teal, and
 * the only chip on a card that is filled rather than outlined — because the
 * question it answers is "is anything waiting on me?", asked while scanning
 * a canvas of a hundred cards, and a subtle answer to that is a wrong one.
 */
const NEEDS_ME_COLOR = 'var(--color-needs-me)';

/**
 * The loud half of the treatment. In the badge strip rather than the header
 * row, which is the difference between a chip that is measured and one that is
 * not: the strip is what `cardSize` counts, and the header row has a fixed
 * budget that a wrapped line would silently overrun.
 */
function NeedsMeChip() {
  return (
    <span
      className="rounded px-1.5 py-0.5 font-medium"
      style={{ background: NEEDS_ME_COLOR, color: 'var(--color-ink-950)' }}
      title="flagged for a person, and nothing is blocking it"
    >
      needs you
    </span>
  );
}

/**
 * The live-session dot: an atc worker is on this node, and this is its state.
 *
 * On the card's top-right corner, outside the flow, so it costs the size
 * estimate nothing — presence changes must never re-lay the canvas out. The
 * colour is the whole signal and it is STATIC: no pulse, no transition, per
 * the standing rule that nothing on this canvas animates (the WKWebView
 * spike). Three classes only — working, needs-attention, idle — because raw
 * state pass-through was ruled out (`01m1eb007s`): it couples the canvas to
 * atc's vocabulary and reads noisy at canvas scale. The raw string and the
 * session's lastMsg live in the node menu's chip, where the reader asked.
 *
 * Renders nothing for an untethered node — and for EVERY node while the
 * daemon's atc connection is down, which is the store's rule, not this one's:
 * an unverified table draws no dots.
 */
function PresenceDot({ id }: { id: string }) {
  const presence = useNodePresence(id);
  if (!presence) return null;
  const cls = collapseState(presence.state);
  return (
    <span
      className={PRESENCE_DOT_CLASS}
      title={PRESENCE_DOT_TITLE[cls]}
      style={{ background: PRESENCE_DOT_COLOR[cls] }}
    />
  );
}

/**
 * How much of a blocked card is left. Dimmer than an ordinary card and brighter
 * than an archived one (0.55), because blocked is a state the graph can leave
 * on its own — the moment the blocker closes — and archived is not.
 */
const BLOCKED_OPACITY = 0.7;

/**
 * Blocked, and by how many.
 *
 * The count is the part worth having: "blocked" alone says to look elsewhere,
 * "blocked by 3" says how far away the work is. They are open blockers only —
 * a blocker that reached done or archived has stopped blocking and is already
 * out of the derivation — so the number falls as the graph is worked.
 */
function BlockedChip({ count }: { count: number }) {
  return (
    <span
      className="rounded bg-ink-800 px-1.5 py-0.5"
      style={{ color: 'var(--color-danger)' }}
      title={`${count} unfinished node${count === 1 ? '' : 's'} blocks this one`}
    >
      🔒 blocked by {count}
    </span>
  );
}

/**
 * One node card: a leaf, or a group that is currently collapsed. Styling is
 * static by design — the spike proved perpetual repaint (dash-offset animation)
 * drowns WKWebView; relation kinds and states are colors and glyphs.
 */
export function NodeCard({ id, data, selected }: NodeProps<OrkCardNode>) {
  const {
    snap,
    counts,
    collapsed,
    container,
    context,
    hiddenDescendants,
    hiddenRelations,
    chips,
    facets,
  } = data;
  const { toggleCollapse } = useCanvasActions();
  const typeColor = context ? CONTEXT_COLOR : (TYPE_COLOR[snap.fm.type] ?? 'var(--color-ink-400)');
  // The flag, not the status. Archiving stopped overwriting the outcome, so a
  // dropped node that was put away is dimmed *and* still says `dropped` —
  // reading the word here again would dim nothing on migrated data.
  const archived = snap.derived.archived;
  const receiving = useDropTarget() === id;
  // Tree mode's spotlight. Null at rest and in nested mode, so this whole line
  // is false everywhere the overlay is not running.
  const spotlight = useSpotlight();
  const shadowed = spotlight !== null && !spotlight.has(id);
  // Suppressed on a context card for the same reason its type and title are
  // muted there: it is on screen to hold a child up, not as an answer, and a
  // ready ring around it would have the filter overstating its own result.
  const accent = context
    ? null
    : facets.needsMe
      ? NEEDS_ME_COLOR
      : facets.frontier
        ? READY_COLOR
        : null;
  const edgeColor = receiving
    ? DROP_TARGET_COLOR
    : selected
      ? typeColor
      : (accent ?? 'var(--color-ink-700)');
  return (
    <div
      className="group relative w-60 rounded-lg border bg-ink-900 px-3 py-2 shadow-md"
      // Longhands throughout. Mixing `borderColor` with `borderLeftColor` leaves
      // the accent stripe's colour depending on which React applies last, and
      // React warns about that conflict on every rerender.
      style={{
        borderTopColor: edgeColor,
        borderRightColor: edgeColor,
        borderBottomColor: edgeColor,
        borderLeftColor: receiving ? DROP_TARGET_COLOR : (accent ?? typeColor),
        // Widening the left bar rather than the whole border: the card is
        // `w-60` with `box-sizing: border-box`, so a wider left edge eats 2px of
        // interior and changes no outside dimension the estimate knows about.
        borderLeftWidth: accent ? 5 : 3,
        borderStyle: context ? 'dashed' : 'solid',
        // The spotlight wins outright rather than multiplying: an archived card
        // at 0.55 of a quarter is a card that is not there, and the point of
        // this fade is to keep the surroundings readable while the answer is
        // somewhere else.
        opacity: shadowed
          ? SPOTLIGHT_DIM
          : archived
            ? 0.55
            : facets.blockedBy > 0
              ? BLOCKED_OPACITY
              : 1,
      }}
    >
      {/* The selection, made unmissable: a pulsing type-coloured ring just
          outside the card. Fully outside — `-inset-1` past a 3px border — so
          it overlaps no content, and pointer-blind so it steals no click. */}
      {selected && !context && (
        <div
          aria-hidden
          className="ork-selected-ring pointer-events-none absolute -inset-1 rounded-[12px] border-2"
          style={{
            borderColor: typeColor,
            boxShadow: `0 0 14px 2px color-mix(in oklch, ${typeColor} 60%, transparent)`,
          }}
        />
      )}
      <PresenceDot id={id} />
      <Handle type="target" position={Position.Top} className={anchorClass} />
      <DropTarget id={id} />
      <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-ink-400">
        <span style={{ color: typeColor }}>{snap.fm.type}</span>
        {/* The word is the type's own — `ruled`, `filed`, `done` — and the
            colour is its category, so two types saying the same thing in two
            words still look like one state. */}
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ background: categoryColor(snap.derived.category) }}
        />
        <span>{snap.fm.status}</span>
        {/* Archived is the other axis and dimming alone cannot say which axis
            faded the card — blocked dims it too. One glyph, and the status
            beside it still reads as whatever the node actually reached. */}
        {archived && <span title="archived">📦</span>}
        {/* A card with children under it, whether or not they are on screen.
            Collapsed, that is any card in either mode. Expanded, it is a
            parent in tree mode — nested mode draws those as `GroupCard` and
            never reaches this branch — and the badge is the subtree count the
            box used to carry in its header. The control costs no height either
            way: it sits in this row, which `cardSize` already measures. */}
        {collapsed || container ? (
          <button
            type="button"
            className="ml-auto flex items-center gap-1 rounded hover:bg-ink-800"
            onClick={(event) => {
              swallow(event);
              toggleCollapse(snap.fm.id);
            }}
            title={collapsed ? 'expand group' : 'collapse group'}
          >
            <span className="text-ink-400">{collapsed ? '▸' : '▾'}</span>
            <StatusBadge counts={counts} hidden={hiddenDescendants} />
          </button>
        ) : (
          hiddenDescendants > 0 && <FilteredChip count={hiddenDescendants} />
        )}
      </div>
      <div className="mt-1 text-sm leading-snug" style={{ color: context ? 'var(--color-ink-400)' : 'var(--color-ink-50)' }}>
        {snap.fm.title}
      </div>
      <ChipStrip
        className="mt-1 flex flex-wrap gap-1 text-[10px]"
        items={stripChipsOf({ snap, facets, chips, hiddenRelations })}
      />
      <Handle
        type="source"
        position={Position.Right}
        className={grabClass}
        title="drag to relate this to another node"
      />
    </div>
  );
}

/**
 * An expanded group: a container its children are laid out inside.
 *
 * The header is drawn inside the box's own top edge, in the band
 * `CONTAINER_PADDING.top` holds clear of the children. It used to hang above
 * the box as one flex row, which cost the title twice over: the row was free of
 * the box's width, so it ran past the right border whenever the chips stacked
 * up, and the title was the only item in it with `min-width: 0` to give, so the
 * chips took the title's width before their own. A container with a couple of
 * meta chips drew its title at nothing at all.
 *
 * So the title gets a line of its own, at the size a leaf card draws its title:
 * on a map where every resolved decision is a container, the question is the
 * one thing on the node worth reading. The row above it holds everything that
 * used to crowd it out and is clipped to the box, never wrapped — a header that
 * grew a row would be a header taller than the padding reserved for it.
 */
export function GroupCard({ id, data, selected }: NodeProps<OrkGroupNode>) {
  // A ticket with something filed under it is still a ticket, so it draws the
  // same facets — the container is just where it happens to be drawn today.
  const { snap, counts, context, hiddenDescendants, hiddenRelations, chips, facets } = data;
  const { toggleCollapse } = useCanvasActions();
  const typeColor = context ? CONTEXT_COLOR : (TYPE_COLOR[snap.fm.type] ?? 'var(--color-ink-400)');
  const receiving = useDropTarget() === id;
  // Built before the header, because how tall the header is depends on how many
  // rows this needs — the same number ELK was handed for this container.
  const strip = stripChipsOf({ snap, facets, chips, hiddenRelations });
  const accent = context
    ? null
    : facets.needsMe
      ? NEEDS_ME_COLOR
      : facets.frontier
        ? READY_COLOR
        : null;
  return (
    <div
      className="group relative h-full w-full rounded-xl border"
      style={{
        borderColor: receiving
          ? DROP_TARGET_COLOR
          : selected
            ? typeColor
            : (accent ?? 'var(--color-ink-800)'),
        borderStyle: context ? 'dashed' : 'solid',
        background: receiving
          ? 'color-mix(in oklch, var(--color-status-active) 8%, var(--color-ink-900))'
          : 'color-mix(in oklch, var(--color-ink-900) 45%, transparent)',
      }}
    >
      {/* Same unmissable selection as the leaf card, sized to the container. */}
      {selected && !context && (
        <div
          aria-hidden
          className="ork-selected-ring pointer-events-none absolute -inset-1 rounded-[16px] border-2"
          style={{
            borderColor: typeColor,
            boxShadow: `0 0 14px 2px color-mix(in oklch, ${typeColor} 60%, transparent)`,
          }}
        />
      )}
      <PresenceDot id={id} />
      <Handle type="target" position={Position.Top} className={anchorClass} />
      <DropTarget id={id} />
      <div
        className="absolute inset-x-0 top-0 flex flex-col gap-0.5 overflow-hidden rounded-t-[11px] px-2.5 pt-1.5 pb-1"
        style={{
          height: containerHeaderHeight(snap.fm.title, strip.length),
          // A step up from the box's own translucent fill rather than a border:
          // it separates the header from the interior without spending a pixel
          // the height arithmetic would have to account for.
          background: 'color-mix(in oklch, var(--color-ink-900) 92%, transparent)',
        }}
      >
        {/* Identity only, on one row that never wraps: the collapse control,
            what this is, and how much is inside. If anything has to give it is
            the type name, which ellipsises — everything else here is a shape
            rather than a word, and half a status badge would be a lie. */}
        <div className="flex h-5 items-center gap-1.5 text-[10px] leading-4 [&>*]:shrink-0">
          <button
            type="button"
            className="text-ink-400 hover:text-ink-50"
            onClick={(event) => {
              swallow(event);
              toggleCollapse(snap.fm.id);
            }}
            title="collapse group"
          >
            ▾
          </button>
          <span
            className="!shrink truncate uppercase tracking-wide"
            style={{ color: typeColor }}
          >
            {snap.fm.type}
          </span>
          <span
            className="inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: categoryColor(snap.derived.category) }}
          />
          {snap.derived.archived && <span title="archived">📦</span>}
          <StatusBadge counts={counts} hidden={hiddenDescendants} />
        </div>
        {/* `line-clamp-2` and `containerTitleLines` are the same cap said to
            the browser and to the estimate; a third line would be drawn over
            the first row of children. */}
        <div
          className="line-clamp-2 text-sm leading-snug"
          style={{ color: context ? 'var(--color-ink-400)' : 'var(--color-ink-50)' }}
          title={snap.fm.title}
        >
          {snap.fm.title}
        </div>
        {/* The same wrapping strip a leaf card draws, on the same budget. It
            used to be crammed into the identity row and clipped at the border,
            which is how a chip came to read "claimed cl…". */}
        <ChipStrip className="flex flex-wrap gap-1 text-[10px] leading-4" items={strip} />
      </div>
      <Handle
        type="source"
        position={Position.Right}
        className={grabClass}
        title="drag to relate this group to another node"
      />
    </div>
  );
}
