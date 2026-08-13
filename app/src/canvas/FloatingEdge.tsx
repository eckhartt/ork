import {
  BaseEdge,
  EdgeLabelRenderer,
  Position,
  getBezierPath,
  useInternalNode,
  type EdgeProps,
  type InternalNode,
} from '@xyflow/react';
import { SPOTLIGHT_EDGE_Z } from './overlay.js';

/**
 * Edges anchor to whichever side of each card faces the other end, instead of
 * the fixed top/bottom handles — a target beside its source no longer earns a
 * viewport-crossing S-curve into the "wrong" edge of the node. Anchor points
 * are where the center-to-center line crosses each node's rectangle (the
 * xyflow floating-edges recipe), recomputed from live absolute positions, so
 * drags and subflow nesting are both handled for free.
 */

function centerOf(node: InternalNode): { x: number; y: number } {
  return {
    x: node.internals.positionAbsolute.x + (node.measured.width ?? 0) / 2,
    y: node.internals.positionAbsolute.y + (node.measured.height ?? 0) / 2,
  };
}

/** Point where the line toward `other`'s center leaves `node`'s rectangle. */
function intersectionPoint(node: InternalNode, other: InternalNode): { x: number; y: number } {
  const w = (node.measured.width ?? 0) / 2;
  const h = (node.measured.height ?? 0) / 2;
  const own = centerOf(node);
  const target = centerOf(other);
  const dx = (target.x - own.x) / (2 * w);
  const dy = (target.y - own.y) / (2 * h);
  const scale = 1 / (Math.max(Math.abs(dx), Math.abs(dy)) || 1);
  return { x: own.x + dx * scale * w, y: own.y + dy * scale * h };
}

/** Which side the point sits on, for bezier control-point direction. */
function sideOf(node: InternalNode, point: { x: number; y: number }): Position {
  const { x, y } = node.internals.positionAbsolute;
  const width = node.measured.width ?? 0;
  const height = node.measured.height ?? 0;
  if (point.x <= x + 1) return Position.Left;
  if (point.x >= x + width - 1) return Position.Right;
  if (point.y <= y + 1) return Position.Top;
  return Position.Bottom;
}

export function FloatingEdge({ id, source, target, style, data }: EdgeProps) {
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  if (!sourceNode || !targetNode) return null;
  if (!sourceNode.measured.width || !targetNode.measured.width) return null;

  const sourcePoint = intersectionPoint(sourceNode, targetNode);
  const targetPoint = intersectionPoint(targetNode, sourceNode);
  const [path, labelX, labelY] = getBezierPath({
    sourceX: sourcePoint.x,
    sourceY: sourcePoint.y,
    sourcePosition: sideOf(sourceNode, sourcePoint),
    targetX: targetPoint.x,
    targetY: targetPoint.y,
    targetPosition: sideOf(targetNode, targetPoint),
  });
  const label = typeof data?.label === 'string' ? data.label : null;
  /**
   * A lit relation is drawn above the cards, and its label has to go with it.
   * xyflow renders the edge-label portal *before* the node layer, so a label
   * left to itself sits under every card — which is exactly the clipping the
   * elevation exists to prevent. The path's own lift is the `zIndex` on the
   * edge object; this is the same lift, said to the label.
   *
   * Unset at rest, and in nested mode, where every label has always sat under
   * the cards.
   */
  const elevated = data?.elevated === true;

  return (
    <>
      <BaseEdge id={id} path={path} style={style} />
      {label && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan rounded px-1"
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              background: 'var(--color-ink-950)',
              color: 'var(--color-ink-400)',
              fontSize: 9,
              opacity: (style?.opacity as number | undefined) ?? 1,
              ...(elevated ? { zIndex: SPOTLIGHT_EDGE_Z } : {}),
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
