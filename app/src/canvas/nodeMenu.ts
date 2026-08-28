import { statusesOf, type OrkConfig } from '@ork/core/types';
import { nodeRef, ROOT } from '../data/graph.js';
import { isAppAuthored, isFrozen } from '../data/taxonomy.js';
import { isContainer, subtreeIds, type GraphTree } from './tree.js';

/**
 * THE node menu: one list of actions about one node, built here and nowhere
 * else.
 *
 * It is served in two places — the canvas's right-click popover and the node
 * panel's kebab — and the ruling that put it there asked for one thing above
 * all: that the two be identical. Not "kept in step", identical. So neither
 * mount owns any items. Both call `nodeMenuItems` with the node's id and
 * render exactly what comes back, in exactly the order it comes back; the only
 * thing a mount decides is the chrome around the list. An item added below
 * appears in both, with its visibility rule and its wording, or it appears in
 * neither.
 *
 * Everything here is a pure function of (id, tree, collapse set, config). No
 * React, no rpc, no clipboard: the decisions worth pinning are *which* items
 * exist and *what they say*, and those are the two things a component test
 * would make hard to see. Doing them is `useNodeMenu`.
 */

// ── the vocabulary ───────────────────────────────────────────────────────

/**
 * What picking an item asks for. `create-inside` is the odd one: it needs a
 * form before it can mean anything, so it is the one action the executor does
 * not take — see `NodeMenuCommand` below.
 */
export type NodeMenuAction =
  /** Open a create form parented on this node. */
  | { kind: 'create-inside' }
  /** Make this node the whole canvas — the strong drill-in. */
  | { kind: 'focus' }
  /** Frame it. Focus and selection untouched; the camera lock still rules. */
  | { kind: 'zoom' }
  /**
   * Open a new tab on this node and show it. A fresh view — no filter, no
   * lock — which is what makes it a sibling of `zoom` rather than a variant:
   * zoom moves the camera you are looking through, this hands you another one.
   */
  | { kind: 'open-in-new-tab' }
  /**
   * Narrow this tab to the node's neighbourhood — anchor here, two hops
   * (`01m12qxf1r` §5). The third of the three "take me to this node" answers:
   * zoom moves the camera, open-in-new-tab hands you another one, and this
   * one clears the graph around the node instead of moving anything.
   */
  | { kind: 'show-neighbourhood' }
  /**
   * Collapse or expand what is under it. `deep` is the recursive variant;
   * `expand` is the direction, decided by the builder from the node's current
   * state so the mounts never have to work out which verb they are showing.
   */
  | { kind: 'collapse'; expand: boolean; deep: boolean }
  /** Put `text` on the clipboard — the prose ref, built below. */
  | { kind: 'copy-ref'; text: string }
  /** Write this status name. Only ever a name the live config declared. */
  | { kind: 'set-status'; status: string }
  | { kind: 'archive' }
  | { kind: 'restore' }
  /** Reparent to the top level. Offered only when there is a parent to leave. */
  | { kind: 'move-out' };

/**
 * Every action but the one that needs a form first. `useNodeMenu.run` takes
 * this rather than `NodeMenuAction`, which is what makes "the mount handles
 * create, the host handles the rest" a thing the compiler checks instead of a
 * convention two files have to remember.
 */
export type NodeMenuCommandAction = Exclude<NodeMenuAction, { kind: 'create-inside' }>;

/**
 * The four bands the ruling grouped the menu into. A separator is drawn
 * wherever the band changes, so the grouping is data rather than a rendering
 * decision either mount could make differently.
 */
export const NODE_MENU_GROUPS = ['go', 'structure', 'ref', 'write'] as const;
export type NodeMenuGroup = (typeof NODE_MENU_GROUPS)[number];

interface NodeMenuEntry {
  /** Stable identity: the render key, and the name a test asks for an item by. */
  key: string;
  label: string;
  group: NodeMenuGroup;
}

export interface NodeMenuCommand extends NodeMenuEntry {
  action: NodeMenuAction;
  submenu?: undefined;
  /** This is the state the node is already in — the status it already has. */
  selected?: boolean;
}

export interface NodeMenuSubmenu extends NodeMenuEntry {
  action?: undefined;
  submenu: readonly NodeMenuCommand[];
}

export type NodeMenuItem = NodeMenuCommand | NodeMenuSubmenu;

export interface NodeMenuInput {
  id: string;
  /**
   * The WHOLE containment tree, not the filtered projection. The panel's node
   * can be filtered off the canvas and still have a menu, and every question
   * below — is it a leaf, is it nested — is about the graph rather than about
   * what happens to be drawn.
   */
  tree: GraphTree;
  /** The canvas's collapse set: workspace state, and the verbs' only source. */
  collapsed: ReadonlySet<string>;
  /** The repo's live taxonomy. Null until the daemon's hello. */
  config: OrkConfig | null;
}

// ── the list ─────────────────────────────────────────────────────────────

/**
 * The menu for one node, in the ruled order.
 *
 * Empty for an id the graph does not hold — a stale selection, a node deleted
 * by a sync pull while its panel was open. A menu of actions against a node
 * that is not there is a menu of errors.
 */
export function nodeMenuItems({ id, tree, collapsed, config }: NodeMenuInput): NodeMenuItem[] {
  const node = tree.byId.get(id);
  if (!node) return [];

  const items: NodeMenuItem[] = [
    // Unchanged, and still first. No target in the label: the menu opens ON
    // the node, so naming it again says nothing the gesture has not said.
    { key: 'create-inside', group: 'go', label: 'new node inside', action: { kind: 'create-inside' } },
    { key: 'focus', group: 'go', label: 'focus', action: { kind: 'focus' } },
    // The camera, by name. Focus does this too, but focus also re-roots the
    // canvas; this is the one that only moves the view.
    { key: 'zoom', group: 'go', label: 'zoom', action: { kind: 'zoom' } },
    // Beside zoom rather than instead of it, and in the same band: all three
    // rows above answer "take me to this node", and this is the one that
    // keeps where you already were. An addition to the ruled menu
    // (`01kzzhq7ts`), asked for by `01m11gjj39` once tabs existed to open.
    //
    // No target in the label, like every other row — the menu opens ON the
    // node, so naming it again says nothing the gesture has not said.
    {
      key: 'open-in-new-tab',
      group: 'go',
      label: 'open in new tab',
      action: { kind: 'open-in-new-tab' },
    },
    // The third answer to "take me to this node", and the only one that moves
    // nothing: it clears the graph AROUND the node instead. In the same band
    // as zoom and open-in-new-tab because it answers the same question, and
    // after them because it is the one that changes what is on the canvas
    // rather than where the canvas is pointed.
    //
    // Offered on every node, including one that is already the anchor —
    // re-anchoring there is a no-op in the store, and a row that vanished on
    // the one node the reader is looking at would be a menu that hides its
    // own answer. An addition to the ruled menu (`01kzzhq7ts`), asked for by
    // `01m12qxf1r` §5.
    {
      key: 'show-neighbourhood',
      group: 'go',
      label: 'show neighbourhood',
      action: { kind: 'show-neighbourhood' },
    },
  ];

  // ONE item per collapse gesture, not two. A menu offering both verbs makes
  // the reader work out which one is live; the node's own state already knows.
  // Hidden entirely on a leaf — there is nothing beneath it to do this to, and
  // an item that would no-op is an item that teaches the reader to distrust
  // the menu.
  const shut = collapsed.has(id);
  if (isContainer(tree, id)) {
    items.push({
      key: 'collapse-children',
      group: 'structure',
      label: shut ? 'expand children' : 'collapse children',
      action: { kind: 'collapse', expand: shut, deep: false },
    });
    // The recursive variant reads its verb off the SAME state, so the two rows
    // can never contradict each other — "collapse children" sitting above
    // "expand all beneath" would be a menu describing two different graphs.
    items.push({
      key: 'collapse-deep',
      group: 'structure',
      label: shut ? 'expand all beneath' : 'collapse all beneath',
      action: { kind: 'collapse', expand: shut, deep: true },
    });
  }

  // The prose form, always — `title (shortid)`. The bare-id item was ruled out:
  // an id with no title is illegible wherever it gets pasted, and the panel's
  // id chip is still there for the rare case that wants the raw ULID.
  items.push({
    key: 'copy-ref',
    group: 'ref',
    label: 'copy ref',
    action: { kind: 'copy-ref', text: nodeRef(node) },
  });

  // Exactly this type's declared names, in config's order, and no name written
  // down here. Absent on a node the store would refuse the write for — a
  // frozen decision, an app-authored session — because a submenu whose every
  // entry comes back an error is worse than no submenu.
  if (!isFrozen(node, config) && !isAppAuthored(node, config)) {
    items.push({
      key: 'status',
      group: 'write',
      label: 'status',
      submenu: statusesOf(node.fm.type, config ?? undefined).map((status) => ({
        key: `status:${status.name}`,
        group: 'write' as const,
        label: status.name,
        selected: status.name === node.fm.status,
        action: { kind: 'set-status' as const, status: status.name },
      })),
    });
  }

  // One item that reads the flag, not two that ask the reader to know it.
  // Archiving stays legal on a frozen node — it is the "should I see this"
  // axis, not the "what happened to it" one — so this is outside the guard
  // above on purpose.
  items.push(
    node.derived.archived
      ? { key: 'restore', group: 'write', label: 'restore', action: { kind: 'restore' } }
      : { key: 'archive', group: 'write', label: 'archive', action: { kind: 'archive' } },
  );

  // The only way out of a group, and still last. A drag onto open canvas
  // deliberately does nothing, so detaching has to be chosen by name — and
  // there is nothing to detach from at the top level.
  if ((tree.parentOf.get(id) ?? ROOT) !== ROOT) {
    items.push({
      key: 'move-out',
      group: 'write',
      label: 'move out to the top level',
      action: { kind: 'move-out' },
    });
  }

  return items;
}

// ── collapse, as a function ──────────────────────────────────────────────

/**
 * The collapse set after a collapse item is picked.
 *
 * Pure, and out here rather than inline in the executor, because the recursive
 * case is the one with a rule worth stating: only containers go into the set.
 * A leaf in there would be a member that changes nothing and shows up in every
 * later reading of the set as noise — the rail's collapse-all has always taken
 * the same view.
 */
export function collapseNext(
  collapsed: ReadonlySet<string>,
  tree: GraphTree,
  id: string,
  action: { expand: boolean; deep: boolean },
): ReadonlySet<string> {
  const next = new Set(collapsed);
  const targets = action.deep
    ? [...subtreeIds(tree, id)].filter((target) => isContainer(tree, target))
    : [id];
  for (const target of targets) {
    if (action.expand) next.delete(target);
    else next.add(target);
  }
  return next;
}
