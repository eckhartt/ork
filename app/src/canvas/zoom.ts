import { useEffect, useRef } from 'react';
import type { ServerEvent } from '@ork/core/types';
import type { CameraEvent } from './camera.js';

/**
 * `ork zoom` arriving from the daemon — the CLI's one way to move this canvas.
 *
 * An agent working in the terminal pane holds the ref of the node it is
 * talking about; before this, the only way to say "look at this" was to read
 * the title out and let the reader find it. The daemon turns the command into
 * a `zoom` event, and this turns that event into the two things it means.
 *
 * The camera event it raises is `menu-zoom` — the node menu's own row, the one
 * a person gets from **zoom** on the popover. That is the whole design: there
 * is exactly one answer to "frame this node" in this app, and a CLI that
 * framed nodes its own way would be a second answer nobody could keep in step
 * with the first. It also means the camera lock covers this for free, because
 * the lock covers intents rather than the gestures that raise them: a reader
 * who locked the camera has locked out the agent too, which is what a lock is.
 *
 * The selection follows, so the panel shows what the camera just framed —
 * asked for by the ticket, and the reason this is not simply a `menu-zoom`
 * raiser. One intent still: a gesture that also changes the selection raises
 * the more specific row, exactly as a relation-link click does. The focus does
 * NOT move — pointing at a node is not navigating to it, and an agent should
 * not be able to re-root somebody's canvas from the command line.
 *
 * Nothing here reports back. The command's answer is "the frame reached this
 * window", never "this window moved": a locked camera, or a node filtered off
 * the drawing, refuses the move by rules the CLI has no business knowing.
 */

export interface ZoomAction {
  /** The camera event to raise. Always the node menu's, never a new one. */
  event: CameraEvent;
  /** The node to select, so the panel agrees with the camera. */
  select: string;
}

/**
 * What a server event asks this canvas to do, or null for the ones it does not
 * concern — which is all of them but `zoom`.
 *
 * Ids the graph does not know are inert, the same way the activity drawer
 * treats them: a stale ref out of an agent's scrollback should do nothing at
 * all rather than select an empty panel and leave the camera hunting for a
 * card that was never drawn.
 */
export function zoomActionFor(
  event: ServerEvent,
  knows: (id: string) => boolean,
): ZoomAction | null {
  if (event.type !== 'zoom') return null;
  if (!knows(event.id)) return null;
  return { event: { kind: 'menu-zoom', id: event.id }, select: event.id };
}

export interface ZoomHandlers {
  /** Whether this id is a node of the current graph. */
  knows: (id: string) => boolean;
  /** The camera channel's raiser. */
  raise: (event: CameraEvent) => void;
  /** Select without moving the focus. */
  select: (id: string) => void;
}

export interface ZoomEventsInput extends ZoomHandlers {
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
}

/**
 * The listener the subscription installs — a plain function, so it can be
 * driven by a test without a React tree behind it.
 *
 * It takes a getter rather than the handlers because of when it runs. Every
 * handler here takes a new identity on each broadcast: `knows` and `select`
 * close over the graph and the route, and both have moved on by the time a
 * zoom arrives. Reading them at delivery is what lets the subscription itself
 * be installed once and left alone.
 */
export function zoomListener(current: () => ZoomHandlers) {
  return (event: ServerEvent): void => {
    const { knows, raise, select } = current();
    const action = zoomActionFor(event, knows);
    if (!action) return;
    raise(action.event);
    select(action.select);
  };
}

/**
 * Subscribe once and stay subscribed.
 *
 * `subscribe` comes off a memo keyed on the snapshot, so an effect that listed
 * its inputs would tear the subscription down and rebuild it on every graph
 * change. The ref is what avoids that — the same pattern the activity drawer
 * already uses on this same channel, and for the same reason.
 */
export function useZoomEvents(input: ZoomEventsInput): void {
  const latest = useRef(input);
  useEffect(() => {
    latest.current = input;
  });

  useEffect(() => latest.current.subscribe(zoomListener(() => latest.current)), []);
}
