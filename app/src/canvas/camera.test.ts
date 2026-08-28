import { describe, expect, it } from 'vitest';
import { ROOT } from '../data/graph.js';
import {
  BRING_INTO_VIEW_MARGIN,
  CAMERA_EVENT_KINDS,
  FRAME_ALL_FIT,
  FRAME_MIN_VIEW,
  FRAME_NODE_FIT,
  PAN_OPTIONS,
  applyLock,
  bringIntoView,
  cameraIntent,
  frameRectOf,
  intentFor,
  isMove,
  showingFor,
  type CameraEvent,
  type CameraEventKind,
  type CameraIntent,
} from './camera.js';

/**
 * The camera, from both sides: the table that says what an event means, and
 * the arithmetic that carries the two moving intents out.
 *
 * Both halves are pure on purpose. The camera used to be five effects reacting
 * to five props, which is a thing you can only test by driving a canvas; what
 * is left in the component is "apply this intent to that viewport", and
 * everything a reader would want pinned is below.
 */

// ── the table ────────────────────────────────────────────────────────────

/**
 * One sample event per kind, as a record keyed by the kind. The type is what
 * makes this a totality check rather than a list: adding a variant to
 * `CameraEvent` without adding it here is a compile error, and `intentFor`'s
 * own switch has no default — so an event with no row cannot exist in either
 * direction.
 */
const SAMPLE: Record<CameraEventKind, CameraEvent> = {
  'focus-change': { kind: 'focus-change', focusId: 'node-a' },
  'drill-in': { kind: 'drill-in', id: 'node-a' },
  'link-click': { kind: 'link-click', id: 'node-b' },
  'menu-zoom': { kind: 'menu-zoom', id: 'node-d' },
  'view-mode-switch': { kind: 'view-mode-switch' },
  'region-refit': { kind: 'region-refit', showing: { kind: 'node', id: 'node-a' } },
  'user-select': { kind: 'user-select', id: 'node-c' },
  'graph-change': { kind: 'graph-change' },
  'filter-set-change': { kind: 'filter-set-change' },
  'programmatic-select': { kind: 'programmatic-select' },
  'window-resize': { kind: 'window-resize' },
};

describe('the event → intent table', () => {
  it('answers every event kind it declares', () => {
    for (const kind of CAMERA_EVENT_KINDS) {
      expect(intentFor(SAMPLE[kind])).toBeTruthy();
    }
    // And the declared list is the whole domain, not a subset someone stopped
    // adding to.
    expect([...CAMERA_EVENT_KINDS].sort()).toEqual(Object.keys(SAMPLE).sort());
  });

  it('frames the node a focus change lands on', () => {
    expect(intentFor({ kind: 'focus-change', focusId: 'node-a' })).toEqual({
      kind: 'frame-node',
      id: 'node-a',
    });
  });

  it('frames the whole drawing at the root, where there is no node to frame', () => {
    expect(intentFor({ kind: 'focus-change', focusId: ROOT })).toEqual({ kind: 'frame-all' });
  });

  it('frames the target of a drill-in and of a relation link', () => {
    expect(intentFor({ kind: 'drill-in', id: 'node-a' })).toEqual({
      kind: 'frame-node',
      id: 'node-a',
    });
    // The link click also changes the selection, and the selection row would
    // say bring-into-view. The more specific row wins: following a relation is
    // a request to go and look at the other end.
    expect(intentFor({ kind: 'link-click', id: 'node-b' })).toEqual({
      kind: 'frame-node',
      id: 'node-b',
    });
  });

  it('frames the node the menu was opened on when `zoom` is picked', () => {
    // The node menu's one camera item, and the only row that moves the view
    // without moving anything else — the focus stays put, the selection stays
    // what it was. Same frame as a drill-in, minus the re-rooting.
    expect(intentFor({ kind: 'menu-zoom', id: 'node-d' })).toEqual({
      kind: 'frame-node',
      id: 'node-d',
    });
  });

  it('frames the new drawing after a view-mode switch', () => {
    expect(intentFor({ kind: 'view-mode-switch' })).toEqual({ kind: 'frame-all' });
  });

  it('puts back what the camera was showing when the region changes shape', () => {
    expect(intentFor({ kind: 'region-refit', showing: { kind: 'node', id: 'node-a' } })).toEqual({
      kind: 'frame-node',
      id: 'node-a',
    });
    expect(intentFor({ kind: 'region-refit', showing: { kind: 'all' } })).toEqual({
      kind: 'frame-all',
    });
    // Restored the way it was made: a node the reader was panned to comes back
    // as a pan, at the zoom they had. Re-framing it would take the zoom, and
    // re-framing the focus instead would undo the pan a click before it — the
    // panel opening is itself a region change, so that pair happens on every
    // first click at the canvas edge.
    expect(intentFor({ kind: 'region-refit', showing: { kind: 'in-view', id: 'node-c' } })).toEqual({
      kind: 'bring-into-view',
      id: 'node-c',
    });
    // Nothing shown yet: a region change is not a reason to start.
    expect(intentFor({ kind: 'region-refit', showing: null })).toEqual({ kind: 'hold' });
  });

  it('brings a node a person picked into view, wherever they picked it', () => {
    expect(intentFor({ kind: 'user-select', id: 'node-c' })).toEqual({
      kind: 'bring-into-view',
      id: 'node-c',
    });
  });

  it('frames what is left when a filter edit changed the drawn set', () => {
    // 01m023hm25, superseding the hold this row used to be: a filter edit is
    // the reader's own gesture about what is visible, so the camera answers it
    // with the frame the whole drawing gets everywhere else.
    expect(intentFor({ kind: 'filter-set-change' })).toEqual({ kind: 'frame-all' });
  });

  it('answers the filter unconditionally, because the condition is the event', () => {
    // The row cannot ask whether anything changed — it has no drawing. The
    // event itself carries that: `reframe.ts` raises it only when the drawn
    // ids came out different, and a no-op toggle raises nothing at all. So
    // there is exactly one intent here and no hedge, which is what keeps this
    // a table. `reframe.test.ts` is where the no-op is pinned.
    expect(intentFor({ kind: 'filter-set-change' })).toEqual(
      intentFor({ kind: 'view-mode-switch' }),
    );
  });

  it('holds for everything that happened to the reader rather than by them', () => {
    // A sync pull can rewrite half the graph; the app restores a selection
    // from the URL; the window is resized. None of them are an instruction to
    // look somewhere else. The filter used to be in this list and is not any
    // more — it was the one member nobody had asked for, which is the whole of
    // 01m023hm25.
    for (const kind of ['graph-change', 'programmatic-select', 'window-resize'] as const) {
      expect(intentFor(SAMPLE[kind])).toEqual({ kind: 'hold' });
    }
  });
});

// ── the lock ─────────────────────────────────────────────────────────────

describe('the camera lock', () => {
  it('turns every intent into a hold', () => {
    const intents: CameraIntent[] = [
      { kind: 'frame-node', id: 'node-a' },
      { kind: 'frame-all' },
      { kind: 'bring-into-view', id: 'node-a' },
      { kind: 'hold' },
    ];
    for (const intent of intents) expect(applyLock(intent, true)).toEqual({ kind: 'hold' });
  });

  it('changes nothing when it is off', () => {
    const intent: CameraIntent = { kind: 'frame-node', id: 'node-a' };
    expect(applyLock(intent, false)).toBe(intent);
  });

  it('suppresses every event there is, not a list of them', () => {
    // The channel stores a request only for an intent that moves something.
    // Nothing survives the lock as a move, so nothing can be banked while
    // locked — which is what makes unlocking move nothing.
    for (const kind of CAMERA_EVENT_KINDS) {
      expect(isMove(cameraIntent(SAMPLE[kind], true))).toBe(false);
    }
  });

  it('suppresses the filter re-frame like anything else that asks', () => {
    // The lock is a mode, not a list: the newest moving row is covered by the
    // same one check every other row goes through, and the raiser does not
    // pre-check it — it raises, and the lock refuses.
    expect(cameraIntent({ kind: 'filter-set-change' }, true)).toEqual({ kind: 'hold' });
    expect(cameraIntent({ kind: 'filter-set-change' }, false)).toEqual({ kind: 'frame-all' });
  });

  it('leaves the table alone when it is off', () => {
    for (const kind of CAMERA_EVENT_KINDS) {
      expect(cameraIntent(SAMPLE[kind], false)).toEqual(intentFor(SAMPLE[kind]));
    }
  });
});

// ── framing ──────────────────────────────────────────────────────────────

describe('frameRectOf', () => {
  it('keeps the surroundings of a small card in shot, centred on it', () => {
    const rect = frameRectOf({ x: 1000, y: 1000, width: 240, height: 100 });
    expect(rect.width).toBe(FRAME_MIN_VIEW.width);
    expect(rect.height).toBe(FRAME_MIN_VIEW.height);
    // The card's centre is still the frame's centre.
    expect(rect.x + rect.width / 2).toBe(1000 + 240 / 2);
    expect(rect.y + rect.height / 2).toBe(1000 + 100 / 2);
  });

  it('leaves a container bigger than the minimum exactly as it is', () => {
    const big = { x: 0, y: 0, width: 2000, height: 1400 };
    expect(frameRectOf(big)).toEqual(big);
  });
});

describe('nothing animates', () => {
  it('asks for duration 0 on every move — this chassis is a WKWebView', () => {
    expect(FRAME_ALL_FIT.duration).toBe(0);
    expect(FRAME_NODE_FIT.duration).toBe(0);
    expect(PAN_OPTIONS.duration).toBe(0);
  });
});

// ── bring-into-view ──────────────────────────────────────────────────────

/** A 1000×800 region at zoom 1 with the origin at its top left. */
const REGION = { width: 1000, height: 800 };
const AT_REST = { x: 0, y: 0, zoom: 1 };
const M = BRING_INTO_VIEW_MARGIN;

const pan = (node: { x: number; y: number; width: number; height: number }, viewport = AT_REST) =>
  bringIntoView({ viewport, region: REGION, node, margin: M });

describe('bringIntoView', () => {
  it('does nothing for a node that is already fully visible', () => {
    expect(pan({ x: 300, y: 300, width: 240, height: 100 })).toBeNull();
  });

  it('does nothing for a node sitting exactly on its margin', () => {
    // The margin is the requirement, not a target: a node that already has it
    // is a node nobody asked to move.
    expect(pan({ x: M, y: M, width: 100, height: 100 })).toBeNull();
    expect(pan({ x: REGION.width - M - 100, y: REGION.height - M - 100, width: 100, height: 100 })).toBeNull();
  });

  it('pans by the smallest amount that clears the margin', () => {
    // One pixel inside the margin costs one pixel of pan, and no more.
    expect(pan({ x: M - 1, y: 300, width: 100, height: 100 })).toEqual({ x: 1, y: 0, zoom: 1 });
  });

  it('pulls a node in from off each edge', () => {
    // Off the left: it ends with its left edge on the margin.
    expect(pan({ x: -500, y: 300, width: 240, height: 100 })).toEqual({
      x: M + 500,
      y: 0,
      zoom: 1,
    });
    // Off the right: its right edge lands on the far margin.
    expect(pan({ x: 1400, y: 300, width: 240, height: 100 })).toEqual({
      x: REGION.width - M - (1400 + 240),
      y: 0,
      zoom: 1,
    });
    // Off the top, and off the bottom.
    expect(pan({ x: 300, y: -200, width: 240, height: 100 })).toEqual({ x: 0, y: M + 200, zoom: 1 });
    expect(pan({ x: 300, y: 900, width: 240, height: 100 })).toEqual({
      x: 0,
      y: REGION.height - M - (900 + 100),
      zoom: 1,
    });
  });

  it('pans both axes at once for a node off the corner', () => {
    expect(pan({ x: -100, y: -100, width: 200, height: 200 })).toEqual({
      x: M + 100,
      y: M + 100,
      zoom: 1,
    });
  });

  it('brings a partially visible node fully in — the canvas-edge click', () => {
    // The live case: a card straddling the right edge, clicked. Only the part
    // hanging over, plus the margin, is moved.
    const node = { x: 900, y: 300, width: 240, height: 100 };
    expect(pan(node)).toEqual({ x: REGION.width - M - 1140, y: 0, zoom: 1 });
  });

  it('never changes the zoom', () => {
    const viewport = { x: -400, y: -200, zoom: 0.35 };
    const next = pan({ x: 5000, y: 5000, width: 240, height: 100 }, viewport);
    expect(next?.zoom).toBe(0.35);
  });

  it('measures the node on screen, so the pan is in screen pixels at any zoom', () => {
    // At half scale a 240-wide card is 120 on screen; a card whose flow x is
    // 2400 sits at 1200 − 0 = 1200, which is past the right edge by 200 plus
    // the margin.
    const viewport = { x: 0, y: 0, zoom: 0.5 };
    const next = pan({ x: 2400, y: 200, width: 240, height: 100 }, viewport);
    expect(next).toEqual({ x: REGION.width - M - (1200 + 120), y: 0, zoom: 0.5 });
  });

  it('leaves a node that spans the whole region alone', () => {
    // A container taller and wider than the canvas overflows both ends at
    // once, and there is no pan that fixes that — aligning one edge shoves the
    // rest off the other. It is on screen; that is what was asked for.
    expect(pan({ x: -500, y: -500, width: 3000, height: 3000 })).toBeNull();
  });

  it('still pulls an oversized node in when it is off the screen entirely', () => {
    // Too big to fit with margins, but nowhere near the viewport: the reader
    // gets its leading corner rather than nothing.
    const next = pan({ x: 4000, y: 300, width: 2000, height: 100 });
    expect(next).toEqual({ x: -(4000 - M), y: 0, zoom: 1 });
  });

  it('accounts for where the viewport already is', () => {
    // The same node is visible or not depending on where the canvas is: at
    // pan −3000 a node at flow x 3200 sits at screen x 200.
    expect(pan({ x: 3200, y: 400, width: 240, height: 100 }, { x: -3000, y: 0, zoom: 1 })).toBeNull();
    expect(pan({ x: 3200, y: 400, width: 240, height: 100 }, { x: -3400, y: 0, zoom: 1 })).toEqual({
      x: -3400 + (M + 200),
      y: 0,
      zoom: 1,
    });
  });
});

describe('showingFor', () => {
  // The subject a move leaves the camera showing. One mapping, because a tab
  // spawned at a node needs to name its subject BEFORE the move is applied,
  // and the applier names the same one after.
  it('maps each move to the target a region change puts back', () => {
    expect(showingFor({ kind: 'frame-all' })).toEqual({ kind: 'all' });
    expect(showingFor({ kind: 'frame-node', id: '01abc' })).toEqual({ kind: 'node', id: '01abc' });
    expect(showingFor({ kind: 'bring-into-view', id: '01abc' })).toEqual({
      kind: 'in-view',
      id: '01abc',
    });
  });

  it('round-trips through the region-refit row, so naming it early is safe', () => {
    // The whole reason a subject may be named before its move is made: a
    // refit re-asks for the intent the target came from, so the answer is the
    // same whichever side of the move it was named on.
    for (const move of [
      { kind: 'frame-all' },
      { kind: 'frame-node', id: '01abc' },
      { kind: 'bring-into-view', id: '01abc' },
    ] as const) {
      expect(intentFor({ kind: 'region-refit', showing: showingFor(move) })).toEqual(move);
    }
  });
});
