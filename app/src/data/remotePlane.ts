import { useSyncExternalStore } from 'react';
import type { RemotePlane } from '../remote/plane.js';

/**
 * The window's remote plane, for chrome that reports on it (the status strip)
 * without threading it through the connection's context. Set by the
 * direct-mode connection; null in a legacy window.
 */

let current: RemotePlane | null = null;
const listeners = new Set<() => void>();

export function setRemotePlane(plane: RemotePlane | null): void {
  current = plane;
  for (const listener of listeners) listener();
}

export function remotePlane(): RemotePlane | null {
  return current;
}

/** The plane, re-rendering on every change it reports. */
export function useRemotePlane(): { plane: RemotePlane | null; version: number } {
  const plane = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
  const version = useSyncExternalStore(
    (listener) => (plane === null ? () => {} : plane.subscribe(listener)),
    () => plane?.revisionCounter ?? 0,
  );
  return { plane, version };
}
