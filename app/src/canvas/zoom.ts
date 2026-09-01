import { useEffect, useRef } from 'react';
import type { ServerEvent } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import type { CameraEvent } from './camera.js';
import { DEFAULT_HOPS, type Neighbourhood } from './filter.js';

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
 *
 * ## `--new-tab`
 *
 * That last refusal is the one worth answering, because it is silent and it is
 * common: a node the reader's filter is hiding has no card, so `menu-zoom`
 * finds nothing to frame and the camera holds while the panel opens on the
 * node anyway. `ork zoom --new-tab` asks for a canvas where that cannot
 * happen — a tab of its own, filtered to the node's neighbourhood — and this
 * module is where the whole of what that means lives (decision `01m12qxf1r`
 * §6). The page performs the action; it does not compose one.
 *
 * Three choices are made here rather than at the caller, and each is the
 * ruling rather than a preference:
 *
 * - **Focus at `ROOT`.** A neighbourhood reaches across containers — the
 *   spec, its tickets and the decisions behind them are rarely siblings — and
 *   a tab focused on the anchor would scope the canvas to a subtree and cut
 *   most of the neighbourhood back off. The filter is what narrows this tab;
 *   the focus stays out of its way.
 * - **`DEFAULT_HOPS`, never a literal.** How near "near" is belongs to the
 *   filter module, and a second copy at a caller is a second answer nothing
 *   would keep in step.
 * - **No filter edit is armed.** Arming is the rail's camera answer — re-frame
 *   to whatever the gesture left behind — and this gesture has its own, the
 *   `menu-zoom` on the anchor. Two raises, and the last one wins: the reader
 *   would land on the whole neighbourhood instead of the node the agent named.
 *   The node menu's **show neighbourhood** arms precisely because the re-frame
 *   IS its answer and it raises nothing else.
 */

/**
 * The tab `--new-tab` asks for: where it opens, what it selects, what it is
 * near. A description, not a transition — the store owns what a new tab is
 * born with, and this says only which node it is about.
 */
export interface ZoomTab {
  /** Where the tab is rooted. `ROOT`, so the neighbourhood is in scope whole. */
  focus: string;
  /** Selected on arrival, so the panel agrees with the frame. */
  sel: string;
  /** The anchor and depth this tab is filtered to. */
  near: Neighbourhood;
}

export interface ZoomAction {
  /**
   * A tab to open first, or `null` when the zoom lands where the reader
   * already is — which is every zoom without `--new-tab`.
   */
  open: ZoomTab | null;
  /** The camera event to raise. Always the node menu's, never a new one. */
  event: CameraEvent;
  /**
   * The node to select in the tab on screen, or `null` when `open` carries the
   * selection already.
   *
   * Null rather than the id for the spawned arm, and not for tidiness: the
   * page selects by writing the ACTIVE tab's location, and the focus it would
   * write is the focus of the tab being left. On a tab that has just been born
   * at `ROOT` that is not a selection, it is a re-rooting — of a canvas the
   * reader has not seen yet. A tab opened at a location arrives selected; the
   * only tab that needs telling is the one that was already there.
   */
  select: string | null;
}

/**
 * The tab this app spawns AT a node's neighbourhood — `ork zoom --new-tab`'s
 * composition, stated once. Follow's spawn arm (`follow.ts`) opens exactly
 * this same tab, by calling exactly this: the spec pins follow to "the same
 * focus/selection/neighbourhood pairing and default hops that `--new-tab`
 * uses today", and one function is how the two cannot drift.
 */
export function neighbourhoodTab(id: string): ZoomTab {
  return { focus: ROOT, sel: id, near: { anchor: id, hops: DEFAULT_HOPS } };
}

/**
 * The one answer to "frame this node": the node menu's own camera event.
 * Constructed here and in no consumer, so a second framing path cannot grow
 * at a caller — `follow.ts` raises this same event on a freshly spawned tab.
 */
export function frameNode(id: string): CameraEvent {
  return { kind: 'menu-zoom', id };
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
  // One framing path in both arms. The tab differs; the answer to "frame this
  // node" does not, and a spawned tab that framed its own way would be the
  // second implementation this event exists to avoid.
  const frame = frameNode(event.id);
  if (!event.newTab) return { open: null, event: frame, select: event.id };
  return { open: neighbourhoodTab(event.id), event: frame, select: null };
}

export interface ZoomHandlers {
  /** Whether this id is a node of the current graph. */
  knows: (id: string) => boolean;
  /** The camera channel's raiser. */
  raise: (event: CameraEvent) => void;
  /** Select without moving the focus. */
  select: (id: string) => void;
  /**
   * Spawn the tab an action describes, and show it — the app's one spawn path
   * with a third caller, not a fourth path (ticket `01m11gjj39`).
   */
  openTab: (at: ZoomTab) => void;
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
 *
 * The tab is opened BEFORE the camera event is raised, and that ordering is
 * load-bearing: every store method acts on whatever tab is active when it is
 * called, so the raise lands on the new tab only once the new tab exists. Run
 * the other way round it would frame the tab the reader is being taken away
 * from, and leave the one they arrive in pointed at the whole graph.
 */
export function zoomListener(current: () => ZoomHandlers) {
  return (event: ServerEvent): void => {
    const { knows, raise, select, openTab } = current();
    const action = zoomActionFor(event, knows);
    if (!action) return;
    if (action.open) openTab(action.open);
    raise(action.event);
    if (action.select !== null) select(action.select);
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
