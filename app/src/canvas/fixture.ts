import {
  bodyVersion,
  statusCategory,
  type EdgeSpec,
  type GraphSnapshot,
  type NodeSnapshot,
  type OrkConfig,
  type StatusDecl,
} from '@ork/core/types';
import { absolutePositionsOf, sizesOf, type OrkFlowNode } from './compose.js';

/** Fixtures and shared checks for the canvas tests. Nothing imports this at runtime. */

/** Every fixture node has an empty body, and they all name the same version. */
const EMPTY_BODY_VERSION = bodyVersion('');

/** The plain category words, which most types use as their names. */
const WORK: StatusDecl[] = [
  { name: 'todo', category: 'todo' },
  { name: 'active', category: 'active' },
  { name: 'done', category: 'done' },
  { name: 'dropped', category: 'dropped' },
];

/**
 * The seed taxonomy, as the daemon would send it on hello.
 *
 * A copy rather than an import: `defaults.ts` lives behind core's root entry
 * with the store and its `node:` dependencies, which this app may not reach
 * even from a test. What keeps it honest is that every interesting property is
 * a *shape* the tests assert against — the decision's ruling words, the doc's
 * two done-category names, the four actionable types — rather than the exact
 * seed file, and a test that cared about the seed's own contents would belong
 * in core.
 */
export const TEST_CONFIG: OrkConfig = {
  edgeTypes: ['relates', 'blocks', 'supersedes', 'implements'],
  types: {
    feature: { statuses: WORK, actionable: true },
    bug: { statuses: WORK, actionable: true },
    spike: { statuses: WORK, actionable: true },
    doc: {
      statuses: [
        { name: 'planned', category: 'todo' },
        { name: 'draft', category: 'active' },
        { name: 'living', category: 'done' },
        { name: 'filed', category: 'done' },
        { name: 'retired', category: 'dropped' },
      ],
    },
    research: { statuses: WORK },
    session: {
      statuses: [{ name: 'closed', category: 'done' }],
      humanAuthored: false,
      hiddenByDefault: true,
    },
    group: { statuses: WORK },
    decision: {
      statuses: [
        { name: 'proposed', category: 'todo' },
        { name: 'deciding', category: 'active' },
        { name: 'ruled', category: 'done' },
        { name: 'moot', category: 'dropped' },
      ],
      actionable: true,
      freezeAtTerminal: true,
    },
  },
};

export function node(
  id: string,
  options: {
    parent?: string;
    status?: string;
    type?: string;
    title?: string;
    edges?: EdgeSpec[];
    blocked?: boolean;
    /** The open blockers by id, for a test that cares how many there are. */
    blockers?: string[];
    meta?: Record<string, unknown>;
    archived?: boolean;
    /**
     * When this node was last touched, ISO 8601. Absent is `null` — a node git
     * knows nothing about, which is the resting fixture and the state every
     * test that does not care about recency wants.
     */
    lastActivity?: string;
    /** The taxonomy this node's status is read against. */
    config?: OrkConfig;
  } = {},
): NodeSnapshot {
  // Both come off the same walk in the daemon, so `blocked` is never true over
  // an empty blocker list. A fixture that let them disagree is exactly how a
  // card ends up drawing "blocked by 0".
  const blockers = options.blockers ?? (options.blocked ? ['blocker'] : []);
  const type = options.type ?? 'feature';
  const config = options.config ?? TEST_CONFIG;
  const status = options.status ?? 'todo';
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
    bodyVersion: EMPTY_BODY_VERSION,
    file: `nodes/${id}.md`,
    derived: {
      // Derived the way the daemon derives it rather than passed in, so a
      // fixture cannot state a category its status does not have — including
      // the undefined a name no type declares gets, which is a case the cards
      // and the badges have to survive.
      category: statusCategory(type, status, config),
      // The flag alone. `archived` stopped being a status: a fixture that kept
      // reading the word would be testing the canvas against data the daemon
      // can no longer produce.
      archived: options.archived ?? false,
      blocked: blockers.length > 0,
      blockers,
      superseded: false,
      supersededBy: [],
      lastActivity: options.lastActivity ?? null,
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
