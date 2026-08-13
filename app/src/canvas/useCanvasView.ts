import { useCallback, useEffect, useRef, useState } from 'react';
import { useOrk } from '../data/connection.js';
import {
  CANVAS_ID,
  DEFAULT_VIEW,
  readView,
  sameView,
  writeView,
  type CanvasView,
} from './viewMode.js';

/**
 * A toggle is deliberate and rare, and every save here is a commit on the data
 * branch — so this is short enough to feel immediate and long enough that
 * clicking twice to compare the two modes costs one commit rather than two.
 */
const SAVE_DEBOUNCE_MS = 600;

/**
 * The canvas's view mode, read from and written back to `layout/`.
 *
 * Reading waits for the daemon rather than firing on mount: `rpc` throws until
 * the socket is up, and the canvas mounts first. Writing waits for the read,
 * which is the part that matters — a save that went out before the stored value
 * had arrived would write the default over whatever was in the file, and the
 * setting would be quietly impossible to keep.
 *
 * The rest of the layout document is carried along in a ref, so a canvas that
 * only ever touches the view mode still writes back everything else the file
 * holds. See `writeView`.
 */
export function useCanvasView(): [CanvasView, (next: CanvasView) => void] {
  const { rpc, status } = useOrk();
  const [view, setView] = useState<CanvasView>(DEFAULT_VIEW);
  /** The whole layout document as last read or written. */
  const stored = useRef<unknown>(null);
  const loaded = useRef(false);
  /**
   * `rpc` takes a new identity on every broadcast, and neither effect below
   * wants to re-run on one: the read would repeat on every graph change, and
   * the save would restart its own debounce each time.
   */
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  });

  useEffect(() => {
    if (status !== 'online' || loaded.current) return;
    let cancelled = false;
    void rpcRef.current<unknown>('readLayout', [CANVAS_ID])
      .then((data) => {
        if (cancelled) return;
        stored.current = data;
        loaded.current = true;
        setView(readView(data));
      })
      .catch((err: unknown) => {
        // A canvas that cannot read its own preferences still opens, in the
        // mode that is right when nothing is known.
        console.warn('ork: could not read the canvas layout', err);
        if (!cancelled) loaded.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [status]);

  useEffect(() => {
    if (!loaded.current || sameView(view, readView(stored.current))) return;
    const timer = setTimeout(() => {
      const next = writeView(stored.current, view);
      stored.current = next;
      void rpcRef.current('writeLayout', [CANVAS_ID, next]).catch((err: unknown) => {
        // Not on the error banner: that is for writes a gesture asked for and
        // the daemon refused, and losing a view preference is not that.
        console.warn('ork: could not save the canvas layout', err);
      });
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [view]);

  return [view, useCallback((next: CanvasView) => setView(next), [])];
}
