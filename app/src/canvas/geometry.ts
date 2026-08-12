import type { NodeSnapshot } from '@ork/core';

export interface XY {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends XY, Size {}

/** Card width is fixed (`w-60` on NodeCard); heights are estimated, never measured. */
export const NODE_WIDTH = 240;

/**
 * A container's usable interior starts inside this padding. `top` is the
 * deepest because a nested group hangs its title chip above its own box.
 */
export const CONTAINER_PADDING = { top: 36, right: 20, bottom: 20, left: 20 } as const;

/**
 * Slack kept to the right of and below a container's contents. Container size
 * is derived from the child bounding box, and `extent: 'parent'` clamps a child
 * to that box — without slack a child could never be dragged outward. With it,
 * the box grows under the cursor and the slack reappears.
 */
export const CONTAINER_SLACK = 64;

export const CONTAINER_MIN_SIZE: Size = { width: NODE_WIDTH + 40, height: 96 };

/**
 * Layout has to be deterministic and computable off-screen, so card heights are
 * estimated from content rather than measured. Over-estimating costs whitespace;
 * under-estimating costs overlap, so the estimate rounds up.
 */
export function cardSize(snap: NodeSnapshot): Size {
  const titleLines = Math.min(3, Math.max(1, Math.ceil(snap.fm.title.length / 30)));
  const badges =
    snap.derived.blocked || snap.derived.superseded || snap.fm.bindings?.pr ? 24 : 0;
  return { width: NODE_WIDTH, height: 46 + titleLines * 20 + badges };
}

export function boundsOf(rects: Iterable<Rect>): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  if (minX === Infinity) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Grow a rect around its centre to at least this size. Focusing a single leaf
 * card would otherwise zoom until nothing but that card is on screen; focus is
 * a camera move, and a camera that shows no surroundings has lost the plot.
 */
export function expandTo(rect: Rect, minWidth: number, minHeight: number): Rect {
  const width = Math.max(rect.width, minWidth);
  const height = Math.max(rect.height, minHeight);
  return {
    x: rect.x - (width - rect.width) / 2,
    y: rect.y - (height - rect.height) / 2,
    width,
    height,
  };
}
