# Handoff: Filter bar → left rail

## Overview

The Ork canvas filter bar is today a single horizontal row of ~12 equal-weight
pills spanning the full window width: collapse/expand, search, status, type, four
boolean toggles, the focus chip, clear, a small result count, and the
nested/tree layout switch stranded on the far right.

Three problems drove this redesign:

1. **No grouping** — view controls, filters, and layout mode all look identical.
2. **Too many controls in one row** — nothing can be scanned; the row just runs on.
3. **nested / tree is stranded** at the opposite end of the bar from everything it relates to.

The redesign replaces the top bar with a **216px left rail** holding the result
count as its anchor, search, a labelled *view* group, a labelled *filters* group,
and an **applied cluster** pinned to the bottom that gathers every active filter
in one place. The rail collapses to a 52px icon strip at narrow widths, where the
applied cluster moves to a thin row above the canvas.

## About the Design Files

The files in this bundle are **design references created in HTML** — static
prototypes showing intended structure and styling, not production code to copy.
The task is to **recreate these designs in the Ork app's existing environment**
(React + the @ork/app component library, the shipped Tailwind utility subset,
CSS custom-property tokens, WKWebView host), replacing the current `FilterBar`
component and its host layout.

Do not lift the prototype's ad-hoc class names or literal `oklch()` values — map
every value to the existing `--color-ink-*`, `--color-type-*` and
`--color-status-*` tokens (they are the same numbers; see Design Tokens).

## Fidelity

**High-fidelity.** Sizes, colors, radii, row heights and spacing are the intended
final values, drawn at real widths (1400px page, 640px narrow frame, 216px rail,
236px dropdowns). Recreate them closely.

Deliberately unspecified: the filter state store (already exists), how counts are
computed, and animation of the rail collapse.

## Screens / Views

### 1. Rail — wide (default)

**Layout.** The rail replaces the filter bar entirely. It sits to the **left of the
breadcrumb and canvas**, full height, `width: 216px`, `flex: none`, 1px right
border `ink-900` oklch(0.2 0.012 260), `padding: 14px 12px`, vertical flex with
`gap: 16px`. The breadcrumb row and canvas occupy the remaining width.

Contents top to bottom:

**a. Count anchor.** The largest thing in the rail — this is the redesign's focal
point, replacing today's easily-missed `13 of 214`. Vertical stack, `gap: 2px`,
left-aligned: the filtered number at **22px / 1, weight 600, letter-spacing
-0.01em**, `ink-50` oklch(0.95 0.005 260); below it `of 214 nodes` at 12px,
`ink-500` oklch(0.55 0.019 260). When no filters are applied the two numbers are
equal — still show both lines.

**b. Search field.** Full rail width, height 26px, background `ink-900`
oklch(0.2 0.012 260), 1px border `ink-800` oklch(0.28 0.016 260), radius 5px,
`padding: 0 10px`, placeholder 12px `ink-600` oklch(0.47 0.019 260). A `/`
keyboard hint sits right-aligned inside: mono 10px, `ink-700`
oklch(0.35 0.018 260), 1px border `ink-800`, radius 3px, `padding: 0 4px`.

**c. View group.** Label `view` — mono 10px, `letter-spacing: 0.09em`, uppercase,
`ink-600` oklch(0.47 0.019 260). Group is a vertical flex, `gap: 7px`. Contains:
- **Layout switch** — full-width segmented control, height 26px, track background
  `ink-900`, 1px border `ink-800`, radius 5px, `padding: 2px`; two equal-flex
  segments, centered, 12px. Active: background `ink-800` oklch(0.28 0.016 260),
  text `ink-50`. Inactive: `ink-500`. Labels `nested` / `tree`. **This is the fix
  for the stranded control — it now sits with the other view controls.**
- **collapse / expand** — two equal-width buttons side by side, `gap: 6px`,
  height 26px, 1px border `ink-800`, radius 5px, 12px `ink-400`
  oklch(0.62 0.02 260), centered labels `collapse` / `expand`. These are tree
  operations, not filters — grouping them under *view* is deliberate.

**d. Filters group.** Same label treatment (`filters`), `gap: 7px`. Contains:
- **Four boolean rows** — `frontier`, `needs you`, `hide archived`, `hide session`.
  Each a 24px flex row, `gap: 9px`: a 13×13 checkbox (1px border `ink-600`
  oklch(0.47 0.019 260), radius 3px) then a 12.5px label. Off: label `ink-400`
  oklch(0.62 0.02 260). On: label `ink-50` oklch(0.95 0.005 260), checkbox filled
  `ink-800` oklch(0.28 0.016 260) with border `ink-400` oklch(0.62 0.02 260) and a
  check glyph. Real checkboxes replace pills here because these are independent
  booleans, not a mutually exclusive set.
- **status / type triggers** — full-width, height 26px, 1px border `ink-800`,
  radius 5px, label left, 8px ▾ caret right (`justify-content: space-between`),
  `margin-top: 2px` on the first. Label reads back the selection:
  `status: any` when unset, `status: active` when one is chosen, `status: 3` when
  several. Active trigger takes the filled treatment (background `ink-800`,
  border `ink-700`, text `ink-50`).

**e. Applied cluster.** Pinned to the bottom of the rail with `margin-top: auto`.
Label `applied 3` (mono 10px, uppercase, `ink-600`) above a container:
background `ink-900` oklch(0.2 0.012 260), 1px border `ink-700`
oklch(0.35 0.018 260), radius 6px, `padding: 6px`, vertical flex `gap: 4px`.

Each applied filter is a chip: height 22px, background `ink-800`
oklch(0.28 0.016 260), radius 4px, `padding: 0 5px 0 9px`, label 11.5px `ink-50`,
`justify-content: space-between` with a dismiss ✕ (11px, `ink-500`
oklch(0.55 0.019 260)) at the right. Below the chips, a centered `clear all`:
11.5px `ink-500`, 1px dotted bottom border `ink-700`.

**The focus chip** (`focused feature requests`) renders here and **only** here.
Its `focused` prefix is `ink-400` oklch(0.62 0.02 260), the target name `ink-50`.
Focus is set by clicking a node on the canvas, never from this rail — the chip is
purely a readout plus a dismiss, and it is **absent whenever nothing is focused**.

### 2. Rail — narrow (collapsed strip)

At narrow widths the rail collapses to **52px**, `padding: 14px 8px`,
`align-items: center`, `gap: 14px`:

- **Count** — just the filtered number, 18px / 1, weight 600, `ink-50`. The
  `of 214` line drops.
- **Search** — 30px square icon button (⌕), 1px border `ink-800`, radius 5px.
  Opens search as a popover anchored to the strip.
- **View pair** — two 30px square buttons stacked, `gap: 6px`: layout mode
  (active state filled) and collapse/expand.
- **Filter pair** — two 30px square buttons stacked for `frontier` and `needs you`
  (the two most-reached filters).
- **Applied button** — pinned bottom (`margin-top: auto`), 30px square, filled
  active treatment, with a **count badge**: 14px circle, background
  `--color-type-feature` oklch(0.72 0.16 250), text `ink-950` oklch(0.16 0.01 260),
  9px weight 600, offset `top: -4px; right: -4px`. Opens the full filter set as a
  popover.

The **applied cluster moves out of the rail** into a horizontal row directly under
the breadcrumb, above the canvas: same container styling, chips laid out
horizontally with `gap: 5px`, leading mono label `applied`, trailing `clear`,
wrapping when needed. Active filters must never be hidden behind a popover.

Substitute the app's real icon set for ⌕ / layout / collapse / frontier / needs-you
/ settings glyphs — the prototype uses placeholder text glyphs.

### 3. Status dropdown (refined)

Popover anchored to the rail's status trigger. Width **236px**, background
`ink-900` oklch(0.2 0.012 260), 1px border `ink-700` oklch(0.35 0.018 260),
radius 7px, `padding: 5px`, shadow `0 14px 36px oklch(0.1 0.01 260 / 0.7)`.
All 15 statuses fit **without scrolling** — that is the point of the 26px row.

Four category groups in order **todo, active, done, dropped**, separated by a
1px `ink-850` oklch(0.24 0.014 260) rule with `margin: 4px 6px`.

**Group header** — 24px row, `padding: 0 8px`, `gap: 8px`: a 6px dot in the
category colour, the category name (mono 10px, `letter-spacing: 0.09em`,
uppercase, `ink-500` oklch(0.55 0.019 260)), then right-aligned `all` (10.5px,
sentence case, no tracking, `ink-600` oklch(0.47 0.019 260)) which **selects every
status in that group** — the common case is "everything active".

**Option row** — 26px, `padding: 0 8px`, radius 4px, `gap: 9px`: a 13×13 checkbox
(1px `ink-600`, radius 3px), the status word (12.5px, `ink-200`
oklch(0.82 0.015 260)), then a right-aligned node count (mono 10.5px, `ink-600`).
Selected row: background `ink-850` oklch(0.24 0.014 260), label `ink-50`, and the
checkbox **filled with its category colour** (background and border both).

Per-item colour dots are **removed** — the category header carries the colour once,
and selection carries it again in the checkbox. Today's menu paints it three times.

**Footer** — `padding: 6px 8px 2px`, space-between: `n selected` (11.5px,
`ink-500`) and `clear` (dotted underline).

Statuses by category: todo — todo, planned, proposed. active — active, draft,
deciding. done — done, living, filed, closed, ruled. dropped — dropped, retired,
moot. A count of 0 stays visible, greyed.

### 4. Type dropdown (refined)

Same popover shell, same 26px rows, same footer. **Flat list, no categories** —
one header row reading `types` with a single `all`.

Each row: checkbox, then a **6px dot in the type's own colour**, then the label,
then the count. Selected: checkbox filled with the type colour. Today's type menu
has no colour at all, even though every type has a token and the canvas nodes are
already coloured by it — the menu should read as the legend.

Order as built: feature, bug, spike, doc, research, session, group, decision.
**Open question:** sort by count instead — `session` and `doc` dominate the graph.

## Interactions & Behavior

- **Search** — `/` focuses it from anywhere on the canvas. Filters as you type
  (debounced); the count anchor updates live. A non-empty query appears in the
  applied cluster as a `search: "…"` chip.
- **Boolean filters** — immediate toggle, no apply step. Each turning on adds a
  chip to the applied cluster; dismissing the chip turns it off. The two
  representations are one state.
- **status / type** — multi-select, applied immediately on each click; the popover
  stays open. Trigger label reads back the selection. Closes on outside click or
  Escape. `all` on a group toggles the whole group (if all are selected, it clears them).
- **Applied cluster** — the single truth for what is filtering the graph. Every chip
  dismissible; `clear all` resets every filter **except focus**, which is canvas
  state — decide explicitly whether `clear all` also drops focus (recommend: no,
  and keep the focus chip individually dismissible).
- **Focus** — set only by clicking a node on the canvas. The chip appears in the
  applied cluster when focused and is absent otherwise. Dismissing it unfocuses.
- **collapse / expand all** — act on the tree, not the filters. Never appear in the
  applied cluster.
- **Count anchor** — filtered count over total. Both numbers reflect current
  filters; only the first changes.
- **Overflow** (applied cluster, horizontal placement only) — beyond 3 chips,
  collapse the remainder into a `+3 more ▾` chip: background `ink-850`
  oklch(0.24 0.014 260), text `ink-400` oklch(0.62 0.02 260), opening the full list
  in a popover. In the vertical rail placement chips simply stack; no overflow.
- **Rail collapse** — driven by available width, not a user toggle. Threshold is
  the app's call; the prototype shows the strip at a 640px frame.
- **Hover** — one step up the ink ramp on all rail controls (`ink-800 → ink-700`
  background); dropdown option rows take the `ink-850` row background on hover.

## State Management

| State | Type | Notes |
| --- | --- | --- |
| `query` | string | debounced; drives search chip |
| `statuses` | string[] | multi-select, 15 possible |
| `types` | string[] | multi-select, 8 possible |
| `frontier` | boolean | |
| `needsMe` | boolean | "needs you" |
| `hideArchived` | boolean | on by default today |
| `hideSession` | boolean | on by default today |
| `focusedNodeId` | string \| null | **owned by the canvas**, not the rail |
| `layout` | `'nested' \| 'tree'` | view state |
| `openMenu` | `'status' \| 'type' \| null` | one popover at a time |
| `railCollapsed` | boolean | derived from width |
| `counts` | `{ filtered, total }` + per-status / per-type | for the anchor and dropdown counts |

The applied cluster is **derived**, not stored: it is a projection of the above.
Do not keep a second list of applied filters in sync.

Per-status and per-type counts should be computed against the *other* active
filters, not the whole graph, so the numbers predict the result of clicking.
If that is expensive, count against the unfiltered graph and say so — but be consistent.

## Design Tokens

**Surfaces & text**

| Token | Value | Used for |
| --- | --- | --- |
| `--color-ink-950` | oklch(0.16 0.01 260) | app background, badge text |
| `--color-ink-900` | oklch(0.2 0.012 260) | search field, segmented track, popover fill, applied container, rail border |
| `--color-ink-850` | oklch(0.24 0.014 260) | selected option row, group rules, overflow chip |
| `--color-ink-800` | oklch(0.28 0.016 260) | control borders, active control fill, applied chips |
| `--color-ink-700` | oklch(0.35 0.018 260) | popover border, applied container border, key hint |
| `--color-ink-600` | oklch(0.47 0.019 260) | group labels, checkbox borders, counts, placeholder |
| `--color-ink-500` | oklch(0.55 0.019 260) | secondary labels, inactive segment, dismiss ✕, carets |
| `--color-ink-400` | oklch(0.62 0.02 260) | control labels, checked checkbox border, focus prefix |
| `--color-ink-200` | oklch(0.82 0.015 260) | dropdown option labels |
| `--color-ink-50` | oklch(0.95 0.005 260) | count anchor, active labels, chip text |

**Status categories** — `--color-status-todo` oklch(0.65 0.02 260),
`--color-status-active` oklch(0.75 0.15 150), `--color-status-done`
oklch(0.6 0.1 250), `--color-status-dropped` oklch(0.58 0.07 40),
`--color-status-archived` oklch(0.45 0.01 260).

**Node types** — `--color-type-feature` oklch(0.72 0.16 250), `--color-type-bug`
oklch(0.68 0.19 10), `--color-type-spike` oklch(0.7 0.14 285), `--color-type-doc`
oklch(0.75 0.1 160), `--color-type-research` oklch(0.78 0.14 85),
`--color-type-session` oklch(0.65 0.05 260), `--color-type-group`
oklch(0.6 0.03 260), `--color-type-decision` oklch(0.7 0.17 320).
`--color-type-feature` also serves as the narrow-strip badge fill.

**Typography.** System sans (`--font-sans`) throughout except group labels, key
hints, counts and the applied-cluster label, which use `--font-mono`.

| Role | Size / line-height | Weight | Tracking |
| --- | --- | --- | --- |
| Count anchor (wide) | 22 / 1 | 600 | -0.01em |
| Count anchor (narrow) | 18 / 1 | 600 | — |
| Count sublabel | 12 | 400 | — |
| Control label | 12 | 400 | — |
| Filter row label | 12.5 | 400 | — |
| Dropdown option | 12.5 | 400 | — |
| Applied chip | 11.5 | 400 | — |
| clear / n selected | 11.5 | 400 | — |
| Rail group label (mono) | 10 | 400 | 0.09em, uppercase |
| Dropdown group header (mono) | 10 | 400 | 0.09em, uppercase |
| Applied label (mono) | 10 | 400 | 0.06em, uppercase |
| Counts in dropdown (mono) | 10.5 | 400 | — |
| Key hint (mono) | 10 | 400 | — |
| Badge | 9 | 600 | — |

**Sizing.** Rail 216px wide (52px collapsed). All rail controls 26px tall;
collapsed-strip buttons 30px square. Dropdown popovers 236px wide, rows 26px,
group headers 24px. Applied chips 22px. Checkboxes 13×13. Category/type dots 6px.

**Spacing.** Rail padding `14px 12px` (`14px 8px` collapsed); rail group gap 16px;
within-group gap 7px; collapse/expand pair gap 6px. Popover padding 5px, option
padding `0 8px`, group rule margin `4px 6px`, footer padding `6px 8px 2px`.
Applied container padding 6px (vertical) / `3px 4px 3px 8px` (horizontal), chip gap
4–5px.

**Radii.** 5px on rail controls and search; 3px on checkboxes, active segments and
key hints; 4px on applied chips and dropdown option rows; 6px on the applied
container; 7px on popovers; 999px on dots and the badge.

**Shadows.** Only on popovers: `0 14px 36px oklch(0.1 0.01 260 / 0.7)`. The rail
itself is flat, separated by a 1px border.

## Assets

No image assets. The prototype uses placeholder text glyphs (⌕ ⌗ ⌄ ◈ ☆ ⛭ ✕ ▾) and
CSS circles for the dots and badge. **Replace every glyph with the app's real icon
component** — do not ship the literal characters. Dots and the badge stay CSS.

## Files

In this bundle:

- `Filter Bar Redesign.html` — **the design of record.** Today's bar for reference,
  the rail wide and narrow, the applied-cluster states (none / one / focused /
  overflow), and both dropdowns shown as-built beside their refined versions.

Resolved during review — do not re-litigate:

- **Left rail**, not a top bar (the two-row top-bar alternative was explored and dropped).
- Count is the **anchor** — the largest element in the rail.
- Active filters gather into a single visible **applied cluster**.
- `nested / tree` belongs in the **view** group, with collapse/expand.
- Search, `frontier` and `needs you` stay visible at every width.
- `focused` renders **only** in the applied cluster, only when focused.
- Dropdowns: 26px rows, no per-item colour dots on status, type dots present,
  counts right-aligned, `all` per group.

Still open:

- Type menu ordering — as-built vs sorted by count.
- Whether `clear all` also clears canvas focus (recommend: no).
- Whether per-status/type counts are computed against other active filters or the whole graph.
- The exact width threshold for collapsing the rail.
