import {
  statusCategory,
  type EdgeSpec,
  type GraphSnapshot,
  type NodeSnapshot,
  type NodeStatus,
} from '@ork/core/types';
import { absolutePositionsOf, sizesOf, type OrkFlowNode } from './compose.js';

/** Fixtures and shared checks for the canvas tests. Nothing imports this at runtime. */
export function node(
  id: string,
  options: {
    parent?: string;
    status?: NodeStatus;
    type?: string;
    title?: string;
    edges?: EdgeSpec[];
    blocked?: boolean;
    /** The open blockers by id, for a test that cares how many there are. */
    blockers?: string[];
    meta?: Record<string, unknown>;
    archived?: boolean;
  } = {},
): NodeSnapshot {
  // Both come off the same walk in the daemon, so `blocked` is never true over
  // an empty blocker list. A fixture that let them disagree is exactly how a
  // card ends up drawing "blocked by 0".
  const blockers = options.blockers ?? (options.blocked ? ['blocker'] : []);
  const type = options.type ?? 'feature';
  const status = options.status ?? 'idea';
  return {
    fm: {
      id,
      type,
      title: options.title ?? id,
      status,
      ...(options.archived ? { archived: true as const } : {}),
      ...(options.parent ? { parent: options.parent } : {}),
      ...(options.edges ? { edges: options.edges } : {}),
      ...(options.meta ? { meta: options.meta } : {}),
    },
    body: '',
    file: `nodes/${id}.md`,
    derived: {
      // Derived the way the daemon derives it rather than passed in, so a
      // fixture cannot state a category its status does not have. With no
      // config this reads the legacy vocabulary, which is what these fixtures
      // still speak.
      category: statusCategory(type, status),
      archived: options.archived ?? status === 'archived',
      blocked: blockers.length > 0,
      blockers,
      superseded: false,
      supersededBy: [],
    },
  };
}

export function graph(...nodes: NodeSnapshot[]): GraphSnapshot {
  return { nodes, problems: [] };
}

/**
 * The invariant the canvas has no way to express as a type: every nested node
 * is drawn inside the box of the node it is nested in. It is worth checking as
 * a whole rather than case by case, because there are two independent ways to
 * break it — a container sized to less than it holds, and a `parentId` xyflow
 * cannot resolve, which makes it read a parent-relative position as absolute
 * and put the node nowhere near its container.
 *
 * Returns one line per breach so a failure names the node and the parent.
 */
export function containmentBreaks(nodes: readonly OrkFlowNode[]): string[] {
  const absolute = absolutePositionsOf(nodes);
  const sizes = sizesOf(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const breaks: string[] = [];
  for (const node of nodes) {
    if (!node.parentId) continue;
    if (!byId.has(node.parentId)) {
      breaks.push(`${node.id}: parent ${node.parentId} is not in the array`);
      continue;
    }
    const at = absolute.get(node.id)!;
    const size = sizes.get(node.id)!;
    const parentAt = absolute.get(node.parentId)!;
    const parentSize = sizes.get(node.parentId)!;
    const inside =
      at.x >= parentAt.x &&
      at.y >= parentAt.y &&
      at.x + size.width <= parentAt.x + parentSize.width &&
      at.y + size.height <= parentAt.y + parentSize.height;
    if (!inside) {
      breaks.push(
        `${node.id} at ${at.x},${at.y} ${size.width}x${size.height} escapes ` +
          `${node.parentId} at ${parentAt.x},${parentAt.y} ${parentSize.width}x${parentSize.height}`,
      );
    }
  }
  return breaks;
}
