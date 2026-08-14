# Handoff: Node pane rework — rendered markdown first, edit on toggle, legible meta

## Overview

The Ork node pane (`BodyEditor` and its surrounding chrome) is today a raw-text
textarea with a cramped mono meta block. This redesign makes the pane a **reading
surface first and an editor second**:

- Read mode is the default: the body renders as styled markdown, read-only.
- A segmented **Read / Edit** control in the pane header switches modes. Edit mode shows raw source.
- Frontmatter meta (status, id, relations, file path) is presented legibly in a
  single line under the title, expanding into a key/value grid on demand.
- Frozen and app-authored nodes have no mode switch at all — read mode is their whole pane.

Source of truth for intent: node `01KZZH05M92DGYQDKQT0M7S26H` (owner's request, 14 Aug 2026).

## About the Design Files

The files in this bundle are **design references created in HTML** — static
prototypes showing intended look and structure, not production code to copy.
The task is to **recreate these designs inside the Ork app's existing
environment** (React + the @ork/app component library, Tailwind utility subset,
CSS custom-property tokens, WKWebView host) using its established patterns.

The pane is React; the markdown renderer must be chosen to satisfy the WKWebView
constraint below. Do not lift the prototype's inline styles or ad-hoc class names
into the app — map every value to the existing `--color-ink-*` / `--color-type-*`
tokens and the shipped Tailwind utility subset.

## Fidelity

**High-fidelity.** Colors, type sizes, line-heights, radii and spacing in the
prototype are the intended final values, expressed at the real pane width
(420px). Recreate them pixel-closely, substituting the app's tokens for the
literal `oklch()` values (they are the same numbers — see Design Tokens).

Two things are deliberately *not* specified: the choice of markdown renderer, and
the internals of the flush/save path (which already exist).

## Screens / Views

All views are the same pane at **420px wide**, full pane height, inside the
existing right-hand panel. The prototype pins height to 880px purely so the
frames are comparable; in the app the pane fills its container and the body
region scrolls.

### 1. Read mode — meta collapsed (default state)

**Purpose.** Reading the node body. This is the state a node opens in.

**Layout.** Vertical flex, three regions:

| Region | Height | Padding | Separator |
| --- | --- | --- | --- |
| Header | 22px content row | `10px 12px` | 1px bottom border, `ink-900` (oklch(0.2 0.012 260)) |
| Title + meta | auto | `20px 22px 14px` | none |
| Body (scrolls) | fills | `2px 22px 0` | none |
| Footer | auto | `11px 22px` | 1px top border, `ink-900` |

**Header**, single flex row, `gap: 10px`, `align-items: center`. Every control in
the row is **22px tall with 5px radius** — this is what makes the row read as
balanced; do not let any one control grow taller:

1. **Type label** — 6px filled dot + `FEATURE`, mono, 10px, `letter-spacing: 0.1em`,
   colored by node type (`--color-type-feature` = oklch(0.72 0.16 250)); dot uses the same color.
2. *(spacer)* — the mode switch carries `margin-left: auto`.
3. **Mode switch** — segmented control. Track: background `ink-900` oklch(0.2 0.012 260),
   1px border `ink-800` oklch(0.28 0.016 260), radius 5px, `padding: 2px`, height 22px.
   Two segments, each `padding: 0 9px`, 11px, radius 3px. Active segment: background
   `ink-800` oklch(0.28 0.016 260), text `ink-50` oklch(0.95 0.005 260). Inactive: text
   `ink-500` oklch(0.55 0.019 260), transparent background. Labels: `Read`, `Edit`.
4. **Kebab** — 22×22, radius 5px, three 3px dots stacked with 2.5px gaps, `ink-400`
   oklch(0.62 0.02 260). Opens the pane's overflow menu (see Interactions).
5. **Close** — 22×22, radius 5px, ✕ glyph 13px, `ink-500` oklch(0.55 0.019 260).

Kebab and close are wrapped in their own flex group with `gap: 2px` and
`margin-left: 2px`, so they read as one cluster distinct from the mode switch.

**Title.** `h1`-level in the pane, but visually: 20px / 1.28, weight 600,
`letter-spacing: -0.01em`, `ink-50` oklch(0.95 0.005 260), `text-wrap: pretty`.
Wraps freely; no truncation. Exact copy in the prototype:
"editor pane rework: rendered markdown first, edit on toggle, legible meta".

**Meta line.** One row directly under the title, `gap: 10px`, mono 11px,
`ink-500` oklch(0.55 0.019 260), items separated by a `·` in `ink-700`
oklch(0.35 0.018 260). In order:

1. **Status select** — the only editable frontmatter in this pane. Renders as an
   obvious select, not a passive chip: height 22px, background `ink-850`
   oklch(0.24 0.014 260), 1px border `ink-700` oklch(0.35 0.018 260), radius 5px,
   `padding: 0 6px 0 8px`, label 11.5px `ink-50`, followed by a single 8px ▾ caret
   in `ink-500`. The word is the node's status ("todo"); the color category comes
   from `--color-status-*` if you choose to tint it.
2. **Id — copy link.** Truncated middle (`01KZZH05…S26H`), mono 11px, `ink-400`
   oklch(0.62 0.02 260), 1px dotted bottom border `ink-500`, followed by a small
   copy glyph (⧉, 10px). Clicking copies the **full** id to the clipboard.
3. **Relation count** — plain text, e.g. `1 relation` (pluralize).
4. **Details disclosure** — `details ▾`, dotted underline, toggles state 2.

**Body.** Rendered markdown, read-only. Base 13.5px / 1.68, `ink-200`
oklch(0.82 0.015 260). Element treatments (all verified in the prototype):

- **Headings** (all levels collapse to one treatment at this width): 12px, weight
  600, `letter-spacing: 0.1em`, `text-transform: uppercase`, `ink-400`
  oklch(0.62 0.02 260); margin `16px 0 8px`, no top margin on the first child.
- **Paragraphs**: `margin: 0 0 12px`, `text-wrap: pretty`.
- **Bulleted lists**: `padding-left: 18px`, items as flex column with `gap: 7px`,
  list `margin-bottom: 16px`.
- **Ordered lists**: same, `padding-left: 20px`.
- **Task lists** (`- [ ]`): marker suppressed; each item is a flex row, `gap: 9px`,
  with a 13×13 box, `margin-top: 4px`, 1px border `ink-600` oklch(0.47 0.019 260),
  radius 3px. Checked state: same box filled `--color-status-active` with a check glyph.
  **Read-only in read mode** — checkboxes are not interactive (they are body text).
- **Blockquote**: `padding: 2px 0 2px 14px`, 2px left border `ink-700`
  oklch(0.35 0.018 260), text `ink-400`, `margin-bottom: 12px`.
- **Inline code**: mono 12px, background `ink-850` oklch(0.24 0.014 260),
  radius 4px, `padding: 1px 5px`.
- **Code block**: background `ink-900` oklch(0.2 0.012 260), 1px border `ink-850`
  oklch(0.24 0.014 260), radius 6px, `padding: 12px 14px`, mono 12px / 1.6.
  Horizontal overflow scrolls; do not wrap.
- **Table**: full width, `border-collapse: collapse`; cells `padding: 6px 8px 6px 0`
  (first column) / `6px 0`; 1px bottom border `ink-850` on every row except the last;
  first column `ink-400`, value column mono 12px `ink-200`.
- **Links** inside the body: `--color-type-feature` oklch(0.72 0.16 250);
  hover oklch(0.82 0.13 250). Relation ids render as links.

**Footer.** Right-aligned save state only, mono 10px `ink-700` oklch(0.35 0.018 260):
`saved`. **The old "archive node" action has been removed from the footer** — it
now lives in the kebab menu.

### 2. Read mode — meta expanded

Identical to state 1 except the disclosure reads `details ▴` (in `ink-200`, border
`ink-400`) and a key/value grid appears below the meta line, inside the title
region (title region gap becomes 12px):

- Container: background `ink-900` oklch(0.2 0.012 260), 1px border `ink-850`
  oklch(0.24 0.014 260), radius 6px, `padding: 12px 14px`.
- `display: grid; grid-template-columns: 64px 1fr; gap: 10px 14px; align-items: baseline`.
- Keys: 11px, `letter-spacing: 0.06em`, uppercase, `ink-600` oklch(0.47 0.019 260).
- Values: mono 12px / 1.5, `ink-200`, `word-break: break-all` (ids and paths are long).
- Rows shown: `id` (full ULID, untruncated), `file` (full relative path), `relates`
  (link-colored id list). Add further frontmatter rows here as needed — this grid is
  the extensible surface; the collapsed line is not.
- Everything in the grid is **read-only**. Status is not repeated here; it stays in
  the collapsed line and is visible in both states.

Expansion state persists **per pane**, not per node — switching nodes keeps it open.

### 3. Edit mode

Reached by the `Edit` segment. Header identical, `Edit` segment active.
Title and meta line remain visible and unchanged (status stays editable).

The body region is replaced by the raw-source editor:

- Inset from the pane: `margin: 0 14px 14px`; 1px border `ink-800`
  oklch(0.28 0.016 260), radius 6px, background `ink-900` oklch(0.2 0.012 260),
  `padding: 14px`.
- Text: mono 12.5px / 1.7, `ink-200` oklch(0.82 0.015 260), `white-space: pre-wrap`.
- Content is the verbatim markdown source, frontmatter excluded (frontmatter never
  appears in the editor — it is mutated only through the API).
- Footer save state reads `editing · draft held` in `ink-400` oklch(0.62 0.02 260).

This is the existing `BodyEditor` textarea, restyled and inset. Its typing →
draft-store path is unchanged.

### 4. Frozen / app-authored node

Read mode with **no mode switch**. Header contains: type label (here `DOC`,
`--color-type-doc` oklch(0.75 0.1 160)), then `margin-left: auto`, then the word
`frozen` (mono 10px, `letter-spacing: 0.08em`, uppercase, `ink-600`
oklch(0.47 0.019 260)), then kebab and close.

Meta line: the status select renders in a muted variant — background `ink-900`
oklch(0.2 0.012 260), border `ink-800` oklch(0.28 0.016 260), text `ink-400`
oklch(0.62 0.02 260), **no caret** (not editable on a frozen node).

Footer save state reads `read only`.

No disabled-editor styling exists or is needed — the editor simply never mounts.

## Interactions & Behavior

**Mode switch (the one risky seam).**
- `Read → Edit`: mount the editor with the current draft (or the saved body if no
  draft), focus it, caret at start.
- `Edit → Read`: **flush the draft through the existing save path**, then render.
  The same flush must fire on all three exits: toggle, node switch, and pane close.
- The editor save path has history: unmount-flush and close-flush bugs were the
  v1.1 era's worst defect cluster (draft store, Cmd-Q flush, node-switch
  relabeling). **Read those findings before wiring this toggle** — the toggle adds
  a new enter/exit seam to exactly that machinery. Node `01kzzgv80b…` is the close-out.
- Nothing typed may be lost by destroying the view: the buffer lives in the draft
  store, not the view. Preserve that invariant.

**Mode persistence.** Read is always the entry state for a newly opened node.
Whether edit mode survives a node switch is an open call — default to No
(reading is the dominant use).

**Kebab menu.** Opens a small menu anchored to the button, right-aligned. Contains
`archive node` (moved out of the footer) plus any other pane-level destructive or
rare actions. Archive keeps its existing confirmation flow (`ConfirmBody`).

**Status select.** Changes node status through the existing frontmatter API — never
by hand-editing YAML. Available options come from the node's type. Available in
read and edit mode; unavailable on frozen nodes.

**Copy link (id).** Click copies the full ULID. Give brief inline confirmation —
swap the glyph or the label to `copied` for ~1.2s, then revert. Do not use a toast.

**Details disclosure.** Expands/collapses the meta grid. No animation needed
beyond a fast height/opacity transition (≤120ms) if one is cheap; instant is
acceptable.

**Hover states** (none are in the static prototype — apply the app's existing
convention): header controls lift one step on the ink ramp (`ink-800 → ink-700`
background for the kebab/close/segment; `ink-850 → ink-800` for the status select).
Links brighten per the link rule above.

**Scrolling.** Only the body region scrolls. Header, title, meta line and footer
are fixed. Long close-out documents are the stress case.

**Renderer constraint.** The markdown renderer must be **static output and fast at
large bodies under WKWebView** — close-out documents run long. No renderer that
requires a live editor instance or heavy per-keystroke work in read mode. Nothing
else in this design depends on which renderer is chosen.

## State Management

Per open pane:

| State | Type | Trigger |
| --- | --- | --- |
| `mode` | `'read' \| 'edit'` | mode switch; forced to `'read'` on node open and on frozen nodes |
| `metaExpanded` | boolean | details disclosure; persists per pane across node switches |
| `kebabOpen` | boolean | kebab click; closes on outside click, Escape, and action selection |
| `copied` | boolean | id copy click; auto-clears ~1.2s |
| `saveState` | `'saved' \| 'editing' \| 'saving' \| 'error' \| 'readonly'` | from the existing draft store, not local |

The body text, draft buffer, debounce, retry and flush are **already owned by the
draft store** (`./drafts`). This redesign adds no new persistence. The view stays
disposable.

Data needed per node: type, status (+ its allowed values), title, full id, file
path, relation ids, body markdown, frozen/app-authored flag.

## Design Tokens

All values below already exist in the design system as `--color-*` custom
properties. Use the token, not the literal.

**Surfaces & text**

| Token | Value | Used for |
| --- | --- | --- |
| `--color-ink-950` | oklch(0.16 0.01 260) | pane background |
| `--color-ink-900` | oklch(0.2 0.012 260) | segmented track, code block, meta grid, editor field |
| `--color-ink-850` | oklch(0.24 0.014 260) | status select fill, inline code, hairline borders |
| `--color-ink-800` | oklch(0.28 0.016 260) | control fill, active segment, editor border |
| `--color-ink-700` | oklch(0.35 0.018 260) | control borders, blockquote rule, save-state text |
| `--color-ink-600` | oklch(0.47 0.019 260) | meta grid keys, checkbox border, frozen label |
| `--color-ink-500` | oklch(0.55 0.019 260) | meta line text, inactive segment, close glyph, caret |
| `--color-ink-400` | oklch(0.62 0.02 260) | body headings, blockquote text, kebab dots, copy link |
| `--color-ink-200` | oklch(0.82 0.015 260) | body copy, status label in muted state |
| `--color-ink-50` | oklch(0.95 0.005 260) | title, active segment label, status label |

**Type & status**

| Token | Value |
| --- | --- |
| `--color-type-feature` | oklch(0.72 0.16 250) |
| `--color-type-doc` | oklch(0.75 0.1 160) |
| `--color-type-bug` | oklch(0.68 0.19 10) |
| `--color-type-spike` | oklch(0.7 0.14 285) |
| `--color-type-research` | oklch(0.78 0.14 85) |
| `--color-type-session` | oklch(0.65 0.05 260) |
| `--color-type-decision` | oklch(0.7 0.17 320) |
| `--color-status-todo` | oklch(0.65 0.02 260) |
| `--color-status-active` | oklch(0.75 0.15 150) |
| `--color-status-done` | oklch(0.6 0.1 250) |
| `--color-status-dropped` | oklch(0.58 0.07 40) |
| `--color-status-archived` | oklch(0.45 0.01 260) |

**Typography.** System sans (`--font-sans`) for everything except ids, paths, code,
chrome labels and save state, which use `--font-mono`.

| Role | Size / line-height | Weight | Tracking |
| --- | --- | --- | --- |
| Title | 20 / 1.28 | 600 | -0.01em |
| Body | 13.5 / 1.68 | 400 | — |
| Body heading | 12 / 1 | 600 | 0.1em, uppercase |
| Meta line (mono) | 11 | 400 | — |
| Meta grid key | 11 | 400 | 0.06em, uppercase |
| Meta grid value (mono) | 12 / 1.5 | 400 | — |
| Type label (mono) | 10 | 400 | 0.1em |
| Segment label | 11 | 400 | — |
| Status label | 11.5 | 400 | — |
| Code (mono) | 12 / 1.6 | 400 | — |
| Editor source (mono) | 12.5 / 1.7 | 400 | — |
| Save state (mono) | 10 | 400 | — |

The body scale was chosen against two rejected alternatives: 12.5/1.55 (today's
density — most content per screen, hardest to scan) and 15/1.75 (comfortable, but
doubles the scroll on close-out documents). **13.5/1.68 is the locked value.**

**Spacing.** Pane padding: header `10px 12px`, content `20px 22px 14px`, body
`2px 22px 0`, footer `11px 22px`. Header row gap 10px; kebab/close pair gap 2px.
Body: paragraph bottom 12px, list bottom 16px, bullet item gap 7px, task item gap
10px, heading margin `16px 0 8px`.

**Radii.** 5px for all 22px header controls (status select, segmented track,
kebab, close); 3px for the active segment and task checkboxes; 6px for the meta
grid, code block and editor field; 8px only on the prototype's outer frames (the
real pane inherits the panel's own radius).

**Shadows.** None in the final design. The prototype's frame shadow is
presentation only — do not carry it in.

## Assets

No image or icon assets. Four glyphs, all text: `✕` (close), `▾` (status caret and
disclosure), `⧉` (copy), and a 6px CSS circle (type dot). The kebab is three CSS
dots. Substitute the app's existing icon set for close / kebab / copy / chevron if
one exists — do not ship the literal glyphs if there is a real icon component.

## Files

In this bundle:

- `Editor Pane Redesign v2.html` — **the design of record.** Four pane states (read
  collapsed, read expanded, edit, frozen), three shapes for the collapsed meta
  line, and the body type scale exercised across blockquote, code, table and
  ordered lists.
- `Editor Pane Redesign.html` — first pass, kept for the **before/after
  comparison**: it contains a faithful recreation of today's pane beside the
  proposal, plus the rejected header and type-scale options. Its status placement
  (a chip beside the type label) and its labelled Edit button are **superseded** by v2.

Resolved during review — do not re-litigate:

- Header uses the segmented **Read / Edit** switch (not a labelled button, not an icon).
- Body scale is **13.5 / 1.68**.
- Status sits in the **meta line under the title** (not in the header, not in the right-hand cluster).
- `archive node` moved from the footer to the **kebab menu**.
- The id in the meta line is a **copy link**.

Still open: which markdown renderer; whether edit mode survives a node switch;
whether this lands before, after, or combined with the split-pane request (both
reshape the same pane — a reading-first pane makes the split's right region more
valuable).
