import { ROOT } from '../data/graph.js';
import { expandTo, type Rect, type Size } from './geometry.js';

/**
 * The camera: one table, four intents, and every camera move in the app.
 *
 * What this replaced was five hand-rolled reactions — a latch cleared when the
 * focus changed, cleared again when the filter changed, again on a view-mode
 * switch, again a frame after the region resized, and a framing effect that
 * inferred from the cleared latch what it was supposed to be looking at. Each
 * one was locally reasonable and the set of them was unanswerable: nothing in
 * the code said what a link click, a drawer entry or a sync-pulled change was
 * supposed to do, so the answer was whichever reaction happened to notice.
 *
 * So the vocabulary comes first. Every event that could move the view raises
 * exactly ONE intent; `intentFor` is the whole of the mapping and the only
 * place the question is answered. A gesture that also changes the selection
 * still raises one intent — the more specific row wins, which is why a
 * relation-link click frames rather than merely bringing into view.
 *
 * Two constraints run through all of it, both frozen by earlier rulings:
 * frames are computed from the canvas's own geometry — the positions ELK
 * returned and the sizes the cards are drawn to — never from xyflow's
 * measurements, because `onlyRenderVisibleElements` means an off-screen card
 * has none. And nothing animates: the chassis is a WKWebView, so every move
 * lands on the frame it is asked for.
 */

// ── the vocabulary ───────────────────────────────────────────────────────

/**
 * What the camera does. Four, deliberately: anything a fifth would express is
 * a combination of pan and zoom that a reader could not predict from the
 * gesture that asked for it.
 */
export type CameraIntent =
  /** Put this node on screen with room around it. Zoom is whatever that takes. */
  | { kind: 'frame-node'; id: string }
  /** Frame the whole drawing. */
  | { kind: 'frame-all' }
  /**
   * The smallest pan that puts this node fully on screen, plus a margin. Zoom
   * never changes, and a node that is already fully visible is a no-op — the
   * user's view is left exactly where they put it.
   */
  | { kind: 'bring-into-view'; id: string }
  /** Move nothing. The resting answer, and the answer for most events. */
  | { kind: 'hold' };

export const HOLD: CameraIntent = { kind: 'hold' };

/**
 * An intent that actually moves something. Holding is not a move, and a
 * request to move is the only thing worth carrying around — so the type says
 * so, and nothing downstream has to re-check that a stored intent was not
 * `hold`.
 */
export type CameraMove = Exclude<CameraIntent, { kind: 'hold' }>;

/** Whether this intent moves the camera. The narrowing every applier needs. */
export function isMove(intent: CameraIntent): intent is CameraMove {
  return intent.kind !== 'hold';
}

/**
 * What the camera is currently showing, and how it came to be showing it —
 * the thing a region change puts back "in the new region".
 *
 * The `in-view` case is what keeps the two moving intents from fighting. A
 * click on a card at the canvas edge brings it into view AND opens the panel,
 * which changes the region a beat later; if the region change re-framed the
 * focus, every such click would pan to the card and then jump away from it.
 * So a pan that actually moved something becomes the camera's subject, and the
 * region change restores it the same way it was made — the same node on
 * screen, at the zoom the reader had. A pan that moved nothing does not: the
 * camera never left the framing it was holding, so that is still the subject.
 */
export type CameraTarget =
  | { kind: 'node'; id: string }
  | { kind: 'all' }
  | { kind: 'in-view'; id: string };

/**
 * The subject a move leaves the camera showing, once it has been made.
 *
 * The mapping is one-to-one and always was — the applier has set exactly this
 * beside each of its three branches since the target existed. It is a function
 * here because a second caller appeared: a tab spawned at a node arrives with
 * its move still PENDING, and the canvas has to be able to say what that tab
 * is going to be showing before anything has been applied. Two copies of a
 * three-line mapping is two places for the `in-view` case to be got wrong.
 *
 * Saying it up front is safe precisely because a region change re-asks rather
 * than remembers: `region-refit` maps the target straight back to the intent
 * it came from, so a subject named before the move is made and a subject named
 * after produce the same answer.
 */
export function showingFor(move: CameraMove): CameraTarget {
  switch (move.kind) {
    case 'frame-all':
      return { kind: 'all' };
    case 'frame-node':
      return { kind: 'node', id: move.id };
    case 'bring-into-view':
      return { kind: 'in-view', id: move.id };
  }
}

/**
 * Everything that happens to this canvas that could plausibly move the view.
 *
 * The events the camera answers with `hold` are in here as well as the ones
 * that move it, and that is the point: "a sync-pulled graph change does not
 * move the camera" is a decision, and a decision that is written down as an
 * absent effect is a decision nobody can find. They are raised nowhere —
 * holding is implemented by not watching — but the row is what says so.
 */
export type CameraEvent =
  /** The route's focus changed: breadcrumb, drill-in, focus-subtree, reload. */
  | { kind: 'focus-change'; focusId: string }
  /**
   * A double-click on a card. It reaches the camera as the focus change it
   * causes — the row is the ruling's answer for the gesture, not a second
   * raiser, and the two agree by construction because both frame the node.
   */
  | { kind: 'drill-in'; id: string }
  /** A relation link in the node panel. Changes the selection, not the focus. */
  | { kind: 'link-click'; id: string }
  /**
   * `zoom` on the node menu — the canvas popover or the panel's kebab, which
   * are one menu served twice. The only item in it that is a camera move, and
   * it is a move and nothing else: the focus stays where it is and the
   * selection stays what it was, so this is a row of its own rather than a
   * second raiser on `drill-in`, which moves the focus with it.
   *
   * It is an intent like any other, which is what makes the camera lock cover
   * it for free: a locked camera refuses a zoom asked for by name, the same
   * way it refuses one asked for by a focus change.
   */
  | { kind: 'menu-zoom'; id: string }
  /** The drawing changed shape: nested ⇄ tree, or the tree's direction. */
  | { kind: 'view-mode-switch' }
  /**
   * The canvas's region changed shape — divider released, panel opened or
   * closed, rail collapsed to its strip, drawer opened. `showing` is what the
   * camera had last moved to; nothing moved yet means there is nothing to put
   * back.
   */
  | { kind: 'region-refit'; showing: CameraTarget | null }
  /** A person picked a node, on any surface: the canvas, the activity drawer. */
  | { kind: 'user-select'; id: string }
  /** A broadcast landed — a CLI write, a hand edit, a sync pull. */
  | { kind: 'graph-change' }
  /**
   * A filter edit changed what is drawn: a status or type toggle, needs-me,
   * frontier, hide-archived, a chip dismissed, clear-all, a hidden type
   * revealed — or the text filter, once the relayout it caused has settled.
   *
   * The name says the *set* rather than the filter because the condition has
   * already been met by the time this is raised: `reframe.ts` compares the
   * drawn ids before the gesture against the drawn ids after the drawing
   * caught up, and raises this only when they differ. That is what lets the
   * row below be unconditional — a toggle that dropped no card raises no
   * event at all, rather than raising one the table then has to hedge on.
   */
  | { kind: 'filter-set-change' }
  /** The app selected something: a node it just created, a restored `?sel=`. */
  | { kind: 'programmatic-select' }
  /** The OS window resized. The user's pan is theirs; resizing does not take it. */
  | { kind: 'window-resize' };

export type CameraEventKind = CameraEvent['kind'];

/**
 * The table's domain, spelled out. `camera.test.ts` walks it to prove the
 * mapping is total — a `CameraEvent` variant added without a row here is a
 * compile error there rather than a silent `hold`.
 */
export const CAMERA_EVENT_KINDS = [
  'focus-change',
  'drill-in',
  'link-click',
  'menu-zoom',
  'view-mode-switch',
  'region-refit',
  'user-select',
  'graph-change',
  'filter-set-change',
  'programmatic-select',
  'window-resize',
] as const satisfies readonly CameraEventKind[];

/**
 * THE TABLE. One row per event, one intent per row.
 *
 * Read it as the specification it is: this is where "what should the camera do
 * when X happens" is answered, for every X, and nowhere else in the app is
 * allowed a second opinion.
 */
export function intentFor(event: CameraEvent): CameraIntent {
  switch (event.kind) {
    // Focus is a camera move — that is the whole of what focus means here. At
    // the root there is no node to frame, so the drawing itself is the frame.
    case 'focus-change':
      return event.focusId === ROOT ? { kind: 'frame-all' } : { kind: 'frame-node', id: event.focusId };
    case 'drill-in':
      return { kind: 'frame-node', id: event.id };
    // A link click also changes the selection, and the selection row would say
    // "bring into view". The link row wins: following a relation is a request
    // to go and look at the other end, not to keep the view you had.
    case 'link-click':
      return { kind: 'frame-node', id: event.id };
    // Asked for by name, so there is nothing to infer: `zoom` on the node menu
    // means frame this node. The same frame a drill-in gets, without the focus
    // change — the menu is how you look at something without going there.
    case 'menu-zoom':
      return { kind: 'frame-node', id: event.id };
    // A tree of the same graph is several times wider than the nested drawing
    // of it, so the old viewport can easily be looking at empty space. The new
    // drawing is a new picture, and the camera frames it whole.
    case 'view-mode-switch':
      return { kind: 'frame-all' };
    // Not a new move — the same one, made again in the region that exists now.
    // Nothing shown yet means the camera has never moved, and a region change
    // is not a reason to start.
    case 'region-refit':
      if (!event.showing) return HOLD;
      switch (event.showing.kind) {
        case 'all':
          return { kind: 'frame-all' };
        case 'node':
          return { kind: 'frame-node', id: event.showing.id };
        case 'in-view':
          return { kind: 'bring-into-view', id: event.showing.id };
      }
    // Picking a node is not asking to be taken somewhere: the smallest pan
    // that shows what was picked, and only when it is not already showing.
    case 'user-select':
      return { kind: 'bring-into-view', id: event.id };
    // A filter edit is the reader's own gesture, and it is a gesture about
    // exactly one thing: what is visible. So the camera answers it — frame all
    // of what is left, at the same frame-all every other whole-drawing row
    // gets. This row used to be a hold, filed with the three below on the
    // grounds that a reflow happens *to* the reader; 01m023hm25 reclassified
    // the gesture and supersedes that row of 01kzzw49kx. What is genuinely
    // ambient is what is left underneath.
    //
    // Unconditional, because the condition is upstream: this event is raised
    // only when the drawn set actually changed, which `reframe.ts` decides
    // from the two drawings the table cannot see. The no-op edit — a type
    // toggled with no such node on this canvas — is therefore an event that
    // never happens, not an intent that has to be talked out of itself.
    case 'filter-set-change':
      return { kind: 'frame-all' };
    // The three holds. A camera that moves when the graph changes underneath
    // it is a camera that takes the canvas away from whoever is reading it —
    // and a sync pull can rewrite half the graph without the reader having
    // touched anything.
    case 'graph-change':
    case 'programmatic-select':
    case 'window-resize':
      return HOLD;
  }
}

/**
 * The lock, as a function: on, every intent becomes `hold`.
 *
 * One check point rather than one per application site — that is the only
 * version of this that can be true of *every* intent, including the ones added
 * later. Suppressed intents drop here and are never queued: unlocking moves
 * nothing, because there is nothing left to move.
 */
export function applyLock(intent: CameraIntent, locked: boolean): CameraIntent {
  return locked ? HOLD : intent;
}

/** The table and the lock, in the order they apply. The whole decision. */
export function cameraIntent(event: CameraEvent, locked: boolean): CameraIntent {
  return applyLock(intentFor(event), locked);
}

// ── the channel ──────────────────────────────────────────────────────────

/**
 * A move waiting to be applied.
 *
 * It waits because raising and applying happen in different places and at
 * different times. Gestures happen at the page (a link click, a drawer entry)
 * and in the canvas (a card click, the new drawing landing); applying needs
 * xyflow's viewport, which only exists inside the provider. And a frame cannot
 * always be taken when it is asked for — the layout runs a beat behind the
 * graph and the node array a commit behind the layout — so the request stays
 * put until the drawing can answer it.
 */
export interface CameraRequest {
  /** Identifies this request across the commits it may take to apply. */
  seq: number;
  intent: CameraMove;
}

/**
 * The camera channel: where intents are raised, and where the one that is
 * waiting to be applied is kept.
 *
 * The state behind it is per-tab and lives in the tab store — a camera is how
 * a canvas is pointed, and each tab points its own. This is the shape the
 * canvas, the node menu and the rail see, and it does not say where the state
 * came from: `useTabCamera` projects the active tab into it.
 */
export interface CameraChannel {
  /** The intent waiting to be applied, or null when the camera is at rest. */
  request: CameraRequest | null;
  /**
   * Report something that happened. The table decides what it means and the
   * lock decides whether it happens; `hold` — including every intent while
   * locked — stores nothing.
   */
  raise: (event: CameraEvent) => void;
  /** Applied (or found unanswerable). Clears the request unless it is newer. */
  settle: (seq: number) => void;
  /** Whether the camera is held still by hand. Session state, per tab. */
  locked: boolean;
  setLocked: (on: boolean) => void;
}

// ── geometry ─────────────────────────────────────────────────────────────

/**
 * How much canvas a frame keeps in shot around a small target. Framing a leaf
 * card to its own bounds would zoom until nothing but that card is on screen;
 * focus is a camera move, and a camera showing no surroundings has lost the
 * plot.
 */
export const FRAME_MIN_VIEW: Size = { width: 900, height: 620 };

/**
 * The margin a node brought into view keeps between itself and the region's
 * edge. Fixed screen pixels, not a fraction of the region and not scaled by
 * zoom: it exists so the node does not sit flush against the edge looking
 * clipped, and that is a constant number of pixels at any zoom.
 */
export const BRING_INTO_VIEW_MARGIN = 48;

/**
 * `duration: 0`, in the three places a move is asked for. The chassis is a
 * WKWebView: an animated viewport there is a slideshow, and every earlier
 * ruling on this canvas has said the same thing — nothing animates.
 */
export const FRAME_ALL_FIT = { padding: 0.12, duration: 0 } as const;
export const FRAME_NODE_FIT = { duration: 0 } as const;
export const PAN_OPTIONS = { duration: 0 } as const;

/** The rect a `frame-node` frames: the card, grown to keep its surroundings. */
export function frameRectOf(rect: Rect): Rect {
  return expandTo(rect, FRAME_MIN_VIEW.width, FRAME_MIN_VIEW.height);
}

/** xyflow's viewport, structurally — pan in screen px, and the scale. */
export interface CameraViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface BringIntoViewInput {
  /** Where the canvas is now. */
  viewport: CameraViewport;
  /** The canvas region, in screen pixels. */
  region: Size;
  /** The node, in flow coordinates — canvas geometry, never a measurement. */
  node: Rect;
  /** Screen pixels of clearance to leave around it. */
  margin: number;
}

/**
 * The smallest pan that brings `node` fully inside the region with `margin`
 * around it — or null when nothing needs to move.
 *
 * Zoom is carried through untouched, by construction rather than by promise:
 * a selection is not a request to be taken somewhere, and re-scaling the whole
 * canvas because a card near the edge was clicked is exactly the surprise this
 * intent exists to avoid.
 */
export function bringIntoView({
  viewport,
  region,
  node,
  margin,
}: BringIntoViewInput): CameraViewport | null {
  const dx = axisPan(
    node.x * viewport.zoom + viewport.x,
    node.width * viewport.zoom,
    region.width,
    margin,
  );
  const dy = axisPan(
    node.y * viewport.zoom + viewport.y,
    node.height * viewport.zoom,
    region.height,
    margin,
  );
  if (dx === 0 && dy === 0) return null;
  return { x: viewport.x + dx, y: viewport.y + dy, zoom: viewport.zoom };
}

/**
 * One axis of it. `start` and `length` are the node on screen; the band it has
 * to end up inside runs from `margin` to `region - margin`.
 *
 * A node longer than that band — a container taller than the canvas — is the
 * case worth naming, because "fully visible" is not available: there is no pan
 * that puts it inside the band, so the goal becomes the band being inside IT.
 * One already covering the band is left exactly where it is (it is on screen,
 * and moving it would only trade one hidden end for the other); one that is
 * not gets the smaller of the two pans that would fix it, which is always the
 * one that brings its nearer end to the nearer margin.
 */
function axisPan(start: number, length: number, region: number, margin: number): number {
  const low = margin;
  const high = region - margin;
  const end = start + length;
  if (length >= high - low) {
    if (start > low) return low - start;
    if (end < high) return high - end;
    return 0;
  }
  if (start < low) return low - start;
  if (end > high) return high - end;
  return 0;
}
