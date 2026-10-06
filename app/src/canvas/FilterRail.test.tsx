import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppliedStrip, FilterRail, type FilterRailProps } from './FilterRail.js';
import { NO_FILTER } from './filter.js';
import { NO_FACET_COUNTS } from './rail.js';
import { DEFAULT_VIEW } from './viewMode.js';
import { restingFilter } from './visibility.js';

/**
 * The rail's two shapes, as surfaces a reader has to be able to read.
 *
 * Four rulings live here: where the camera lock sits, that the rail can be
 * collapsed by hand and let back out from the strip it collapsed to, that the
 * canvas's maximize lives in the view group and is reachable in both shapes,
 * and that no icon-only button in either shape ships without a name.
 */

const props = (over: Partial<FilterRailProps> = {}): FilterRailProps => ({
  collapsed: false,
  railMode: 'auto',
  onToggleRailMode: () => {},
  state: NO_FILTER,
  onChange: () => {},
  types: ['feature'],
  statuses: [],
  hiddenDefaults: [],
  resting: restingFilter([]),
  focusTitle: null,
  anchorTitle: null,
  showing: { shown: 3, total: 3 },
  counts: NO_FACET_COUNTS,
  view: DEFAULT_VIEW,
  onViewChange: () => {},
  onCollapseAll: () => {},
  onExpandAll: () => {},
  activityOpen: false,
  onToggleActivity: () => {},
  terminalOpen: false,
  onToggleTerminal: () => {},
  cameraLocked: false,
  onToggleCameraLock: () => {},
  followEnabled: true,
  onToggleFollow: () => {},
  atcHealth: 'connected',
  canvasMaximized: false,
  onToggleCanvasMaximize: () => {},
  ...over,
});

const render = (over: Partial<FilterRailProps> = {}) =>
  renderToStaticMarkup(createElement(FilterRail, props(over)));

describe('the camera lock in the rail', () => {
  it('is on the wide rail, reading its own state back', () => {
    expect(render()).toContain('camera lock');
    expect(render({ cameraLocked: true })).toContain('camera locked');
  });

  it('is on the collapsed strip too, not hidden behind its popover', () => {
    const strip = render({ collapsed: true });
    expect(strip).toContain('camera unlocked');
    expect(render({ collapsed: true, cameraLocked: true })).toContain('camera locked');
  });

  it('says what it stops, in both shapes', () => {
    // The question someone whose canvas stopped following them will ask is
    // why, so the tooltip answers that rather than restating the state.
    for (const collapsed of [false, true]) {
      expect(render({ collapsed })).toContain('stop moving it');
      expect(render({ collapsed, cameraLocked: true })).toContain('stays where you put it');
    }
  });

  it('is not a filter: it never appears in the applied cluster', () => {
    // `clear all filters` must not silently unlock the camera, and a lock chip
    // beside `hide archived` would say that it does.
    const locked = render({ cameraLocked: true, state: { ...NO_FILTER, frontier: true } });
    const cluster = locked.indexOf('applied');
    // The cluster is there to be checked — a narrowed filter always draws one.
    expect(cluster).toBeGreaterThan(0);
    expect(locked.slice(cluster)).not.toContain('camera');
  });
});

describe('the follow toggle in the rail', () => {
  // Spec `01m1ed8t8t`, section "Follow": beside the camera lock, in BOTH
  // renderings, reading its state back. Default ON is the page's business
  // (`canvas/follow.ts`); what the rail owes is that the control is there and
  // legible in every shape the rail can take.

  it('is on the wide rail, beside the camera lock, reading its state back', () => {
    const wide = render();
    expect(wide).toContain('following atc');
    expect(render({ followEnabled: false })).toContain('follow atc off');
    // Beside the lock: the two controls over what may move the view, together.
    const lock = wide.indexOf('camera lock');
    const follow = wide.indexOf('following atc');
    expect(lock).toBeGreaterThan(0);
    expect(follow).toBeGreaterThan(lock);
  });

  it('is on the collapsed strip too, not hidden behind a popover', () => {
    expect(render({ collapsed: true })).toContain('following atc');
    expect(render({ collapsed: true, followEnabled: false })).toContain('follow atc off');
  });

  it('says what following does, in both shapes', () => {
    for (const collapsed of [false, true]) {
      expect(render({ collapsed })).toContain('switches this window’s tab');
      expect(render({ collapsed, followEnabled: false })).toContain(
        'atc never changes this window’s tabs',
      );
    }
  });

  it('is not a filter: it never appears in the applied cluster', () => {
    // Same rule as the camera lock: `clear all filters` must not silently
    // start or stop following, and a chip would say that it does.
    const off = render({ followEnabled: false, state: { ...NO_FILTER, frontier: true } });
    const cluster = off.indexOf('applied');
    expect(cluster).toBeGreaterThan(0);
    expect(off.slice(cluster)).not.toContain('follow');
  });
});

describe('the follow control on a window on migrated graphs', () => {
  // Specification `01M44SZ5ZZ` §4 and §8 (`01M44WRW8H`): Follow and presence
  // are unsupported in v1, liveness unknown — never "following", never on
  // from a stored or historical state, and nothing to click.
  it('is inert and says unsupported with liveness unknown, in both shapes, whatever the toggle holds', () => {
    for (const collapsed of [false, true]) {
      for (const followEnabled of [true, false]) {
        const markup = render({ collapsed, followEnabled, followSupported: false, atcHealth: 'connected' });
        expect(markup).toContain('liveness is unknown');
        expect(markup).not.toContain('following atc');
        expect(markup).not.toContain('switching sessions there');
        const button = markup.split('<button').find((chunk) => chunk.includes('liveness is unknown'));
        expect(button).toBeDefined();
        expect(button).not.toContain('background:var(--color-ink-800)');
      }
    }
    expect(render({ followSupported: false })).toContain('follow: unsupported');
    expect(render({ followSupported: false }).split('<button').find((c) => c.includes('follow: unsupported'))).toContain('disabled');
  });
});

describe('the follow control doubles as the atc health indicator', () => {
  // Ruling `01m1eb007s`: no new chrome — the follow control carries the
  // health. Dimmed/warn on `lost`, plain neutral on `never`, and a user who
  // has never run atc sees no warning, anywhere, ever.

  it('warns when the connection was lost, in both shapes', () => {
    for (const collapsed of [false, true]) {
      const markup = render({ collapsed, atcHealth: 'lost' });
      expect(markup).toContain('the connection to atc was lost');
      expect(markup).toContain('var(--color-danger)');
    }
  });

  it('renders plain and neutral for a user who has never run atc — no warning, ever', () => {
    for (const collapsed of [false, true]) {
      const markup = render({ collapsed, atcHealth: 'never' });
      expect(markup).toContain('atc has not been seen');
      expect(markup).not.toContain('lost');
      expect(markup).not.toContain('var(--color-danger)');
    }
  });

  it('never takes the filled active treatment on never — neutral even with follow ON', () => {
    const markup = render({ collapsed: true, atcHealth: 'never', followEnabled: true });
    // The follow strip button is the one titled with the follow words; on
    // `never` it must not carry the active fill the toggle alone would give.
    const button = markup
      .split('<button')
      .find((chunk) => chunk.includes('switching sessions there'));
    expect(button).toBeDefined();
    expect(button).not.toContain('background:var(--color-ink-800)');
  });

  it('says nothing about health while connected', () => {
    const markup = render({ atcHealth: 'connected' });
    expect(markup).not.toContain('atc has not been seen');
    expect(markup).not.toContain('the connection to atc was lost');
  });
});

// ── the manual collapse ──────────────────────────────────────────────────

describe('the rail’s collapse toggle', () => {
  it('is in BOTH shapes — the way out is on the strip it collapsed to', () => {
    // A collapse the reader cannot undo from where it left them is a door that
    // only opens one way, and the width that shut it may not be one they can
    // change (a narrow window, an open panel, an open terminal).
    for (const collapsed of [false, true]) {
      expect(render({ collapsed })).toContain('collapse the rail');
      expect(render({ collapsed, railMode: 'collapsed' })).toContain('let the rail expand');
    }
  });

  it('reads the MODE back, not the shape it happens to be in', () => {
    // A strip the window's width caused still offers to pin — pressing it is
    // what makes the strip survive the window getting wider again.
    const byWidth = render({ collapsed: true, railMode: 'auto' });
    expect(byWidth).toContain('click to keep it collapsed');
    const pinned = render({ collapsed: true, railMode: 'collapsed' });
    expect(pinned).toContain('rail kept collapsed');
    expect(pinned).toContain('click to let the canvas’s width decide');
  });

  it('offers no third mode: nothing in the rail asks to pin it OPEN', () => {
    // A strip on a genuinely narrow region protects the canvas; a rail pinned
    // open there would crush the thing the rail is a control for.
    for (const collapsed of [false, true]) {
      for (const railMode of ['auto', 'collapsed'] as const) {
        expect(render({ collapsed, railMode })).not.toContain('keep it open');
      }
    }
  });

  it('is not a filter either: it never reaches the applied cluster', () => {
    const pinned = render({ railMode: 'collapsed', state: { ...NO_FILTER, frontier: true } });
    const cluster = pinned.indexOf('applied');
    expect(cluster).toBeGreaterThan(0);
    expect(pinned.slice(cluster)).not.toContain('rail');
  });
});

// ── the canvas's maximize ────────────────────────────────────────────────

describe('the canvas’s maximize toggle', () => {
  it('is in the view group of the wide rail, reading its own state back', () => {
    expect(render()).toContain('maximize canvas');
    expect(render({ canvasMaximized: true })).toContain('restore panes');
  });

  it('is on the collapsed strip too — the only way back to the panes', () => {
    // A canvas maximized from the strip has swallowed the three panes and
    // their headers with them. If this button were behind the view popover the
    // reader would have to go looking for the way out of a mode they can see.
    const strip = buttonsIn(render({ collapsed: true }));
    const maximize = strip.filter((button) => /title="maximize the canvas/.test(button.attrs));
    expect(maximize).toHaveLength(1);
    expect(buttonsIn(render({ collapsed: true, canvasMaximized: true })).filter((button) =>
      /title="restore the panes/.test(button.attrs),
    )).toHaveLength(1);
  });

  it('says which panes step aside, in both shapes', () => {
    for (const collapsed of [false, true]) {
      expect(render({ collapsed })).toContain('the activity feed step aside');
      expect(render({ collapsed, canvasMaximized: true })).toContain('at the widths you had them');
    }
  });

  it('is not a filter: it never appears in the applied cluster', () => {
    // `clear all filters` must not silently restore the panes.
    const maxed = render({ canvasMaximized: true, state: { ...NO_FILTER, frontier: true } });
    const cluster = maxed.indexOf('applied');
    expect(cluster).toBeGreaterThan(0);
    expect(maxed.slice(cluster)).not.toContain('maximize');
  });
});

describe('the anchor chip and its stepper', () => {
  const near = (hops: 1 | 2 | 3 = 2) => ({
    ...NO_FILTER,
    neighbourhood: { anchor: '01M12QXF1RD0VFTF19Q4XY4BSH', hops } as const,
  });

  /**
   * The cluster at strip widths. It is not inside the collapsed rail — the
   * page moves it into a row above the canvas, so a filter is never hidden
   * behind a popover — which is why the second shape is rendered directly
   * rather than by passing `collapsed`.
   */
  const strip = (over: { state: typeof NO_FILTER; anchorTitle: string | null }) =>
    renderToStaticMarkup(
      createElement(AppliedStrip, {
        onChange: () => {},
        resting: restingFilter([]),
        focusTitle: null,
        ...over,
      }),
    );

  it('draws in BOTH placements — a neighbourhood is never hidden behind a popover', () => {
    // The wide rail's stacked cluster and the strip's row are two renderings
    // of one derivation, and both go through the same chip renderer — so the
    // stepper cannot reach one and not the other.
    for (const markup of [
      render({ state: near(), anchorTitle: 'The anchor node' }),
      strip({ state: near(), anchorTitle: 'The anchor node' }),
    ]) {
      expect(markup).toContain('The anchor node');
      expect(markup).toContain('near');
      expect([...markup.matchAll(/<button\b[^>]*>(\d)<\/button>/g)].map((m) => m[1])).toEqual([
        '1',
        '2',
        '3',
      ]);
    }
  });

  it('names the anchor with the title the canvas passed down', () => {
    const markup = render({ state: near(), anchorTitle: 'A deeply nested node' });
    expect(markup).toContain('A deeply nested node');
    // And not the id, which the reader has no use for while there is a name.
    expect(markup).not.toContain('01m12qxf');
  });

  it('falls back to the short id, muted, when the anchor is gone', () => {
    // Deleted, or pulled out from under the tab by a sync. The axis still
    // filters — the canvas is empty — so the chip has to stay, and the id
    // reads as an identifier standing in for a name rather than as a name.
    const markup = render({ state: near(), anchorTitle: null, showing: { shown: 0, total: 311 } });
    expect(markup).toContain('01m12qxf');
    const label = markup.slice(markup.indexOf('01m12qxf') - 120, markup.indexOf('01m12qxf'));
    expect(label).toContain('text-ink-400');
  });

  it('offers 1, 2 and 3, with the current reach marked', () => {
    for (const hops of [1, 2, 3] as const) {
      const markup = render({ state: near(hops), anchorTitle: 'The anchor node' });
      const steps = [...markup.matchAll(/<button\b([^>]*)>(\d)<\/button>/g)];
      expect(steps.map((step) => step[2])).toEqual(['1', '2', '3']);
      // Exactly one is lit, and it is the one the filter is actually at.
      const lit = steps.filter((step) => (step[1] ?? '').includes('--color-ink-700'));
      expect(lit).toHaveLength(1);
      expect(lit[0]![2]).toBe(String(hops));
    }
  });

  it('draws no stepper when nothing is anchored', () => {
    // There is nothing to be near, so there is no reach to set. Rendered with
    // the rest of the cluster showing, so this is the absence of the stepper
    // rather than the absence of a cluster.
    const markup = render({ state: { ...NO_FILTER, frontier: true }, focusTitle: 'a node' });
    expect(markup).toContain('applied');
    expect([...markup.matchAll(/<button\b[^>]*>(\d)<\/button>/g)]).toEqual([]);
  });

  it('keeps the stepper inside the chip, so the strip’s overflow folds them together', () => {
    // Past three chips the strip folds the remainder into `+n more`. A stepper
    // rendered as the chip's sibling would be left behind in the row, pointing
    // at an anchor that had gone into the popover.
    const markup = render({ state: near(), anchorTitle: 'The anchor node' });
    const chip = markup.slice(markup.indexOf('The anchor node'));
    const step = chip.indexOf('>1</button>');
    const dismiss = chip.indexOf('✕');
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThan(dismiss);
  });
});

// ── no icon-only button ships without a name ─────────────────────────────

/**
 * The sweep, and the whole point of it: a 14px hand-drawn glyph is not a
 * label, and the rail is exactly where a reader goes when they do not already
 * know what something does.
 *
 * Two mechanisms, deliberately, because neither one covers the whole rail.
 *
 * `FilterRail.tsx`'s button primitives — `RailButton`, `IconButton`,
 * `StripButton` — and `Segmented`'s options take `title` as a REQUIRED prop, so
 * an icon button written through them cannot compile untitled. That is the half
 * that reaches inside the strip's popovers, which no static rendering can open.
 *
 * This is the runtime half, for the raw `<button>`s that come through neither:
 * it walks every button in every rendering below and fails on any whose content
 * carries no word — only glyphs, or only an svg.
 */

interface RenderedButton {
  attrs: string;
  inner: string;
}

const buttonsIn = (markup: string): RenderedButton[] =>
  [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => ({
    attrs: match[1] ?? '',
    inner: match[2] ?? '',
  }));

/** What a reader can actually read: tags out, so an svg contributes nothing. */
const words = (inner: string): string => inner.replace(/<[^>]*>/g, '');

/** No letter and no digit — an svg, a `✕`, a `▾`, a `→`. */
const iconOnly = (button: RenderedButton): boolean => !/[\p{L}\p{N}]/u.test(words(button.inner));

const named = (button: RenderedButton): boolean => /\stitle="[^"]+"/.test(button.attrs);

/**
 * Every state that draws a control the resting rail does not. Rendered in both
 * shapes, so a control added to either one is swept without anybody coming
 * back here to add it.
 */
const STATES: readonly (readonly [string, Partial<FilterRailProps>])[] = [
  ['at rest', {}],
  ['pinned collapsed', { railMode: 'collapsed' }],
  // The tree direction switch (→ / ↓) draws only in tree mode, and it is the
  // one control whose label is a glyph rather than a word.
  ['tree mode', { view: { mode: 'tree', direction: 'RIGHT' } }],
  ['camera locked', { cameraLocked: true }],
  ['follow off', { followEnabled: false }],
  ['the canvas maximized', { canvasMaximized: true }],
  ['the panes open', { activityOpen: true, terminalOpen: true }],
  // Chips, their dismiss buttons and the clear-all.
  [
    'filters applied',
    {
      state: { ...NO_FILTER, frontier: true, needsMe: true, text: 'elk' },
      focusTitle: 'a focused node',
      resting: restingFilter(['session']),
    },
  ],
  ['nothing matches', { showing: { shown: 0, total: 9 }, state: { ...NO_FILTER, frontier: true } }],
  // The anchor chip and the three stepper buttons inside it.
  [
    'a neighbourhood',
    {
      state: { ...NO_FILTER, neighbourhood: { anchor: 'anchor-id', hops: 2 } },
      anchorTitle: 'The anchor node',
    },
  ],
  // The same, with the anchor gone from the graph: the chip falls back to the
  // short id, and the canvas behind it is empty.
  [
    'an anchor that is no longer in the graph',
    {
      state: { ...NO_FILTER, neighbourhood: { anchor: '01M12QXF1RD0VFTF19Q4XY4BSH', hops: 1 } },
      anchorTitle: null,
      showing: { shown: 0, total: 311 },
    },
  ],
];

describe('every icon-only button in the rail names itself', () => {
  it('in both shapes, in every state that draws one', () => {
    const untitled: string[] = [];
    let swept = 0;
    for (const collapsed of [false, true]) {
      for (const [what, over] of STATES) {
        for (const button of buttonsIn(render({ ...over, collapsed }))) {
          if (!iconOnly(button)) continue;
          swept += 1;
          if (!named(button)) {
            untitled.push(`${collapsed ? 'strip' : 'wide rail'} / ${what}: ${button.inner}`);
          }
        }
      }
    }
    expect(untitled).toEqual([]);
    // A sweep that quietly found nothing to check would pass forever.
    expect(swept).toBeGreaterThan(20);
  });

  it('sweeps the strip’s icons, which is all the strip is', () => {
    const strip = buttonsIn(render({ collapsed: true }));
    expect(strip.filter(iconOnly).length).toBeGreaterThanOrEqual(8);
    expect(strip.every(named)).toBe(true);
  });

  it('the rule itself catches an untitled icon button', () => {
    // Otherwise the sweep above proves only that its regex found nothing.
    const bare = buttonsIn('<button type="button"><svg aria-label="x"></svg></button>');
    expect(bare.filter((b) => iconOnly(b) && !named(b))).toHaveLength(1);
    const titled = buttonsIn('<button type="button" title="a name"><svg></svg></button>');
    expect(titled.filter((b) => iconOnly(b) && !named(b))).toEqual([]);
    // A button that says what it is in words needs no tooltip, and is not swept.
    expect(buttonsIn('<button type="button">collapse</button>').filter(iconOnly)).toEqual([]);
    // An empty title is not a name.
    expect(buttonsIn('<button title=""><svg></svg></button>').filter(named)).toEqual([]);
  });
});

// ── one shape, one path ──────────────────────────────────────────────────

const PAGE = readFileSync(
  fileURLToPath(new URL('../pages/CanvasPage.tsx', import.meta.url)),
  'utf8',
);

/**
 * That the manual pin re-frames the camera exactly as the automatic collapse
 * does is a claim about the page's shape rather than about any one rendering:
 * there is ONE value for "the rail is a strip", and the rail's prop, the
 * applied cluster's move and the camera's refit string all read it. Driving the
 * page to check it would need a daemon, a router and a canvas, to say something
 * weaker — that the three agreed on the day the test was written.
 */
describe('the page drives one rail shape', () => {
  it('composes the pin around the width’s answer, in one place', () => {
    expect(PAGE).toContain('const railCollapsed = railIsStrip(prefs.railMode, railAutoCollapsed);');
    // Exactly one definition — no second opinion for anything to read instead.
    expect(PAGE.match(/\brailCollapsed\s*=(?!=)/g)).toHaveLength(1);
  });

  it('gives the camera’s refit string that same value', () => {
    // The refit key changes when the region changes width; the rail changing
    // shape by hand changes the region's width exactly as the window doing it
    // does, so it must ride the same key.
    expect(PAGE).toMatch(/refit=\{`[^`]*\$\{railCollapsed \? 'strip' : 'rail'\}/);
  });

  it('gives the rail and the applied cluster that same value too', () => {
    expect(PAGE).toContain('collapsed={railCollapsed}');
    expect(PAGE).toContain('{railCollapsed && (');
  });

  it('leaves the width’s own transition pure and unforked', () => {
    // `railCollapsedNext` stays the single account of how width decides; the
    // mode composes around it and never re-implements it.
    expect(PAGE).toContain('railCollapsedNext(region.clientWidth, railCollapsed)');
  });
});

describe('the touched-within control', () => {
  it('offers any and the three windows, each naming itself', () => {
    const rail = render();
    expect(rail).toContain('touched within');
    for (const label of ['>any<', '>7d<', '>30d<', '>90d<']) expect(rail).toContain(label);
    expect(rail).toContain('however long ago it was last touched');
    expect(rail).toContain('only nodes touched in the last 30 days');
  });

  it('reads its own state back — the window in force is the selected segment', () => {
    // `Segmented` marks the live option with the raised background, so the
    // rail says which window is on without the reader opening anything.
    const any = render();
    const thirty = render({ state: { ...NO_FILTER, touchedWithin: 30 } });
    expect(any).not.toEqual(thirty);
    expect(thirty).toContain('touched: 30d');
  });

  it('counts on the strip, where the control itself is behind a popover', () => {
    // The strip's filters popover only exists after a click, which
    // `renderToStaticMarkup` cannot make — so what the strip can be held to is
    // that the window shows up in the badge counting what is applied.
    const strip = render({ collapsed: true, state: { ...NO_FILTER, touchedWithin: 7 } });
    expect(strip).toContain('the badge counts what is applied');
    expect(strip).toContain('>1</span>');
    expect(render({ collapsed: true })).not.toContain('>1</span>');
  });
});
