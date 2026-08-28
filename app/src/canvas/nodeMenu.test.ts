import { describe, expect, it } from 'vitest';
import type { OrkConfig } from '@ork/core/types';
import { shortId } from '../data/graph.js';
import { statusOptionsFor } from '../data/taxonomy.js';
import { TEST_CONFIG, graph, node } from './fixture.js';
import { collapseNext, nodeMenuItems, NODE_MENU_GROUPS, type NodeMenuItem } from './nodeMenu.js';
import { buildTree } from './tree.js';

/**
 * The node menu, as a list.
 *
 * Every rule the ruling gave is a rule about which items exist and what they
 * say, so this is where they are pinned — once, for both mounts, because both
 * mounts render exactly what comes back from here. A test that drove a popover
 * would be testing a popover.
 */

const TREE = buildTree(
  graph(
    node('parent', { title: 'The parent node' }),
    node('child', { parent: 'parent', title: 'A child' }),
    node('grandchild', { parent: 'child' }),
    node('leaf', { title: 'A leaf at the top level' }),
  ),
);

const keys = (items: readonly NodeMenuItem[]) => items.map((item) => item.key);
const labels = (items: readonly NodeMenuItem[]) => items.map((item) => item.label);
const find = (items: readonly NodeMenuItem[], key: string) => items.find((item) => item.key === key);

const menu = (
  id: string,
  over: { collapsed?: Iterable<string>; config?: OrkConfig | null; tree?: typeof TREE } = {},
) =>
  nodeMenuItems({
    id,
    tree: over.tree ?? TREE,
    collapsed: new Set(over.collapsed ?? []),
    config: over.config === undefined ? TEST_CONFIG : over.config,
  });

describe('the ruled order', () => {
  it('runs create → navigate → structure → ref → writes, top to bottom', () => {
    // `child` is the one node in the fixture that has everything: children to
    // collapse, a parent to leave, a writable status.
    expect(keys(menu('child'))).toEqual([
      'create-inside',
      'focus',
      'zoom',
      'open-in-new-tab',
      'show-neighbourhood',
      'collapse-children',
      'collapse-deep',
      'copy-ref',
      'status',
      'archive',
      'move-out',
    ]);
  });

  it('opens with `new node inside` and closes with the move out, always', () => {
    for (const id of ['parent', 'child', 'grandchild', 'leaf']) {
      const items = menu(id);
      expect(items[0]!.key).toBe('create-inside');
    }
    // Last only where it exists at all — see the move-out rules below.
    expect(keys(menu('child')).at(-1)).toBe('move-out');
    expect(keys(menu('grandchild')).at(-1)).toBe('move-out');
  });

  it('groups the items into bands that never interleave', () => {
    // The separators are drawn where the band changes, so a band appearing
    // twice would draw a line through the middle of one group.
    const seen = menu('child').map((item) => item.group);
    const order = [...new Set(seen)];
    expect(order).toEqual(NODE_MENU_GROUPS.filter((group) => order.includes(group)));
    expect(seen).toEqual([...seen].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  });

  it('is empty for a node the graph does not hold', () => {
    // A stale selection, or a node a sync pull removed while its panel was
    // open. A menu of actions against nothing is a menu of errors.
    expect(menu('nobody')).toEqual([]);
  });
});

describe('open in new tab', () => {
  // The addition `01m11gjj39` made to the ruled menu, once there were tabs to
  // open. A sibling of **zoom**, not a replacement for it.
  it('sits directly under zoom, in the same band', () => {
    // Both answer "take me to this node"; this is the one that keeps where
    // you already were. A row that drifted out of the `go` band would draw a
    // separator between two halves of the same question.
    const items = menu('child');
    const zoom = items.findIndex((item) => item.key === 'zoom');
    expect(items[zoom + 1]!.key).toBe('open-in-new-tab');
    expect(items[zoom + 1]!.group).toBe('go');
  });

  it('names no target, like every other row', () => {
    // The menu opens ON the node, so naming it again says nothing the gesture
    // has not said — the labelling rule from the menu's own ruling.
    expect(find(menu('child'), 'open-in-new-tab')!.label).toBe('open in new tab');
  });

  it('carries no node id — the executor is told which node separately', () => {
    // Unlike `copy-ref`, whose text is built here. This action is a verb and
    // nothing else, which is what lets both mounts hand it to `menu.run` with
    // the id they already hold.
    expect(find(menu('child'), 'open-in-new-tab')!.action).toEqual({ kind: 'open-in-new-tab' });
  });

  it('is offered on every node, leaves and roots included', () => {
    // Nothing about a node makes a view of it impossible, so there is no
    // visibility rule here — unlike the collapse items or the move out.
    for (const id of ['parent', 'child', 'grandchild', 'leaf']) {
      expect(keys(menu(id))).toContain('open-in-new-tab');
    }
  });
});

describe('show neighbourhood', () => {
  // The addition `01m12qxf1r` §5 made to the ruled menu, once the filter axis
  // existed to set. The third answer to "take me to this node".

  it('sits directly under open in new tab, in the same band', () => {
    // Three rows, one question. Zoom moves the camera, open-in-new-tab hands
    // you another one, and this clears the graph around the node instead of
    // moving anything — so it comes last of the three and stays in `go`.
    const items = menu('child');
    const tab = items.findIndex((item) => item.key === 'open-in-new-tab');
    expect(items[tab + 1]!.key).toBe('show-neighbourhood');
    expect(items[tab + 1]!.group).toBe('go');
  });

  it('is worded the way the ruling worded it', () => {
    // And names no target, like every other row: the menu opens ON the node.
    expect(find(menu('child'), 'show-neighbourhood')!.label).toBe('show neighbourhood');
  });

  it('carries no node id, and no depth either', () => {
    // The verb and nothing else. The default depth is `DEFAULT_HOPS`, and it
    // belongs to the filter module rather than to a menu row — a second copy
    // here would be a second answer to "how near is near".
    expect(find(menu('child'), 'show-neighbourhood')!.action).toEqual({
      kind: 'show-neighbourhood',
    });
  });

  it('is offered on every node, leaves and roots included', () => {
    // Every node has a neighbourhood, a leaf's included — its parent and
    // whatever points at it are one hop away. There is no visibility rule.
    for (const id of ['parent', 'child', 'grandchild', 'leaf']) {
      expect(keys(menu(id))).toContain('show-neighbourhood');
    }
  });
});

describe('the collapse items', () => {
  it('offers one item per gesture, with the verb the node’s state asks for', () => {
    expect(find(menu('parent'), 'collapse-children')!.label).toBe('collapse children');
    expect(find(menu('parent'), 'collapse-deep')!.label).toBe('collapse all beneath');

    const shut = menu('parent', { collapsed: ['parent'] });
    expect(find(shut, 'collapse-children')!.label).toBe('expand children');
    expect(find(shut, 'collapse-deep')!.label).toBe('expand all beneath');
  });

  it('never shows two verbs that describe different graphs', () => {
    // Both rows read the same state, so "collapse children" can never sit
    // above "expand all beneath".
    for (const collapsed of [[], ['parent']]) {
      const items = menu('parent', { collapsed });
      const one = find(items, 'collapse-children')!.label.split(' ')[0];
      const deep = find(items, 'collapse-deep')!.label.split(' ')[0];
      expect(deep).toBe(one);
    }
  });

  it('hides both on a leaf — there is nothing beneath it', () => {
    for (const id of ['leaf', 'grandchild']) {
      expect(keys(menu(id))).not.toContain('collapse-children');
      expect(keys(menu(id))).not.toContain('collapse-deep');
    }
  });

  it('carries the direction and the depth in the action, not in the label', () => {
    expect(find(menu('parent'), 'collapse-deep')!.action).toEqual({
      kind: 'collapse',
      expand: false,
      deep: true,
    });
    expect(find(menu('parent', { collapsed: ['parent'] }), 'collapse-children')!.action).toEqual({
      kind: 'collapse',
      expand: true,
      deep: false,
    });
  });
});

describe('copy ref', () => {
  it('is one item, and it copies the prose form `title (shortid)`', () => {
    const items = menu('parent');
    expect(labels(items).filter((label) => label.startsWith('copy'))).toEqual(['copy ref']);
    expect(find(items, 'copy-ref')!.action).toEqual({
      kind: 'copy-ref',
      text: 'The parent node (parent)',
    });
  });

  it('lowercases the short id, the way every other surface shows it', () => {
    const tree = buildTree(graph(node('01KZZHQ92PABCDEF', { title: 'Loud id' })));
    expect(find(menu('01KZZHQ92PABCDEF', { tree }), 'copy-ref')!.action).toEqual({
      kind: 'copy-ref',
      text: `Loud id (${shortId('01KZZHQ92PABCDEF')})`,
    });
    expect(shortId('01KZZHQ92PABCDEF')).toBe('01kzzhq9');
  });
});

describe('the status submenu', () => {
  it('offers exactly this type’s declared names, in config’s order', () => {
    const tree = buildTree(graph(node('d', { type: 'decision', status: 'deciding' })));
    const status = find(menu('d', { tree }), 'status')!;
    expect(status.label).toBe('status');
    // The words are the fixture config's, not this file's — the app names no
    // status, and neither does its test of the thing that lists them.
    expect(status.submenu!.map((entry) => entry.label)).toEqual(
      TEST_CONFIG.types.decision!.statuses!.map((declared) => declared.name),
    );
    expect(status.submenu!.map((entry) => entry.action)).toEqual(
      TEST_CONFIG.types.decision!.statuses!.map((declared) => ({
        kind: 'set-status',
        status: declared.name,
      })),
    );
  });

  it('marks the one the node already has', () => {
    const declared = TEST_CONFIG.types.decision!.statuses!;
    const current = declared[1]!.name;
    const tree = buildTree(graph(node('d', { type: 'decision', status: current })));
    const submenu = find(menu('d', { tree }), 'status')!.submenu!;
    expect(submenu.filter((entry) => entry.selected).map((entry) => entry.label)).toEqual([current]);
  });

  it('is absent on a frozen node — the store refuses the write', () => {
    // A decision at a terminal category, on a type config marks freezing. Both
    // terminal names, because moot is as settled as ruled.
    for (const declared of TEST_CONFIG.types.decision!.statuses!) {
      const tree = buildTree(graph(node('d', { type: 'decision', status: declared.name })));
      const items = menu('d', { tree });
      const terminal = declared.category === 'done' || declared.category === 'dropped';
      expect(keys(items).includes('status')).toBe(!terminal);
    }
  });

  it('is absent on an app-authored node', () => {
    const tree = buildTree(graph(node('s', { type: 'session', status: 'closed' })));
    expect(keys(menu('s', { tree }))).not.toContain('status');
  });

  it('falls back exactly where the panel’s picker does, and nowhere else', () => {
    // A type that declares no list — an unmigrated data branch, or a config
    // that has not arrived — gets core's legacy vocabulary from `statusesOf`,
    // which is what the panel's `<select>` already offers. Two surfaces onto
    // one node must not disagree about what it may be set to, so the menu does
    // not invent a stricter rule of its own.
    const tree = buildTree(graph(node('u', { type: 'feature', status: 'active' })));
    const submenu = find(menu('u', { tree, config: null }), 'status')!.submenu!;
    expect(submenu.map((entry) => entry.label)).toEqual(
      statusOptionsFor(tree.byId.get('u')!, null).map((option) => option.name),
    );
  });
});

describe('archive and restore', () => {
  it('is one context-sensitive item, reading the flag', () => {
    expect(find(menu('parent'), 'archive')!.label).toBe('archive');
    expect(keys(menu('parent'))).not.toContain('restore');

    const tree = buildTree(graph(node('parent', { archived: true })));
    expect(find(menu('parent', { tree }), 'restore')!.label).toBe('restore');
    expect(keys(menu('parent', { tree }))).not.toContain('archive');
  });

  it('stays on a frozen node, where the status submenu does not', () => {
    // Archiving is the "should I see this" axis; freezing is about the other
    // one. The store lets a frozen node be put away.
    const tree = buildTree(
      graph(node('d', { type: 'decision', status: TEST_CONFIG.types.decision!.statuses!.at(-1)!.name })),
    );
    const items = menu('d', { tree });
    expect(keys(items)).not.toContain('status');
    expect(keys(items)).toContain('archive');
  });
});

describe('move out to the top level', () => {
  it('appears only on a nested node', () => {
    expect(keys(menu('child'))).toContain('move-out');
    expect(keys(menu('grandchild'))).toContain('move-out');
    expect(keys(menu('parent'))).not.toContain('move-out');
    expect(keys(menu('leaf'))).not.toContain('move-out');
  });
});

describe('the rejected items', () => {
  it('has no claim, no release, no add-edge and no bare-id copy', () => {
    const everything = ['parent', 'child', 'grandchild', 'leaf'].flatMap((id) => labels(menu(id)));
    for (const banned of ['claim', 'release', 'add edge', 'copy id']) {
      expect(everything.some((label) => label.includes(banned))).toBe(false);
    }
  });
});

describe('collapseNext', () => {
  it('toggles just this node for the shallow item', () => {
    expect([...collapseNext(new Set(), TREE, 'parent', { expand: false, deep: false })]).toEqual([
      'parent',
    ]);
    expect([
      ...collapseNext(new Set(['parent']), TREE, 'parent', { expand: true, deep: false }),
    ]).toEqual([]);
  });

  it('takes every container beneath — and only the containers', () => {
    const shut = collapseNext(new Set(), TREE, 'parent', { expand: false, deep: true });
    // `grandchild` is a leaf: a leaf in the collapse set is a member that
    // changes nothing and reads as noise everywhere the set is read.
    expect([...shut].sort()).toEqual(['child', 'parent']);
    expect(shut.has('grandchild')).toBe(false);
  });

  it('expands the whole subtree without touching anything outside it', () => {
    const before = new Set(['parent', 'child', 'leaf']);
    const after = collapseNext(before, TREE, 'parent', { expand: true, deep: true });
    expect([...after]).toEqual(['leaf']);
    // Never mutated in place: the set is React state.
    expect([...before].sort()).toEqual(['child', 'leaf', 'parent']);
  });
});
