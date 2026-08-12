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
