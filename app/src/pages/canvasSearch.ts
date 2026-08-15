/**
 * The canvas route's search params, and the navigations that write them.
 *
 * `?sel=` was always here. `?mode=subtree` is new, and it is new because
 * subtree mode used to be React state in the page beside a `focusId` that came
 * from the router — two halves of one idea, changed by two mechanisms, with a
 * router transition in between them. Focusing a node from the root did
 * `setSubtree(true)` and then navigated; for the commits between those, the
 * page was rendered with subtree mode on and the focus still at the root, and
 * an effect whose whole job was to keep that combination from happening saw it
 * and turned the mode back off. The canvas framed the node and never rooted at
 * it, every time, from the root.
 *
 * In the URL there is no gap: focus and mode are one navigation, and the
 * invariant the effect was enforcing — no subtree mode at the root — is
 * structural instead, because the links that go home carry no mode.
 *
 * Pure, and separate from `routes.tsx`, so the shape of the URL can be tested
 * without standing up a router.
 */

/**
 * The one mode there is. A string rather than a boolean flag because the URL
 * is read by people: `?mode=subtree` says what it does, where `?subtree=1`
 * would need this file to explain it.
 */
export type CanvasMode = 'subtree';

const MODES: readonly CanvasMode[] = ['subtree'];

export interface CanvasSearch {
  /** The selected node — what the panel is showing. */
  sel?: string;
  /**
   * Present when the focused node is the whole canvas rather than merely where
   * the camera is pointed. Absent is the ordinary state: the focus is a place
   * in the graph, and everything else still exists.
   */
  mode?: CanvasMode;
}

/**
 * A URL's search params, as far as this route trusts them. Anything it does
 * not recognise is dropped rather than carried: these come off a hash the user
 * can type, and an unknown `mode` means "draw it the ordinary way", which is
 * the one answer that is never wrong.
 */
export function validateCanvasSearch(search: Record<string, unknown>): CanvasSearch {
  const out: CanvasSearch = {};
  if (typeof search.sel === 'string' && search.sel.length > 0) out.sel = search.sel;
  const mode = MODES.find((candidate) => candidate === search.mode);
  if (mode) out.mode = mode;
  return out;
}

/**
 * The search half of a navigation. Absent rather than empty for both keys —
 * `?sel=&mode=` in the address bar is noise, and the router's own equality
 * check treats a missing key and an empty one as different searches.
 */
export function canvasSearch(
  sel: string | null | undefined,
  mode: CanvasMode | null | undefined,
): CanvasSearch {
  const out: CanvasSearch = {};
  if (sel) out.sel = sel;
  if (mode) out.mode = mode;
  return out;
}

/** Everything a canvas navigation is. Built here so it can be one call. */
export interface CanvasNavigation {
  to: '/n/$nodeId';
  params: { nodeId: string };
  search: CanvasSearch;
}

/**
 * Where to go, as one object.
 *
 * Every canvas navigation goes through this, which is what makes "focus and
 * mode change together" a fact about the type rather than a habit: there is no
 * way to spell a navigation that moves the focus and leaves the mode to a
 * second call.
 */
export function canvasNavigation(
  nodeId: string,
  at: { sel?: string | null; mode?: CanvasMode | null } = {},
): CanvasNavigation {
  return {
    to: '/n/$nodeId',
    params: { nodeId },
    search: canvasSearch(at.sel, at.mode),
  };
}
