import { hasChassis } from '../data/chassis.js';
import { useOrk } from '../data/connection.js';
import { openConnectionSettings } from '../settings/ConnectionSettings.js';
import { chassisInvoke, chooseRepo } from '../launch/open.js';
import {
  flushAllDrafts,
  forgetDrafts,
  unsavedIn,
  useDraftMarks,
  type DraftMark,
} from '../editor/drafts.js';
import { closeRepo } from './close.js';
import { flushRepository, repositoryKeys } from '../state/arrangement.js';
import { hasPending } from '../state/saves.js';
import { dockTotal, isReady, stateLabel, type OpenRepo, type ReposState } from './repos.js';

/**
 * The repository switcher: every repository this window has open, what state
 * it is in, and what it wants from the reader.
 *
 * It lives *above* the launch gate, not in the shell's header, and that is
 * deliberate: a selected repository that cannot be served takes the graph away
 * and puts the welcome page up, and a switcher inside the graph would vanish
 * at exactly the moment the reader needs it to switch away from the repository
 * that failed.
 *
 * One row per repository, and each row says three things: the name, the state
 * where it is not `ready` (specification `01M21RJYQP`, decision 7 — "every
 * repository in a non-ready state … appears in the switcher with that state
 * named and an unknown count"), and the needs-me count where it is known. A
 * total across the open repositories sits at the right, marked partial when
 * something in it is unknown rather than presented as complete.
 */

/** The needs-me count, or the mark for one this window does not know. */
function Count({ repo }: { repo: OpenRepo }) {
  if (repo.count === null) {
    return (
      <span className="text-ink-500" title="this repository's count is not known">
        ?
      </span>
    );
  }
  if (repo.count === 0) return null;
  return <span className="text-status-active">{repo.count}</span>;
}

/**
 * What one repository's drafts want from the reader, as one glyph.
 *
 * Two markers, not one: text still on its way to the daemon is ordinary and
 * clears itself, while text that cannot get there — a failed save, or a
 * recovery copy waiting to be copied or discarded — is the reader's to answer
 * and is the reason a close will be refused. "Per-repository unsaved/error
 * markers remain visible in the switcher" (specification `01M21RJYQP`,
 * decision 7), from every other repository, which is where the reader is when
 * a background save fails.
 */
function Mark({ mark }: { mark: DraftMark }) {
  if (mark === 'none') return null;
  if (mark === 'unsaved') {
    return (
      <span className="text-warning" title="unsaved changes">
        •
      </span>
    );
  }
  return (
    <span className="text-danger" title="edits here could not be saved">
      !
    </span>
  );
}

function Row({
  repo,
  selected,
  mark,
  onSelect,
  onClose,
}: {
  repo: OpenRepo;
  selected: boolean;
  mark: DraftMark;
  onSelect: () => void;
  onClose: () => void;
}) {
  const state = stateLabel(repo.state);
  return (
    <span
      className={`flex shrink-0 items-center gap-1.5 rounded-sm border px-2 py-0.5 ${
        selected ? 'border-ink-600 bg-ink-800 text-ink-50' : 'border-transparent text-ink-400'
      }`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label={`show ${repo.name}`}
        title={repo.path}
        onClick={onSelect}
        className="flex items-center gap-1.5"
      >
        <span className="max-w-[14rem] truncate">{repo.name}</span>
        {/* An unsaved or failed draft belongs to the repository it was typed
            in, and stays visible from every other one. */}
        <Mark mark={mark} />
        {state !== null && (
          <span className={isReady(repo.state) ? 'text-ink-500' : 'text-danger'}>{state}</span>
        )}
        <Count repo={repo} />
      </button>
      <button
        type="button"
        aria-label={`close ${repo.name}`}
        title={repo.closeError ?? `close ${repo.name}`}
        onClick={onClose}
        className="text-ink-500 hover:text-ink-50"
      >
        {repo.closeError === null ? '×' : 'retry'}
      </button>
    </span>
  );
}

/**
 * The switcher as a picture of a list — no connection, no draft store — so
 * what it draws for each state can be pinned by rendering it.
 */
export function SwitcherView({
  repos,
  mark,
  onSelect,
  onClose,
  onOpen,
  onSettings,
}: {
  repos: ReposState;
  /** What this registration's drafts want from the reader, if anything. */
  mark: (registration: string) => DraftMark;
  onSelect: (key: string) => void;
  onClose: (repo: OpenRepo) => void;
  onOpen: () => void;
  /**
   * Open the connection settings (owner ruling D2, ticket `01M44WRMWZ`). Where
   * given, the bar is drawn even with nothing open, so the settings are
   * reachable from the welcome page; without it the bar is exactly as before.
   */
  onSettings?: () => void;
}) {
  const settings =
    onSettings === undefined ? null : (
      <button type="button" aria-label="connection settings" onClick={onSettings} className="text-ink-400 hover:text-ink-50">
        settings
      </button>
    );
  if (repos.open.length === 0) {
    if (settings === null) return null;
    return (
      <div className="flex items-center border-b border-ink-800 bg-ink-900 px-2 py-1 text-xs">
        <span className="ml-auto">{settings}</span>
      </div>
    );
  }
  const total = dockTotal(repos);

  return (
    <div
      role="tablist"
      aria-label="open repositories"
      className="flex items-center gap-1 overflow-x-auto border-b border-ink-800 bg-ink-900 px-2 py-1 text-xs"
    >
      {repos.open.map((repo) => (
        <Row
          key={repo.key}
          repo={repo}
          selected={repo.key === repos.selected}
          mark={repo.registration === null ? 'none' : mark(repo.registration)}
          onSelect={() => onSelect(repo.key)}
          onClose={() => onClose(repo)}
        />
      ))}
      <span className="ml-auto flex shrink-0 items-center gap-3 pl-3 text-ink-400">
        {total.total > 0 && (
          <span title={total.partial ? 'some repositories have no known count' : 'needs you'}>
            {total.total}
            {total.partial ? '+' : ''} needs you
          </span>
        )}
        <button
          type="button"
          aria-label="open a repository"
          onClick={onOpen}
          className="text-ink-400 hover:text-ink-50"
        >
          open…
        </button>
        {settings}
      </span>
    </div>
  );
}

/** The switcher, wired: the open list from the connection, the close ordered
 *  the way `close.ts` orders it, and the Open the chassis's own picker. */
export function RepoSwitcher() {
  const { repos, selectRepository, closeRepository, noteCloseFailure } = useOrk();
  const marks = useDraftMarks();
  return (
    <SwitcherView
      repos={repos}
      mark={(registration) => marks.get(registration) ?? 'none'}
      onSelect={selectRepository}
      onOpen={() => void chooseRepo(chassisInvoke)}
      onSettings={hasChassis() ? openConnectionSettings : undefined}
      onClose={(repo) =>
        void closeRepo(
          {
            flush: flushAllDrafts,
            unsaved: unsavedIn,
            // The arrangement's own flush, beside the drafts': a repository
            // that goes without its tabs stored would come back without them.
            flushView: async (registration) => {
              await flushRepository(registration);
            },
            viewUnsaved: (registration) =>
              hasPending(repositoryKeys(registration))
                ? 'this repository’s tabs and view could not be saved'
                : null,
            forget: forgetDrafts,
            close: closeRepository,
            failed: noteCloseFailure,
          },
          repo,
        )
      }
    />
  );
}
