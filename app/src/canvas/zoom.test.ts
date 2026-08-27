import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import { cameraIntent } from './camera.js';
import { zoomActionFor, zoomListener, type ZoomHandlers } from './zoom.js';

const KNOWN = '01KZZW49KXAAAAAAAAAAAAAAAA';
const knows = (id: string) => id === KNOWN;

describe('zoomActionFor', () => {
  it('turns a daemon zoom into the node menu\'s own camera event, plus a select', () => {
    const action = zoomActionFor({ type: 'zoom', id: KNOWN }, knows);
    expect(action).toEqual({ event: { kind: 'menu-zoom', id: KNOWN }, select: KNOWN });
  });

  it('frames through the existing path — no second framing implementation', () => {
    // The point of raising `menu-zoom` rather than framing directly: the
    // camera's own table decides what it means, and the answer is the same
    // frame the popover's zoom item gets. If this ever stopped matching, the
    // CLI and the menu would have drifted into two answers.
    const action = zoomActionFor({ type: 'zoom', id: KNOWN }, knows)!;
    expect(cameraIntent(action.event, false)).toEqual({ kind: 'frame-node', id: KNOWN });
  });

  it('is suppressed by the camera lock, like every other intent', () => {
    // The lock is a reader saying "stop moving my canvas". An agent's zoom is
    // a camera move, so the lock covers it — for free, because the lock sits
    // on intents and not on the gestures that raise them.
    const action = zoomActionFor({ type: 'zoom', id: KNOWN }, knows)!;
    expect(cameraIntent(action.event, true)).toEqual({ kind: 'hold' });
  });

  it('ignores an id the graph does not know', () => {
    // A stale ref out of an agent's scrollback: do nothing rather than select
    // an empty panel and send the camera hunting for a card nobody drew.
    expect(zoomActionFor({ type: 'zoom', id: '01GONEGONEGONE' }, knows)).toBeNull();
  });

  it('ignores every other server event', () => {
    const others: ServerEvent[] = [
      { type: 'graph', snapshot: { nodes: [], problems: [] } },
      { type: 'session', sessionId: 's', event: null },
      { type: 'pty', ptyId: 'p', data: 'x' },
      { type: 'pty-exit', ptyId: 'p', exitCode: 0 },
    ];
    for (const event of others) expect(zoomActionFor(event, knows), event.type).toBeNull();
  });
});

describe('zoomListener', () => {
  /** The handlers a canvas would hand over, with a record of what was asked. */
  function handlers() {
    const raised: unknown[] = [];
    const selected: string[] = [];
    const state: ZoomHandlers & { raised: unknown[]; selected: string[] } = {
      knows,
      raise: (event) => raised.push(event),
      select: (id) => selected.push(id),
      raised,
      selected,
    };
    return state;
  }

  it('raises the camera event and selects, in that order', () => {
    const state = handlers();
    zoomListener(() => state)({ type: 'zoom', id: KNOWN });
    expect(state.raised).toEqual([{ kind: 'menu-zoom', id: KNOWN }]);
    expect(state.selected).toEqual([KNOWN]);
  });

  it('does nothing for an event that is not a zoom', () => {
    const state = handlers();
    zoomListener(() => state)({ type: 'graph', snapshot: { nodes: [], problems: [] } });
    expect(state.raised).toEqual([]);
    expect(state.selected).toEqual([]);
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
    listen({ type: 'zoom', id: KNOWN });
    expect(fresh.selected).toEqual([KNOWN]);
  });
});
