# Handoff: Activity log rail

## Overview

Every graph mutation in Ork is already a git commit with a parseable subject on the
data branch. The data exists; nothing surfaces it. This rail answers the
multi-session workflow's constant question: **what did other sessions do while I
was away?**

A right-hand rail lists recent data-branch commits newest-first, grouped by day,
with `layout:` noise excluded and bursts on a single node coalesced into one
entry. Entries carry the verb(s), the node's current title, its short id and a
relative time; clicking one selects the node on the canvas.

The rail sits **opposite the filter rail** (which owns the left edge) — see the
companion handoff `design_handoff_filter_bar_rail`.

## About the Design Files

The file in this bundle is a **design reference created in HTML** — a static
prototype showing intended structure and styling, not production code to copy.
Recreate it in the Ork app's existing environment (React + @ork/app, the shipped
Tailwind utility subset, CSS custom-property tokens, WKWebView host).

Do not lift the prototype's class names or literal `oklch()` values — map every
value to the existing `--color-ink-*`, `--color-type-*` and `--color-status-*`
tokens (they are the same numbers; see Design Tokens).

## Fidelity

**High-fidelity.** Sizes, colors, row heights and spacing are the intended final
values, drawn at the real rail width (296px). Recreate them closely.

The **content** is also high-fidelity: every entry in the prototype is built from
the real subject grammar and the real commit run on `01KZZH05M9`. Where the
prototype invents a title it is a real node title from this project's own graph.

Deliberately unspecified: the burst-coalescing window, the daemon RPC's exact
shape, and whether `node: meta` is diffed (see Open Decisions).

## The data

One commit per mutation, single-file, linear history. Sync is `pull --rebase`, so
remote commits appear inline and are **indistinguishable from local ones — which is
exactly right for this feed.** No origin marker anywhere in the design.

Subject grammar (authoritative list is `store.ts` — read it at claim time, not this):

```
node: create 01KZZWDFHTKDKVC2BSGZ5RPW3C filter-bar-left-rail-count-anchor-…
node: status 01KZZH05M92DGYQDKQT0M7S26H → done
node: body 01KZZH05M92DGYQDKQT0M7S26H
node: meta 01KZZWDFHTKDKVC2BSGZ5RPW3C
node: bind 01KZZH05M92DGYQDKQT0M7S26H (pr,branch)
node: edge 01KZZW49KX6MQ71XEEE62JS2DE -blocks→ 01KZZW4JJVGFDFFHTB281CS6PV
node: unedge 01KZZHBS0SZ8AG2A2TVTBMM330 -supersedes→ 01KZZH05M92DGYQDKQT0M7S26H
node: reparent <id> → <parent|root>
node: retitle 01KZZJEQ0TPA1YP0PEJC2HKC6W
node: retype <id> → <type>
node: archive <id> (status <name>)     — also restore; verify shape in store.ts
layout: main                            — view state, 98 of ~870 commits
config: session hiddenByDefault — implements ruling 01KZZJENQ019…
migrate: two-layer taxonomy, archived as a flag (format 1 → 2)
ork init: seed orchestrator branch (format 1)
```

Live frequencies: create 219, status 174, meta 124, edge 83, body 74, bind 62,
unedge 16, reparent 11, retitle 4, retype 1; layout 98.

Per-commit metadata: hash, author (uniformly the repo owner — **useless for
attribution**), ISO timestamp with timezone. **Session attribution does not exist
in the data.** The feed can say what and when, never who. Nothing in this design
claims otherwise.

Session close-outs arrive as ordinary creates of session nodes
(`node: create <id> session-<slug>`) — the single strongest "a session finished
here" signal, and the reason the coalescing rule folds it into its node's entry.

## Screens / Views

### 1. Rail in place (default)

**Layout.** `width: 296px`, `flex: none`, full height, 1px left border `ink-850`
oklch(0.24 0.014 260), background `ink-950` oklch(0.16 0.01 260), vertical flex.
Sits to the right of the canvas; the filter rail and canvas keep their positions.

**a. Header.** `padding: 11px 14px`, 1px bottom border `ink-850`, `gap: 8px`:
title `Activity` (12.5px, weight 600, `ink-50`), then `last 50` (mono 10px,
`ink-600` oklch(0.47 0.019 260)), then a right-aligned 22px close button
(1px border `ink-800`, radius 5px).

**b. Day headers.** `position: sticky; top: 0`, background `ink-950` (must be
opaque — rows scroll under it), `padding: 13px 14px 6px`, `gap: 10px`: the label
(mono 10px, `letter-spacing: 0.09em`, uppercase, `ink-600`) then a 1px flex-fill
rule in `ink-850`. Labels: `today`, `yesterday`, then `12 aug` style dates.

**c. Node entry (the standard row).** `display: flex`, `gap: 9px`,
`padding: 8px 14px`, 2px transparent left border (reserved for the selected
state). Hover: background `ink-900` oklch(0.2 0.012 260).

- **Type dot** — 6px circle, `margin-top: 6px` to align with the first text line,
  coloured by the node's type token. This is the rail's scan colour.
- **Title** — 12.5px / 1.4, `ink-200` oklch(0.82 0.015 260), clamped to **2 lines**
  with ellipsis. Always the **current** title resolved from the snapshot, never the
  creation slug in the subject (`f6d7c9e` retitled `01KZZJEQ0T` and every earlier
  subject still carries the old slug).
- **Meta line** — mono 10.5px, `gap: 6px`, separators `·` in `ink-700`
  oklch(0.35 0.018 260): the **lead verb** (coloured, see vocabulary), the short id
  (lowercase, 8 chars, `ink-600`), the relative time (`4m`, `22m`, `1h`, `19h`, `2d`).
- **Secondary verb list** (coalesced entries and edge/reparent targets only) —
  `padding-top: 2px`, vertical flex `gap: 2px`; each line mono 10.5px `ink-400`
  oklch(0.62 0.02 260) prefixed by a `·` or `→` marker in `ink-700`.

**Selected entry**: background `ink-900`, left border becomes 2px
`--color-type-feature` oklch(0.72 0.16 250).

**Archived entry**: title drops to `ink-600` oklch(0.47 0.019 260) and the dot to
`opacity: 0.45`. **Archived nodes stay in the feed** — their entries are history
that happened.

**d. System entry (config / migrate).** Full-width, visually distinct, **never
grouped or coalesced**: background `ink-900` oklch(0.2 0.012 260), 1px top and
bottom borders `ink-850`, `padding: 9px 14px`, `gap: 9px`. A keyword label
(mono 9.5px, `letter-spacing: 0.09em`, uppercase, `flex: none`) —
`CONFIG` in `--color-needs-me` oklch(0.78 0.14 85), `MIGRATE` in `--color-danger`
oklch(0.65 0.2 25) — then the subject text (12px / 1.45, `ink-200`) with the
relative time under it (mono 10.5px, `ink-600`). These are rare and load-bearing;
they should interrupt the feed's rhythm on purpose.

**e. Footer.** `margin-top: auto`, 1px top border `ink-850`, `padding: 9px 14px`,
space-between, mono 10px `ink-600`: `data branch` and `synced 2m ago`.

### 2. Density — roomy (recommended) vs compact

**Roomy** is the design above: two-line entries, verb visible, room for a
coalesced verb list.

**Compact** is included in the prototype **to be rejected**: single 24px row,
`padding: 5px 14px`, dot + single-line truncated title + right-aligned time only.
It fits roughly 40% more rows but has nowhere to put the verb — and the verb is
the answer to the question the rail exists to answer — and nowhere to list a
coalesced burst. Ship roomy.

## Grouping & Coalescing Rules

These are the behavioural core of the design. The prototype's "Coalescing" section
shows a real 11-commit run reducing to 3 entries.

1. **Exclude `layout:` commits entirely.** View state is not graph news: 98 of ~870
   commits, and they arrive in consecutive runs (six `layout: main` sat at the top
   of the log when this was written). None are shown, ever.
2. **Coalesce bursts on one node.** Consecutive commits touching the same node
   within a short window collapse into one entry. A lane close-out is
   bind + body + status + meta in the same minute — the real run
   `4dd0697 → fef25b1` on `01KZZH05M9`. Presentation:
   - The **status change leads** the meta line if the burst contains one; otherwise
     the most significant verb leads (create > status > body > bind > meta).
   - Remaining verbs list beneath, one per line, in commit order.
   - The following **session-node create folds in** as `session record written`
     rather than appearing as its own `created` entry.
   - The entry's time is the time of the **newest** commit in the burst.
3. **Day headers** with relative times inside; newest first.
4. **`config:` / `migrate:` / `ork init:`** render as their own full-width system
   entries and are **never grouped or coalesced**.
5. **Bounded window: last 50 commits** after exclusions.

## Verb Vocabulary

The rail reads human words, not raw subjects. Colour is carried by the verb;
the node's type colour is carried by the dot.

| Subject | Rail reads | Colour |
| --- | --- | --- |
| `node: create <id> <slug>` | created | `--color-status-active` oklch(0.75 0.15 150) |
| `node: status <id> → done` | status → done | `--color-status-done` oklch(0.6 0.1 250) — the target word takes **its own** status colour |
| `node: body <id>` | body edited | `ink-400` oklch(0.62 0.02 260) |
| `node: meta <id>` | meta changed | `ink-400` — honest label, see Open Decisions |
| `node: bind <id> (pr,branch)` | bound pr, branch | `ink-400` |
| `node: edge <a> -blocks→ <b>` | blocks edge added | `ink-400`; target node on the secondary line |
| `node: unedge <a> -supersedes→ <b>` | supersedes edge removed | `ink-400` |
| `node: reparent <id> → root` | reparented | `ink-400`; destination on the secondary line |
| `node: retitle <id>` | retitled | `ink-400`; the title shown is the **current** one |
| `node: retype <id> → <type>` | retyped → doc | `ink-400`; the dot takes the **new** type colour |
| `node: archive <id> (status <name>)` | archived | `--color-status-dropped` oklch(0.58 0.07 40); row dims, stays in feed |
| `config: …` | CONFIG (system entry) | `--color-needs-me` oklch(0.78 0.14 85) |
| `migrate: …` / `ork init: …` | MIGRATE (system entry) | `--color-danger` oklch(0.65 0.2 25) |
| `layout: main` | — | excluded, 98 commits, none shown |

Verb text is **mono 10.5px with `letter-spacing: 0.04em`**, sentence case except
the two system keywords, which are uppercase.

## Interactions & Behavior

- **Click an entry** → **select the node** on the canvas. **Do not move the camera**
  — this follows the editor-pane precedent; final say belongs to the camera
  decision `01kzzw49kx`. If that decision lands the other way, only the click
  handler changes.
- **System entries** (config / migrate) are not clickable — they have no node.
  A `config:` subject that references a ruling id may link that id.
- **Hover** → background `ink-900`. No canvas preview (not asked for).
- **Relative times** refresh on a coarse interval (60s is ample); the feed itself
  refreshes when the daemon reports new commits or after a sync.
- **Scrolling** — only the entry list scrolls; header, day headers (sticky) and
  footer stay. Window is bounded at 50, so no infinite scroll or "load more" is in
  this design.
- **Sync state** — the footer carries `synced Nm ago`. Remote commits appear inline
  with local ones; there is no visual distinction and no "new since sync" concept.
- **Empty state** — not drawn. A fresh graph has `ork init:` as its first commit, so
  the feed is effectively never empty; if the RPC fails, say so in the footer.

## State Management

| State | Type | Notes |
| --- | --- | --- |
| `entries` | Entry[] | derived from the raw log — see below |
| `selectedNodeId` | string \| null | shared with the canvas, not owned here |
| `syncedAt` | timestamp | footer |
| `open` | boolean | rail visibility (toolbar toggle + close button) |

`Entry` (derived, never stored twice): `{ kind: 'node' | 'system', nodeId?, title?,
type?, archived?, verbs: Verb[], shortId?, timestamp, commitHashes: string[] }`.

The pipeline is: **raw log → drop `layout:` → parse subjects → resolve current
titles/types from the snapshot → coalesce same-node runs → group by day**. Titles
and types come from the **snapshot**, not the commit subject; ids come from the
subject. Keep the derivation pure and re-run it on new commits rather than
patching entries in place.

## Daemon Requirement

The app has **no git access**. The expected addition is **one read-only log RPC**:
bounded (count or age), returning either parsed subjects or raw `--format` lines
for the app to parse. **No node-schema changes. No write surface.**

If `node: meta` key naming is adopted (see below), that RPC also needs to return
the single-file diff for a given commit — cheap, and bounded by the same window.

## Design Tokens

**Surfaces & text**

| Token | Value | Used for |
| --- | --- | --- |
| `--color-ink-950` | oklch(0.16 0.01 260) | rail background, sticky day-header background |
| `--color-ink-900` | oklch(0.2 0.012 260) | hover, selected row, system entry fill |
| `--color-ink-850` | oklch(0.24 0.014 260) | rail border, header/footer rules, day rule, inline code |
| `--color-ink-800` | oklch(0.28 0.016 260) | control borders |
| `--color-ink-700` | oklch(0.35 0.018 260) | meta separators, verb-list markers |
| `--color-ink-600` | oklch(0.47 0.019 260) | short ids, times, day labels, archived titles |
| `--color-ink-400` | oklch(0.62 0.02 260) | neutral verbs, secondary verb lines |
| `--color-ink-200` | oklch(0.82 0.015 260) | entry titles, system entry text |
| `--color-ink-50` | oklch(0.95 0.005 260) | header title |

**Signals & status** — `--color-status-active` oklch(0.75 0.15 150) (created),
`--color-status-done` oklch(0.6 0.1 250) (done/closed),
`--color-status-dropped` oklch(0.58 0.07 40) (archived),
`--color-needs-me` oklch(0.78 0.14 85) (config),
`--color-danger` oklch(0.65 0.2 25) (migrate).

**Node types** (the dot) — `--color-type-feature` oklch(0.72 0.16 250),
`--color-type-bug` oklch(0.68 0.19 10), `--color-type-spike` oklch(0.7 0.14 285),
`--color-type-doc` oklch(0.75 0.1 160), `--color-type-research` oklch(0.78 0.14 85),
`--color-type-session` oklch(0.65 0.05 260), `--color-type-group`
oklch(0.6 0.03 260), `--color-type-decision` oklch(0.7 0.17 320).

**Typography.** System sans (`--font-sans`) for titles and system-entry text;
`--font-mono` for everything else in the rail (verbs, ids, times, day labels,
footer, keywords).

| Role | Size / line-height | Weight | Tracking |
| --- | --- | --- | --- |
| Header title | 12.5 | 600 | — |
| Entry title | 12.5 / 1.4 | 400 | — |
| System entry text | 12 / 1.45 | 400 | — |
| Verb / meta line (mono) | 10.5 | 400 | 0.04em on verbs |
| Secondary verb line (mono) | 10.5 | 400 | — |
| Day label (mono) | 10 | 400 | 0.09em, uppercase |
| System keyword (mono) | 9.5 | 400 | 0.09em, uppercase |
| Header count / footer (mono) | 10 | 400 | — |

**Sizing.** Rail 296px. Entry padding `8px 14px`; compact row `5px 14px`.
Day header `13px 14px 6px`. System entry `9px 14px`. Header/footer `11px 14px` /
`9px 14px`. Type dot 6px with `margin-top: 6px`. Left border reserve 2px on every
entry. Title clamp 2 lines.

**Radii.** 5px on the close control; 999px on dots; 4px on inline code. Entries
themselves have no radius — they are full-bleed rows.

**Shadows.** None.

## Assets

No image assets. Glyphs used: `✕` (close), `·` and `→` as verb-list markers.
Replace the close glyph with the app's icon component. Dots are CSS circles.

## Files

- `Activity Log Rail.html` — **the design of record.** Rail in place beside the
  filter rail and canvas; the coalescing demonstration (real 11-commit log → 3
  entries); the density pair; the full verb vocabulary table; and the open
  decisions.

Resolved — do not re-litigate:

- Right rail, opposite the filter rail.
- Grouped by day, newest first; bounded to the last 50 commits.
- `layout:` excluded entirely; same-node bursts coalesced; config/migrate as
  full-width system entries.
- Roomy two-line entries (compact was explored and rejected — no room for the verb).
- No unseen/new-since concept; no local-vs-remote distinction; no session attribution.
- Archived entries dim but remain.
- Click selects the node without moving the camera.

## Open Decisions (claim time)

1. **The meta label.** `node: meta <id>` does not name the key — a claim, a release
   and a hitl flag all read identically. The design ships the honest label
   `meta changed`. The alternative is to diff that single commit file (single-file
   diffs, cheap, bounded window) and render `claimed` / `released` /
   `hitl flagged` — **no other layout change**. Claimer decides and records why.
   **Do not guess from context.**
2. **Burst window.** The prototype coalesces same-node commits within one minute.
   Confirm the real threshold against the log.
3. **Camera on click-through.** Select-only in this design, pending decision
   `01kzzw49kx`.
4. **`node: archive` / `restore` subject shape** is unobserved post-migration —
   verify in `store.ts` before relying on the `(status <name>)` suffix.
