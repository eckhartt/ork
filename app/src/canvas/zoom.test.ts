import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { cameraIntent } from './camera.js';
import { DEFAULT_HOPS } from './filter.js';
import { zoomActionFor, zoomListener, type ZoomHandlers } from './zoom.js';

const KNOWN = '01KZZW49KXAAAAAAAAAAAAAAAA';
const knows = (id: string) => id === KNOWN;

/** A plain `ork zoom` off the wire. */
const zoom = (id: string): ServerEvent => ({ type: 'zoom', id, newTab: false });
/** `ork zoom --new-tab`. */
const zoomNewTab = (id: string): ServerEvent => ({ type: 'zoom', id, newTab: true });

describe('zoomActionFor', () => {
  it('turns a daemon zoom into the node menu\'s own camera event, plus a select', () => {
    const action = zoomActionFor(zoom(KNOWN), knows);
    expect(action).toEqual({ open: null, event: { kind: 'menu-zoom', id: KNOWN }, select: KNOWN });
  });

  it('frames through the existing path — no second framing implementation', () => {
    // The point of raising `menu-zoom` rather than framing directly: the
    // camera's own table decides what it means, and the answer is the same
    // frame the popover's zoom item gets. If this ever stopped matching, the
    // CLI and the menu would have drifted into two answers.
    const action = zoomActionFor(zoom(KNOWN), knows)!;
    expect(cameraIntent(action.event, false)).toEqual({ kind: 'frame-node', id: KNOWN });
  });

  it('is suppressed by the camera lock, like every other intent', () => {
    // The lock is a reader saying "stop moving my canvas". An agent's zoom is
    // a camera move, so the lock covers it — for free, because the lock sits
    // on intents and not on the gestures that raise them.
    const action = zoomActionFor(zoom(KNOWN), knows)!;
    expect(cameraIntent(action.event, true)).toEqual({ kind: 'hold' });
  });

  it('ignores an id the graph does not know', () => {
    // A stale ref out of an agent's scrollback: do nothing rather than select
    // an empty panel and send the camera hunting for a card nobody drew.
    expect(zoomActionFor(zoom('01GONEGONEGONE'), knows)).toBeNull();
  });

  it('ignores every other server event', () => {
    const others: ServerEvent[] = [
      {
        type: 'repo.event',
        session: 's',
        generation: 1,
        handle: 'h',
        subscription: 's1',
        registration: 'r',
        sequence: 1,
        snapshot: { nodes: [], problems: [] },
      },
      // A follow is the zoom's sibling, not its business: it has its own
      // listener with its own rules (no frame on an existing tab).
      { type: 'follow', id: KNOWN },
      { type: 'session', sessionId: 's', event: null },
      { type: 'pty', ptyId: 'p', data: 'x' },
      { type: 'pty-exit', ptyId: 'p', exitCode: 0 },
    ];
    for (const event of others) expect(zoomActionFor(event, knows), event.type).toBeNull();
  });
});

describe('zoomActionFor --new-tab', () => {
  // Decision `01m12qxf1r` §6. The flag is the answer to the one no-op the
  // plain command cannot report: a node the reader's filter hides has no card
  // to frame, so the camera holds while the panel opens on it anyway.

  it('asks for a tab at the ROOT, selected on the node, near the node', () => {
    expect(zoomActionFor(zoomNewTab(KNOWN), knows)).toEqual({
      open: { focus: ROOT, sel: KNOWN, near: { anchor: KNOWN, hops: DEFAULT_HOPS } },
      event: { kind: 'menu-zoom', id: KNOWN },
      select: null,
    });
  });

  it('roots the tab at the graph, never at the node it is about', () => {
    // A neighbourhood reaches across containers — a spec, its tickets and the
    // decisions behind them are rarely siblings — so a tab focused on the
    // anchor would scope the canvas to a subtree and cut most of the
    // neighbourhood straight back off. The filter narrows this tab; the focus
    // stays out of its way.
    const { open } = zoomActionFor(zoomNewTab(KNOWN), knows)!;
    expect(open?.focus).toBe(ROOT);
    expect(open?.focus).not.toBe(KNOWN);
  });

  it('takes the depth from the filter module, not from a literal here', () => {
    // How near "near" is belongs to `filter.ts`. A copy at this caller is a
    // second answer nothing would keep in step with the ruling's default.
    const { open } = zoomActionFor(zoomNewTab(KNOWN), knows)!;
    expect(open?.near.hops).toBe(DEFAULT_HOPS);
  });

  it('frames the node itself, the same way the plain zoom does', () => {
    // The tab differs; the answer to "frame this node" does not. Both arms
    // raise the node menu's event, so there is still one framing path.
    const spawned = zoomActionFor(zoomNewTab(KNOWN), knows)!;
    const here = zoomActionFor(zoom(KNOWN), knows)!;
    expect(spawned.event).toEqual(here.event);
    expect(cameraIntent(spawned.event, false)).toEqual({ kind: 'frame-node', id: KNOWN });
  });

  it('leaves the selection to the tab it opens', () => {
    // The page selects by writing the ACTIVE tab's location, and the focus it
    // writes is the focus of the tab being left. On a tab just born at ROOT
    // that is not a selection, it is a re-rooting of a canvas the reader has
    // not seen yet. A tab opened at a location arrives selected already.
    const action = zoomActionFor(zoomNewTab(KNOWN), knows)!;
    expect(action.select).toBeNull();
    expect(action.open?.sel).toBe(KNOWN);
  });

  it('is inert for an id the graph does not know, flag or no flag', () => {
    // Spawning a tab on a ref that names nothing would be worse than the
    // plain arm's no-op: a window the reader has to close.
    expect(zoomActionFor(zoomNewTab('01GONEGONEGONE'), knows)).toBeNull();
  });

  it('opens nothing without the flag — the default never spawns', () => {
    // Ruling `01m11eymwk`, amended by `01m12qxf1r` §6 for the flag ALONE. An
    // agent may point at the canvas somebody is reading; it may not add
    // windows to it uninvited.
    expect(zoomActionFor(zoom(KNOWN), knows)!.open).toBeNull();
  });
});

describe('zoomListener', () => {
  /** The handlers a canvas would hand over, with a record of what was asked. */
  function handlers() {
    const raised: unknown[] = [];
    const selected: string[] = [];
    const opened: unknown[] = [];
    const order: string[] = [];
    const state: ZoomHandlers & {
      raised: unknown[];
      selected: string[];
      opened: unknown[];
      order: string[];
    } = {
      knows,
      raise: (event) => {
        raised.push(event);
        order.push('raise');
      },
      select: (id) => {
        selected.push(id);
        order.push('select');
      },
      openTab: (at) => {
        opened.push(at);
        order.push('openTab');
      },
      raised,
      selected,
      opened,
      order,
    };
    return state;
  }

  it('raises the camera event and selects, in that order', () => {
    const state = handlers();
    zoomListener(() => state)(zoom(KNOWN));
    expect(state.raised).toEqual([{ kind: 'menu-zoom', id: KNOWN }]);
    expect(state.selected).toEqual([KNOWN]);
  });

  it('does nothing for an event that is not a zoom', () => {
    const state = handlers();
    zoomListener(() => state)({
        type: 'repo.event',
        session: 's',
        generation: 1,
        handle: 'h',
        subscription: 's1',
        registration: 'r',
        sequence: 1,
        snapshot: { nodes: [], problems: [] },
      });
    expect(state.raised).toEqual([]);
    expect(state.selected).toEqual([]);
    expect(state.opened).toEqual([]);
  });

  it('reads the handlers at delivery, not at subscription', () => {
    // The subscription is installed once and never rebuilt, so the graph and
    // the route it acts on are whatever they are when a zoom lands — not what
    // they were when the canvas mounted. A listener that captured them would
    // select against a stale route for the life of the window.
    let state = handlers();
    const listen = zoomListener(() => state);
    const fresh = handlers();
    state = fresh;
    listen(zoom(KNOWN));
    expect(fresh.selected).toEqual([KNOWN]);
  });

  it('opens no tab for a plain zoom', () => {
    const state = handlers();
    zoomListener(() => state)(zoom(KNOWN));
    expect(state.opened).toEqual([]);
  });

  it('opens the tab BEFORE raising, so the frame lands in the new one', () => {
    // Every store method acts on whatever tab is active when it is called.
    // Raised first, the frame would go to the tab the reader is being taken
    // away from, and the tab they arrive in would sit on the whole graph.
    const state = handlers();
    zoomListener(() => state)(zoomNewTab(KNOWN));
    expect(state.order).toEqual(['openTab', 'raise']);
    expect(state.opened).toEqual([
      { focus: ROOT, sel: KNOWN, near: { anchor: KNOWN, hops: DEFAULT_HOPS } },
    ]);
    expect(state.raised).toEqual([{ kind: 'menu-zoom', id: KNOWN }]);
  });

  it('does not select on the way past — the spawned tab carries it', () => {
    // `select` writes the ACTIVE tab's location with the OUTGOING tab's focus.
    // Calling it here is the whole reason the spawned arm's `select` is null.
    const state = handlers();
    zoomListener(() => state)(zoomNewTab(KNOWN));
    expect(state.selected).toEqual([]);
  });

  it('opens nothing for a --new-tab on an unknown id', () => {
    const state = handlers();
    zoomListener(() => state)(zoomNewTab('01GONEGONEGONE'));
    expect(state.order).toEqual([]);
  });
});
