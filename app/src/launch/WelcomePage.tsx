import { RecentsList, RemoveFromRecents, useRecents } from './Recents.js';
import { failureZone, type LaunchFailure } from './launchState.js';

/**
 * The single pre-graph surface: what stands when no repo is open, and where
 * every launch failure is reported.
 *
 * It renders above the providers, so it has no connection, no snapshot and no
 * dock badge to draw from — and must not want any. A launch that opened
 * nothing has no daemon to ask, and a page that reached for one anyway would
 * spend the whole welcome retrying a socket that was never going to be there.
 *
 * The picker behind `Choose…` and the `ork init` behind `Create graph` each
 * arrive with their own change. The zones are here now so that a failure has
 * somewhere to land the day the chassis reports one.
 */
export function WelcomePage({ failure }: { failure: LaunchFailure | null }) {
  const zone = failure === null ? null : failureZone(failure);
  const recents = useRecents();
  return (
    // `m-auto` rather than `items-center`, which clips the top of a block
    // taller than the frame instead of scrolling to it.
    <div className="flex h-full justify-center overflow-y-auto p-10">
      <div className="m-auto w-full max-w-xl">
        <h1 className="text-base font-semibold tracking-wide text-ink-50">ork</h1>
        <p className="mt-1 text-xs text-ink-400">
          A repo with a graph on its data branch, opened here, draws itself on the canvas.
        </p>

        <section className="mt-7 rounded-md border border-ink-800 bg-ink-900">
          <div className="flex items-center gap-2 border-b border-ink-800 px-3 py-2">
            <span className="font-mono text-[10px] uppercase tracking-[0.09em] text-ink-600">
              recent repos
            </span>
            <button
              type="button"
              disabled
              title="not wired up yet — the repo picker arrives with its own change"
              className="ml-auto rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-200 disabled:opacity-40"
            >
              Choose…
            </button>
          </div>
          <RecentsList
            repos={recents.repos}
            selected={recents.selected}
            onOpen={recents.open}
            onRemove={recents.remove}
          />
        </section>

        {zone?.zone === 'init' && (
          <section className="mt-4 rounded-md border border-ink-800 bg-ink-900 px-3 py-3">
            <p className="text-xs text-ink-50">{zone.lead}</p>
            <p className="mt-1 text-xs text-ink-400">
              A graph lives on its own branch of the repo, beside the code it is about. Creating one
              adds that branch and leaves your working tree alone.
            </p>
            <button
              type="button"
              disabled
              title="not wired up yet — creating the graph from here arrives with its own change"
              className="mt-2.5 rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-200 disabled:opacity-40"
            >
              Create graph
            </button>
          </section>
        )}

        {zone?.zone === 'error' && (
          <section className="mt-4 rounded-md border border-ink-800 bg-ink-900 px-3 py-3">
            <div className="flex items-baseline gap-2">
              <span
                className="font-mono text-[10px] uppercase tracking-[0.09em]"
                style={{ color: 'var(--color-danger)' }}
              >
                failed
              </span>
              <span className="font-mono text-[10px] tracking-[0.06em] text-ink-600">
                {zone.code}
              </span>
            </div>
            <p className="mt-1.5 text-xs text-ink-50">{zone.lead}</p>
            {/* The daemon's own words, not a paraphrase: this page cannot know
                what went wrong, and the message is what says. */}
            <pre className="mt-1.5 overflow-x-auto rounded border border-ink-800 bg-ink-950 px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap text-ink-200 select-text">
              {zone.message}
            </pre>
            <RemoveFromRecents repos={recents.repos} path={zone.path} onRemove={recents.remove} />
          </section>
        )}
      </div>
    </div>
  );
}
