/**
 * The init offer: what asking the chassis for a graph does, and where the
 * offer stands between its answers.
 *
 * The launch state decides everything else the welcome page shows, but it
 * cannot decide this. Cancel is the user declining an offer the chassis does
 * not know it made, and the moment between the ask and the chassis's first
 * transition is one the launch state has no name for either — it is still
 * showing the failure the offer answers. Both are the page's to hold.
 *
 * Both are held *against the failure they answer*, by identity: every
 * transition the chassis pushes arrives as a fresh object, so an answer given
 * to one failure can never be inherited by the next. Declining the offer for a
 * repo and then failing to open it again is two offers, which is right — the
 * second failure is the answer to something the user asked for after the first.
 */

import type { LaunchFailure } from './launchState.js';

/** Where the offer stands, always against the failure it answers. */
export type OfferState =
  | { phase: 'offered' }
  | { phase: 'dismissed'; failure: LaunchFailure }
  | { phase: 'creating'; failure: LaunchFailure }
  | { phase: 'refused'; failure: LaunchFailure; reason: string };

/** Nothing answered yet — where every failure's offer starts. */
export const OFFERED: OfferState = { phase: 'offered' };

/** The offer as the page draws it. */
export interface Offer {
  /** A create is in flight: the buttons stand down until the chassis answers. */
  busy: boolean;
  /** Why the chassis would not take the last create, if it would not. */
  refusal: string | null;
}

/** How the offer for `failure` draws, or null once it has been declined. */
export function offerFor(failure: LaunchFailure, state: OfferState): Offer | null {
  if (state.phase === 'offered' || state.failure !== failure) {
    return { busy: false, refusal: null };
  }
  switch (state.phase) {
    case 'dismissed':
      return null;
    case 'creating':
      return { busy: true, refusal: null };
    case 'refused':
      return { busy: false, refusal: state.reason };
  }
}

/** What the chassis is asked for: the graph in `path`, and with `createRepo`
 *  the git repository to put it on first. An alias rather than an interface
 *  because only an alias satisfies the `Record<string, unknown>` the chassis's
 *  own `invoke` takes. */
export type CreateAsk = { path: string; createRepo: boolean };

/**
 * Ask the chassis to create the graph in `path` and open it, and answer with
 * the reason it would not, or null when it took the ask.
 *
 * `createRepo` is passed on every ask rather than left out of the ones that do
 * not need it: it is the user's answer to an offer that named both acts, and
 * the chassis is not in a position to work out which offer they were looking
 * at.
 *
 * Split from the page the way `flushForChassis` is next door: what the button
 * does is then pinnable without a chassis. A rejection here is the chassis
 * declining to *start* — a quit or another open already in flight. What goes
 * wrong inside an init it did start comes back as a launch failure instead,
 * through the same routing as every other one.
 */
export async function createGraph(
  path: string,
  createRepo: boolean,
  invoke: (cmd: string, args: CreateAsk) => Promise<unknown>,
): Promise<string | null> {
  try {
    await invoke('init_repo', { path, createRepo });
    return null;
  } catch (err) {
    // A refused command rejects with the chassis's own string, not an Error.
    return err instanceof Error ? err.message : String(err);
  }
}

/** The chassis's own invoke, imported on use the way the gate imports its. */
export async function chassisInvoke(cmd: string, args: CreateAsk): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
}
