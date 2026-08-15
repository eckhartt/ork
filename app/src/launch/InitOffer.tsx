import { useState } from 'react';
import {
  chassisInvoke,
  createGraph,
  offerFor,
  OFFERED,
  type Offer,
  type OfferState,
} from './offer.js';
import type { LaunchFailure } from './launchState.js';

/**
 * The two launch failures this app can answer rather than report: a git repo
 * with no graph on its data branch, and — one rung lower — a folder the user
 * chose that is not a repository at all.
 *
 * Create asks the chassis for the graph and gets nothing back but a launch
 * state — the ordinary open of the repo it just initialized, or a failure
 * routed to the error zone like any other. So the panel below is deliberately
 * mute about what happens next: the create in flight is drawn by the gate's
 * overlay, and the result is drawn by whatever the launch state becomes.
 */

/** What an offer says past its lead: what taking it does, and what the button
 *  that takes it is called. The lower offer covers two acts, and both of them
 *  are named in both places — one press is the only confirmation there is. */
interface Words {
  note: string;
  confirm: string;
}

const GRAPH: Words = {
  note: 'A graph lives on its own branch of the repo, beside the code it is about. Creating one adds that branch and leaves your working tree alone.',
  confirm: 'Create graph',
};

const REPO_AND_GRAPH: Words = {
  note: 'Initializing one here creates the git repository, then adds the graph on a branch of its own. Neither commits anything: the files already in the folder are left exactly as they are.',
  confirm: 'Initialize repository and create graph',
};

/** The offer, drawn. Split from its state so both sides of a create can be
 *  rendered without a chassis to be in the middle of one. */
export function OfferPanel({
  lead,
  words,
  offer,
  onCreate,
  onCancel,
}: {
  lead: string;
  words: Words;
  offer: Offer;
  onCreate: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="mt-4 rounded-md border border-ink-800 bg-ink-900 px-3 py-3">
      <p className="text-xs text-ink-50">{lead}</p>
      <p className="mt-1 text-xs text-ink-400">{words.note}</p>
      <div className="mt-2.5 flex gap-1.5">
        <button
          type="button"
          onClick={onCreate}
          disabled={offer.busy}
          className="rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-200 hover:bg-ink-800 hover:text-ink-50 disabled:opacity-40"
        >
          {words.confirm}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={offer.busy}
          className="rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-400 hover:text-ink-50 disabled:opacity-40"
        >
          Cancel
        </button>
      </div>
      {offer.refusal !== null && (
        // The chassis's own words for why it would not start, so a second
        // press is an informed one.
        <p className="mt-2 font-mono text-[11px]" style={{ color: 'var(--color-danger)' }}>
          {offer.refusal}
        </p>
      )}
    </section>
  );
}

/** The offer with its state: what the welcome page mounts for the failure.
 *  `createRepo` is the zone's, all the way through to the chassis — the panel
 *  and the ask must be answering the same offer. */
export function InitOffer({
  failure,
  lead,
  createRepo,
}: {
  failure: LaunchFailure;
  lead: string;
  createRepo: boolean;
}) {
  const [answer, setAnswer] = useState<OfferState>(OFFERED);
  const offer = offerFor(failure, answer);
  if (offer === null) return null;
  return (
    <OfferPanel
      lead={lead}
      words={createRepo ? REPO_AND_GRAPH : GRAPH}
      offer={offer}
      onCreate={() => {
        setAnswer({ phase: 'creating', failure });
        void createGraph(failure.path, createRepo, chassisInvoke).then((refusal) => {
          // An ask that was taken leaves this busy on purpose: the launch
          // state has it from here, and what replaces the offer is the next
          // transition the chassis pushes.
          if (refusal !== null) setAnswer({ phase: 'refused', failure, reason: refusal });
        });
      }}
      onCancel={() => setAnswer({ phase: 'dismissed', failure })}
    />
  );
}
