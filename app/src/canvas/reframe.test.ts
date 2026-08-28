import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { XY } from './geometry.js';
import { armReframe, reframeOutcome, type PendingReframe } from './reframe.js';

/**
 * The filter re-frame — 01m023hm25 — from the only two sides it has.
 *
 * Below is a model of the canvas's commit loop, small enough to drive by hand
 * and faithful in the one respect that matters: a filter changes what is
 * VISIBLE on the spot, and the layout for it arrives a debounce and a worker
 * round trip later. Every bug this mechanism can have is a bug about that gap
 * — framing the new set at the old coordinates, framing twice, framing for a
 * broadcast nobody asked for, or never framing at all — so the model has the
 * gap in it and the tests walk through it a commit at a time.
 */

const layout = (ids: readonly string[]): Map<string, XY> =>
  new Map(ids.map((id) => [id, { x: 0, y: 0 }]));

/**
 * A canvas, as the re-frame sees one. `recompose` is the commit where the new
 * predicates reach the flow array — still drawn from the old layout, which is
 * why cards that survived are on screen and cards that were revealed are not.
 * `relayout` is the engine answering: the new positions land one commit, and
 * the composition made from them lands the next.
 */
function canvas(start: readonly string[]) {
  let laidFrom = layout(start);
  let drawn: ReadonlySet<string> = new Set(start);
  let current = true;
  let pending: PendingReframe | null = null;
  let frames = 0;

  const commit = () => {
    const outcome = reframeOutcome(pending, { drawn, laidFrom, current });
    if (outcome === 'wait') return;
    pending = null;
    if (outcome === 'frame') frames += 1;
  };

  return {
    /** A rail edit: the marker is armed against the picture on screen now. */
    gesture() {
      pending = armReframe(pending, { drawn, laidFrom, current });
      commit();
    },
    /** The flow array catches up with the predicates, on the old layout. */
    recompose(visible: readonly string[]) {
      drawn = new Set(visible.filter((id) => laidFrom.has(id)));
      // The canvas's own staleness answer: a node the engine has not placed
      // yet is a node the drawing is missing.
      current = visible.every((id) => laidFrom.has(id));
      commit();
    },
    /** ELK answered. Two commits: the positions, then the composition. */
    relayout(visible: readonly string[]) {
      laidFrom = layout(visible);
      current = false;
      commit();
      drawn = new Set(visible);
      current = true;
      commit();
    },
    get frames() {
      return frames;
    },
    get armed() {
      return pending !== null;
    },
  };
}

describe('a filter edit frames what is left', () => {
  it('frames once the drawing it asked for exists', () => {
    const screen = canvas(['a', 'b', 'c']);
    screen.gesture();
    screen.recompose(['a', 'b']);
    // Nothing yet, and this is the point of `laidFrom`: the cards that
    // survived are still sitting where the old layout put them, and a frame
    // taken here would be undone by the reflow a moment later.
    expect(screen.frames).toBe(0);
    expect(screen.armed).toBe(true);

    screen.relayout(['a', 'b']);
    expect(screen.frames).toBe(1);
    expect(screen.armed).toBe(false);
  });

  it('frames an edit that put cards back, not just one that took them away', () => {
    const screen = canvas(['a']);
    screen.gesture();
    // A reveal: the new nodes have no position yet, so the drawing is stale
    // from the moment of the gesture until the engine answers.
    screen.recompose(['a', 'b', 'c']);
    expect(screen.frames).toBe(0);
    screen.relayout(['a', 'b', 'c']);
    expect(screen.frames).toBe(1);
  });

  it('frames nothing more once it has framed', () => {
    const screen = canvas(['a', 'b', 'c']);
    screen.gesture();
    screen.recompose(['a', 'b']);
    screen.relayout(['a', 'b']);
    expect(screen.frames).toBe(1);
    // Later commits — a broadcast, a collapse, anything at all — find nothing
    // armed and answer nothing.
    screen.recompose(['a']);
    screen.relayout(['a']);
    expect(screen.frames).toBe(1);
  });
});

describe('an edit that changed nothing moves nothing', () => {
  it('consumes the gesture without framing when the same cards come back', () => {
    // The live case: a type toggled that no node on this canvas has. The
    // predicates change, the projection is rebuilt, the engine runs — and the
    // drawing is the one that was already there.
    const screen = canvas(['a', 'b', 'c']);
    screen.gesture();
    screen.recompose(['a', 'b', 'c']);
    screen.relayout(['a', 'b', 'c']);
    expect(screen.frames).toBe(0);
    expect(screen.armed).toBe(false);
  });

  it('measures the set, not the layout: the same cards moved is still no frame', () => {
    // A relayout always hands back a new map, so identity cannot be the test.
    const before = new Set(['a', 'b']);
    expect(
      reframeOutcome(
        { before, laidFrom: layout(['a', 'b']) },
        { drawn: new Set(['b', 'a']), laidFrom: layout(['a', 'b']), current: true },
      ),
    ).toBe('drop');
  });
});

describe('a change nobody asked for moves nothing', () => {
  it('ignores a broadcast that rewrote the canvas, with no gesture armed', () => {
    // Identical mechanics to the framing case above — the drawn set changes,
    // the engine reflows — and the camera never hears about it. Ambient still
    // holds, and it holds by there being no marker rather than by a rule.
    const screen = canvas(['a', 'b', 'c']);
    screen.recompose(['a', 'b', 'c', 'd']);
    screen.relayout(['a', 'b', 'c', 'd']);
    expect(screen.frames).toBe(0);
    expect(screen.armed).toBe(false);
  });

  it('answers `wait` for any drawing at all when nothing is armed', () => {
    for (const current of [true, false]) {
      expect(
        reframeOutcome(null, { drawn: new Set(['a']), laidFrom: layout(['a']), current }),
      ).toBe('wait');
    }
  });
});

describe('typing settles into one frame', () => {
  it('coalesces a burst of keystrokes, however many predicates go past', () => {
    // Each keystroke is a gesture and each one narrows the canvas further. The
    // relayout debounce means the engine runs once, at the end; the marker
    // arms once, at the start; and the camera moves once, when the two meet.
    const screen = canvas(['alpha', 'beta', 'gamma', 'delta']);
    screen.gesture();
    screen.recompose(['alpha', 'beta', 'gamma', 'delta']);
    screen.gesture();
    screen.recompose(['alpha', 'beta']);
    screen.gesture();
    screen.recompose(['alpha']);
    expect(screen.frames).toBe(0);

    screen.relayout(['alpha']);
    expect(screen.frames).toBe(1);
    expect(screen.armed).toBe(false);
  });

  it('frames per settle when the typing is slower than the debounce', () => {
    // A typist slower than the debounce gets a layout per keystroke, and each
    // settled layout is a settled edit. One frame per settle is the ruling's
    // "once the relayout settles" — not one frame per burst of any length.
    const screen = canvas(['alpha', 'beta', 'gamma']);
    screen.gesture();
    screen.recompose(['alpha', 'beta']);
    screen.relayout(['alpha', 'beta']);
    screen.gesture();
    screen.recompose(['alpha']);
    screen.relayout(['alpha']);
    expect(screen.frames).toBe(2);
  });

  it('frames nothing when the word is typed and then deleted', () => {
    // Re-arming keeps the FIRST picture, so what is compared is the canvas
    // before the reader started against the canvas after they stopped. Six
    // predicates went past and the drawing is the one they began with.
    const screen = canvas(['alpha', 'beta', 'gamma']);
    screen.gesture();
    screen.recompose(['alpha']);
    screen.gesture();
    screen.recompose(['alpha', 'beta', 'gamma']);
    screen.relayout(['alpha', 'beta', 'gamma']);
    expect(screen.frames).toBe(0);
    expect(screen.armed).toBe(false);
  });

  it('keeps the first picture when a marker is armed twice', () => {
    const first: PendingReframe = { before: new Set(['a']), laidFrom: layout(['a']) };
    const again = armReframe(first, {
      drawn: new Set(['a', 'b']),
      laidFrom: layout(['a', 'b']),
      current: true,
    });
    expect(again).toBe(first);
  });
});

describe('a filter that hides everything', () => {
  it('consumes the gesture rather than waiting for a layout that never runs', () => {
    // An empty graph is not laid out — the canvas skips the engine — so a
    // marker left armed here would wait forever, and then fire on whatever
    // brought the cards back.
    const screen = canvas(['a', 'b']);
    screen.gesture();
    screen.recompose([]);
    expect(screen.frames).toBe(0);
    expect(screen.armed).toBe(false);
  });

  it('does not fire later when something else fills the canvas again', () => {
    const screen = canvas(['a', 'b']);
    screen.gesture();
    screen.recompose([]);
    // A broadcast, a cleared filter somewhere else, a reload of the graph:
    // whatever brings cards back, the gesture that emptied the canvas is spent.
    screen.relayout(['a', 'b', 'c']);
    expect(screen.frames).toBe(0);
  });

  it('drops an empty drawing before asking whether it has been laid out', () => {
    // The order the questions are asked in, said directly: an empty canvas
    // never gets a new layout, so a `laidFrom` test in front of this one would
    // answer `wait` for good.
    const laidFrom = layout(['a', 'b']);
    expect(
      reframeOutcome({ before: new Set(['a', 'b']), laidFrom }, { drawn: new Set(), laidFrom, current: true }),
    ).toBe('drop');
  });
});

describe('a stale drawing answers nothing', () => {
  it('waits while a node the engine has not placed is still missing', () => {
    const laidFrom = layout(['a']);
    expect(
      reframeOutcome(
        { before: new Set(['a']), laidFrom },
        { drawn: new Set(['a']), laidFrom: layout(['a', 'b']), current: false },
      ),
    ).toBe('wait');
  });

  it('waits while the drawing is still the one the gesture was made against', () => {
    const laidFrom = layout(['a', 'b', 'c']);
    expect(
      reframeOutcome(
        { before: new Set(['a', 'b', 'c']), laidFrom },
        // Composed for the new predicates, placed by the old layout: the set
        // has changed and the coordinates have not.
        { drawn: new Set(['a', 'b']), laidFrom, current: true },
      ),
    ).toBe('wait');
  });
});

// ── the wiring ───────────────────────────────────────────────────────────

/**
 * Where the two halves live. The mechanism is only sound if the gesture is
 * armed in exactly one place and the intent raised in exactly one other — a
 * second raiser is a second frame, and a second armer is a filter leg with its
 * own opinion of the camera.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const CANVAS = read('./Canvas.tsx');
const PAGE = read('../pages/CanvasPage.tsx');
const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0;

describe('one armer, one raiser', () => {
  it('raises the intent from the canvas, once', () => {
    expect(count(CANVAS, /raise\(\{\s*kind: 'filter-set-change'/g)).toBe(1);
  });

  it('arms once per filter gesture, and only where a gesture is made', () => {
    // Two armers, and the list is the point: one per SOURCE of filter
    // gestures, each arming exactly once.
    //
    // `applyFilter` is the whole rail — every toggle, chip, keystroke and
    // clear-all — and its focus-chip leg deliberately does not arm: that leg
    // moves the tab, a move frames on its own account, and arming it as well
    // would be two answers to one gesture.
    //
    // `showNeighbourhood` is the node menu's **show neighbourhood**
    // (`01m12qxf1r` §5), which is a filter gesture made somewhere the rail
    // cannot reach. It arms for the same reason every rail leg does: the
    // canvas frames what the edit left behind (01m023hm25). It raises no
    // camera intent beside the arm — `tabs/wiring.test.ts` pins that half.
    //
    // A THIRD armer appearing here is what this is watching for. Adding one
    // means a new place a reader can change what is on the canvas, and it
    // needs the same two answers these two have: does it arm, and does it
    // raise. Do not simply bump the number.
    const armers = [...PAGE.matchAll(/const (\w+) = useCallback\(([\s\S]*?)\n  \);/g)]
      .filter(([, , body]) => /store\.armFilterEdit\(/.test(body ?? ''))
      .map(([, name, body]) => [name ?? '', count(body ?? '', /store\.armFilterEdit\(/g)] as const)
      // By name, so the list says WHO arms rather than what order the page
      // happens to declare its callbacks in.
      .sort(([a], [b]) => a.localeCompare(b));
    expect(armers).toEqual([
      ['applyFilter', 1],
      ['showNeighbourhood', 1],
    ]);
    // And nothing outside a named gesture arms at all.
    expect(count(PAGE, /store\.armFilterEdit\(/g)).toBe(armers.length);
  });

  it('never watches the filter itself, which is what keeps a broadcast ambient', () => {
    // The canvas is handed the projection on every broadcast and on every
    // filter edit alike. Only the marker tells them apart, so the marker is
    // the only thing the re-frame may depend on.
    //
    // The tab id joined it with tabs (decision 01m11eymwk) and is the one
    // other thing allowed in here. It is not a second trigger — it is the
    // opposite, a guard: the counter is PER TAB, so switching between two
    // filtered tabs changes it without anyone having touched the rail, and
    // the arm has to be able to tell that apart from a gesture. What is still
    // absent is what this claim is about: the drawing, the projection and the
    // filter state itself.
    expect(CANVAS).toMatch(/\}, \[filterEdit, tabId\]\);/);
    expect(CANVAS).not.toMatch(/\}, \[filterEdit, (drawing|projection|filter)\b/);
  });
});
