import type { XY } from './geometry.js';

/**
 * A filter edit re-frames the canvas — decision 01m023hm25.
 *
 * The camera's table used to answer a filter change with `hold`, filed beside
 * a sync-pulled graph change, a restored selection and a window resize on the
 * grounds that all four happen *to* the reader rather than by them. That
 * grouping was wrong about one of them. A rail edit is the reader's own
 * gesture, and it is a gesture about exactly one thing: what is visible.
 * Answering it by leaving the viewport parked over where the old drawing used
 * to be is the camera ignoring the only instruction it was given. So a filter
 * edit frames all of what is now on screen, at the frame-all semantics that
 * already exist — and this file is the condition under which it does.
 *
 * The condition is "the drawn set actually changed", and it lives here rather
 * than in the table for a reason worth being able to reconstruct: the table
 * maps an event to an intent and has no idea what is on screen, while this
 * question needs two pictures — the one the reader was looking at when they
 * clicked, and the one the click produced. So the gesture ARMS (`armReframe`,
 * at the rail's single entry, which is the only place that knows a gesture
 * happened) and the drawing RESOLVES (`reframeOutcome`, at the canvas, which
 * is the only thing that knows when a drawing is finished). The camera event
 * is raised on `frame` and on nothing else: a toggle that dropped no card is a
 * toggle that moves no camera.
 *
 * Three things fall out of that shape rather than being special-cased:
 *
 * A burst of keystrokes is one re-frame. Typing re-arms a marker that is
 * already armed, and re-arming keeps the FIRST picture — so what is compared
 * is the canvas before the word was typed against the canvas after the layout
 * for it settled, however many predicates went past in between.
 *
 * An ambient change moves nothing. A broadcast can rewrite half the graph and
 * change the drawn set completely; with no marker armed, `reframeOutcome`
 * answers `wait` forever and the camera never hears about it. The hold for
 * sync-pulled changes is still implemented by not looking.
 *
 * And nothing waits on a drawing that will not arrive. A filter that hides
 * everything is not laid out at all — the canvas skips the engine for an empty
 * graph — so an empty result consumes the marker on the spot instead of
 * leaving it armed to fire minutes later, when something unrelated brings the
 * cards back.
 */

/** ELK's answer, identified by the map itself: a new run is a new map. */
export type Layout = ReadonlyMap<string, XY>;

/** A filter gesture, waiting for the drawing it asked for. */
export interface PendingReframe {
  /**
   * The ids drawn when the gesture was made. "Did this change anything" is
   * asked against the picture the reader was looking at, not against whatever
   * the last commit happened to hold — which is what makes six keystrokes one
   * question, and a word typed and then deleted no question at all.
   */
  before: ReadonlySet<string>;
  /**
   * The layout that picture was drawn from. A different one on screen is how
   * this knows the edit has been through the engine: a filter changes what is
   * *visible* on the spot, and the positions for it arrive a debounce and a
   * worker round trip later. A frame taken in between would frame the new set
   * at the old coordinates, and the reflow would then move it out from under
   * the reader.
   */
  laidFrom: Layout;
}

/** What is on screen at this commit, as the re-frame needs to see it. */
export interface DrawingNow {
  /** The ids composed into the flow array: what is drawn, not what is wanted. */
  drawn: ReadonlySet<string>;
  /** The layout `drawn` was composed from. */
  laidFrom: Layout;
  /**
   * Whether the composition on screen belongs to the layout on screen and
   * every visible node has a place in it — the canvas's own staleness answer,
   * the same one the applying effect refuses to frame without.
   */
  current: boolean;
}

/** What a commit does about the gesture waiting on it. */
export type ReframeOutcome =
  /** The drawn set came out different: frame all of what is there now. */
  | 'frame'
  /** Consume the gesture and move nothing. */
  | 'drop'
  /** The drawing has not answered yet. Ask again next commit. */
  | 'wait';

/**
 * A filter gesture happened. `drawing` is the canvas as it stands at the
 * gesture — the picture that is about to be replaced.
 *
 * A marker that is already armed is kept rather than replaced, which is the
 * whole of the coalescing: the second keystroke does not move the goalposts,
 * so the comparison stays "before the reader started editing" no matter how
 * long they keep going.
 */
export function armReframe(pending: PendingReframe | null, drawing: DrawingNow): PendingReframe {
  return pending ?? { before: drawing.drawn, laidFrom: drawing.laidFrom };
}

/**
 * What this commit does about the pending gesture. The whole decision, in the
 * order the questions have to be asked.
 */
export function reframeOutcome(
  pending: PendingReframe | null,
  drawing: DrawingNow,
): ReframeOutcome {
  // Nothing armed: whatever changed the drawing, a person did not ask for it
  // here. This is the ambient hold, and it is a `wait` rather than a `drop`
  // because there is nothing to consume.
  if (!pending) return 'wait';
  // A stale drawing answers nothing. Both later questions are about the set on
  // screen, and the set on screen is not yet the one the edit asked for.
  if (!drawing.current) return 'wait';
  // Nothing left to frame. Checked before the layout question, because an
  // empty canvas is the one case where the layout that would answer it is
  // never run — the marker would sit armed until an unrelated change brought
  // the cards back, and then frame for a filter edit made minutes ago.
  if (drawing.drawn.size === 0) return 'drop';
  // Visible changed on the spot; placed did not. Until the engine has answered
  // for this edit, the current drawing is the new set at the old coordinates.
  if (drawing.laidFrom === pending.laidFrom) return 'wait';
  // The edit is drawn, and it drew the same canvas. A toggle for a type no
  // node here has is a gesture the camera has no answer to.
  if (sameIds(pending.before, drawing.drawn)) return 'drop';
  return 'frame';
}

/** Set equality, by id. Sizes first, so the common answer is one comparison. */
function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}
