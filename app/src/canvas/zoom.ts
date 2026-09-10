import { ROOT } from '../data/graph.js';
import type { CameraEvent } from './camera.js';
import { DEFAULT_HOPS, type Neighbourhood } from './filter.js';

/**
 * The two compositions a navigation is made of: the tab, and the frame.
 *
 * `ork zoom` and an atc follow both end here, and the point of this module is
 * that they end in the *same* place. Where the navigation is decided is
 * `nav/navigate.ts`; what a tab at a node is, and what "frame this node" means,
 * are decided once, here, so a second framing path cannot grow at a caller.
 *
 * The camera event is `menu-zoom` — the node menu's own row, the one a person
 * gets from **zoom** on the popover. That is deliberate rather than convenient:
 * there is exactly one answer to "frame this node" in this app, and it also
 * means the camera lock covers an agent's zoom for free, because the lock
 * covers intents rather than the gestures that raise them. A reader who locked
 * the camera has locked out the agent too, which is what a lock is.
 *
 * Three choices about the spawned tab are made here rather than at a caller,
 * and each is the ruling rather than a preference (`01m12qxf1r` §6):
 *
 * - **Focus at `ROOT`.** A neighbourhood reaches across containers — a spec,
 *   its tickets and the decisions behind them are rarely siblings — and a tab
 *   focused on the anchor would scope the canvas to a subtree and cut most of
 *   the neighbourhood back off. The filter is what narrows this tab; the focus
 *   stays out of its way.
 * - **`DEFAULT_HOPS`, never a literal.** How near "near" is belongs to the
 *   filter module, and a second copy at a caller is a second answer nothing
 *   would keep in step.
 * - **No filter edit is armed.** Arming is the rail's camera answer — re-frame
 *   to whatever the gesture left behind — and this gesture has its own, the
 *   `menu-zoom` on the anchor. Two raises, and the last one wins: the reader
 *   would land on the whole neighbourhood instead of the node that was named.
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

/**
 * The tab this app spawns AT a node's neighbourhood, stated once. Both
 * navigation forms that can create a tab call exactly this.
 */
export function neighbourhoodTab(id: string): ZoomTab {
  return { focus: ROOT, sel: id, near: { anchor: id, hops: DEFAULT_HOPS } };
}

/**
 * The one answer to "frame this node": the node menu's own camera event.
 * Constructed here and in no consumer, so a second framing path cannot grow
 * at a caller — `nav/navigate.ts` raises this same event in both its arms.
 */
export function frameNode(id: string): CameraEvent {
  return { kind: 'menu-zoom', id };
}

