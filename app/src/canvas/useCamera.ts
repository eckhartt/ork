import { useCallback, useMemo, useRef, useState } from 'react';
import { cameraIntent, isMove, type CameraEvent, type CameraMove } from './camera.js';

/**
 * The camera channel: where intents are raised, and where the one that is
 * waiting to be applied is kept.
 *
 * It is a channel rather than a call because raising and applying happen in
 * different places and at different times. Gestures happen at the page (a link
 * click, a drawer entry) and in the canvas (a card click, the new drawing
 * landing); applying needs xyflow's viewport, which only exists inside the
 * provider. And a frame cannot always be taken when it is asked for — the
 * layout runs a beat behind the graph and the node array a commit behind the
 * layout — so the request stays here until the drawing can answer it. That
 * retry-until-measurable behaviour is the reason this holds a request at all
 * instead of just calling a function.
 *
 * One request at a time, and the last one wins. Camera moves are not a queue:
 * two intents raised before either could be applied are two answers to "where
 * should the view be", and the newer one is the one the person just asked for.
 */

export interface CameraRequest {
  /** Identifies this request across the commits it may take to apply. */
  seq: number;
  intent: CameraMove;
}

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
  /**
   * Session state, deliberately: a lock is a thing you do for the next few
   * minutes while you read something, and one that survived a reload would be
   * a canvas that mysteriously stopped following the focus a day later.
   */
  locked: boolean;
  setLocked: (on: boolean) => void;
}

export function useCameraChannel(): CameraChannel {
  const [request, setRequest] = useState<CameraRequest | null>(null);
  const [locked, setLockedState] = useState(false);
  /**
   * The lock, again, as a ref. `raise` has to keep one identity — half the
   * raisers are effects, and a callback that changed on every lock toggle
   * would re-run them and raise the very intents the lock is there to
   * suppress.
   */
  const lockedRef = useRef(false);
  const seq = useRef(0);

  const raise = useCallback((event: CameraEvent) => {
    const intent = cameraIntent(event, lockedRef.current);
    if (!isMove(intent)) return;
    seq.current += 1;
    setRequest({ seq: seq.current, intent });
  }, []);

  /**
   * Compared by serial rather than cleared outright: applying a frame takes a
   * commit or two, and a gesture in between raises a request this one must not
   * throw away.
   */
  const settle = useCallback((applied: number) => {
    setRequest((current) => (current && current.seq === applied ? null : current));
  }, []);

  const setLocked = useCallback((on: boolean) => {
    lockedRef.current = on;
    setLockedState(on);
    // Locking suppresses what is already waiting too. Nothing is banked while
    // locked, so unlocking moves nothing — the whole point of the control.
    if (on) setRequest(null);
  }, []);

  return useMemo(
    () => ({ request, raise, settle, locked, setLocked }),
    [request, raise, settle, locked, setLocked],
  );
}
