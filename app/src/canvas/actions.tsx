import { createContext, useContext } from 'react';

/**
 * Node components need to reach back into the canvas (collapse a group), but
 * routing callbacks through node `data` would give every node a new data object
 * on every render. A context with a value that never changes identity does not.
 */
export interface CanvasActions {
  toggleCollapse: (id: string) => void;
}

export const CanvasActionsContext = createContext<CanvasActions>({ toggleCollapse: () => {} });

export function useCanvasActions(): CanvasActions {
  return useContext(CanvasActionsContext);
}

/**
 * The node a connection is currently being dragged from, or null.
 *
 * Every card needs this to know whether to offer itself as a drop target, and
 * xyflow will tell each of them directly — but a store subscription per card
 * runs its selector on every store update, not just on connections, and there
 * can be a great many cards. One subscription at the top, passed down, changes
 * twice per drag instead.
 */
export const ConnectingContext = createContext<string | null>(null);

export function useConnectingFrom(): string | null {
  return useContext(ConnectingContext);
}

/**
 * The node a dragged card would land inside if it were released right now, or
 * null for none. Same reasoning as above: the canvas works it out once and the
 * cards read it, and it changes only when the drag crosses out of one container
 * into another rather than on every frame.
 */
export const DropTargetContext = createContext<string | null>(null);

export function useDropTarget(): string | null {
  return useContext(DropTargetContext);
}

/**
 * The cards tree mode's spotlight is leaving lit — the one being pointed at or
 * selected, and everything its relations reach. Every other card fades.
 *
 * Null is the resting state, and the only state nested mode ever has. It is not
 * the same as an empty set: a card with no relations lights itself alone, which
 * is a true answer, and null is how "nobody asked" stays distinguishable from
 * it.
 *
 * A context for the same reason as the two above — every card needs the answer
 * and it changes on a hover. The alternative is putting it in node `data`,
 * which would rebuild the whole node array on every hover and remount every
 * card with it.
 */
export const SpotlightContext = createContext<ReadonlySet<string> | null>(null);

export function useSpotlight(): ReadonlySet<string> | null {
  return useContext(SpotlightContext);
}
