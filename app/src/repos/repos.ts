/**
 * The open repositories this window holds, as pure data.
 *
 * One window shows one repository at a time and switches between the ones it
 * has open without reloading anything: "Frontend application state contains
 * repository contexts; only the selected canvas is mounted and drawn"
 * (specification `01M21RJYQP`, decision 7). This module is that state — the
 * list, the selection, and the four rules that are easy to get wrong:
 *
 *   * a duplicate Open **selects** rather than adding, and a duplicate is
 *     decided by the *registration*, not by the path, because two checkouts of
 *     one repository (a linked worktree and its main checkout) resolve to one
 *     registration and must not become two entries;
 *   * an entry is keyed by its registration once the daemon has answered, and
 *     by its path before that — an Open in flight is already on the list, with
 *     its own state, because the reader asked for it and has to see it;
 *   * closing the selected entry selects the next at its index, then the
 *     preceding one, then nothing at all;
 *   * the Dock total sums the counts that are *known* and says so when some
 *     are not.
 *
 * Nothing here talks to a daemon, a chassis or React. What the window does
 * with this list is `data/connection.tsx`; what it looks like is
 * `RepoSwitcher.tsx`.
 */

/**
 * How a repository stands, as the switcher names it.
 *
 * The first two are the wire's own `RepoState` — the only two a subscription
 * frame carries. The rest are refusals of `repo.open` given a name, because
 * decision 2's repository-state table treats them as states and the reader
 * needs to be told which one they are looking at rather than a code. `error`
 * is the honest answer for a refusal this build has no state for: the code and
 * the message are carried beside it.
 */
export type RepoDisplayState =
  | 'opening'
  | 'ready'
  | 'failed'
  | 'unavailable'
  | 'owned-elsewhere'
  | 'migrate-required'
  | 'maintenance'
  | 'error';

/** The refusal codes that are a repository state under another name. */
const STATE_BY_CODE: Readonly<Record<string, RepoDisplayState>> = {
  ORK_REPO_FAILED: 'failed',
  ORK_REPO_UNAVAILABLE: 'unavailable',
  ORK_REPO_OWNED_ELSEWHERE: 'owned-elsewhere',
  ORK_MIGRATE_REQUIRED: 'migrate-required',
  ORK_SERVICE_MAINTENANCE: 'maintenance',
  ORK_MIGRATION_INCOMPLETE: 'maintenance',
};

/** The state a refusal names, or `error` for one this build has no state for. */
export function stateForCode(code: string): RepoDisplayState {
  return STATE_BY_CODE[code] ?? 'error';
}

/** Whether a repository in this state can serve ordinary operations. */
export function isReady(state: RepoDisplayState): boolean {
  return state === 'ready';
}

/** How the switcher words a state. Only `ready` has nothing to say. */
export function stateLabel(state: RepoDisplayState): string | null {
  switch (state) {
    case 'ready':
      return null;
    case 'opening':
      return 'opening…';
    case 'owned-elsewhere':
      return 'owned elsewhere';
    case 'migrate-required':
      return 'migration required';
    default:
      return state;
  }
}

/** One repository this window has open. */
export interface OpenRepo {
  /**
   * What everything else keys on: the registration ID once the daemon has
   * issued one, and `path:<canonical>` before that.
   *
   * It changes exactly once in an entry's life, when the open resolves, and
   * `resolveRepo` is the only place it changes — which is why tabs and drafts
   * are keyed on the registration and never on this.
   */
  key: string;
  /** Null while the open is in flight, and for one that was refused. */
  registration: string | null;
  /** The checkout that was asked for, or that the registration last verified. */
  path: string;
  /** What the switcher calls it. */
  name: string;
  state: RepoDisplayState;
  /** Why, where the state has a reason: the daemon's own words. */
  reason: string | null;
  /** The refusal code behind a non-ready state, for the reader who needs it. */
  code: string | null;
  /** Needs-me, or null for a count this window does not know. */
  count: number | null;
  /** A close that could not finish, kept so the entry can offer Retry. */
  closeError: string | null;
}

export interface ReposState {
  open: OpenRepo[];
  /** The key of the entry whose canvas is mounted, or null for welcome. */
  selected: string | null;
}

export const NO_REPOS: ReposState = { open: [], selected: null };

/** The key an entry carries before the daemon has issued a registration. */
export function pendingKey(path: string): string {
  return `path:${path}`;
}

/** The repository's name for a line of prose: the last path segment. */
export function repoName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || path;
}

export function repoAt(state: ReposState, key: string): OpenRepo | null {
  return state.open.find((repo) => repo.key === key) ?? null;
}

/** The entry whose canvas is mounted, or null. */
export function selectedRepo(state: ReposState): OpenRepo | null {
  return state.selected === null ? null : repoAt(state, state.selected);
}

function replace(state: ReposState, key: string, change: (repo: OpenRepo) => OpenRepo): ReposState {
  let touched = false;
  const open = state.open.map((repo) => {
    if (repo.key !== key) return repo;
    touched = true;
    return change(repo);
  });
  return touched ? { ...state, open } : state;
}

/**
 * Open `path`, or select the entry that already has it.
 *
 * The path is the only identity available before the daemon answers, so a
 * second Open of the same path selects rather than adding. The *registration*
 * duplicate — two checkouts of one repository — is caught by `resolveRepo`,
 * which is where a registration first exists to compare.
 *
 * `opens` says whether a `repo.open` should follow. It does for a new entry,
 * and it does for one whose earlier open was refused: that entry holds no
 * handle, and an explicit Open of its path — "Create graph" on a checkout that
 * had none, a retry once the owner elsewhere let go — is the reader asking for
 * it to be tried again, not asking to look at the old refusal. An entry that
 * is opening, or that resolved to a registration, is selected and left alone:
 * opening it again would take a second handle on one registration.
 */
export function openRepo(
  state: ReposState,
  path: string,
): { state: ReposState; key: string; opens: boolean } {
  const existing = state.open.find((repo) => repo.path === path);
  if (existing !== undefined) {
    if (existing.registration !== null || existing.state === 'opening') {
      return { state: { ...state, selected: existing.key }, key: existing.key, opens: false };
    }
    const retried = replace(state, existing.key, (repo) => ({
      ...repo,
      state: 'opening',
      reason: null,
      code: null,
      count: null,
    }));
    return { state: { ...retried, selected: existing.key }, key: existing.key, opens: true };
  }
  const key = pendingKey(path);
  const entry: OpenRepo = {
    key,
    registration: null,
    path,
    name: repoName(path),
    state: 'opening',
    reason: null,
    code: null,
    count: null,
    closeError: null,
  };
  return { state: { open: [...state.open, entry], selected: key }, key, opens: true };
}

/**
 * The states a live repository context reports on the wire.
 *
 * Four now, not two. `migrate-required` and `maintenance` arrived with graph
 * format 3 (`01M21W89QQ`): a repository below the format opens and refuses,
 * and one this service is converting refuses for as long as that takes. Both
 * are conditions of a context that *exists*, which is why they are states here
 * and not merely refusal codes.
 *
 * Written out rather than imported so that nothing in the page pulls a value
 * out of `@ork/core` — the app takes types from it and never code — and held
 * against the wire by `repos.test.ts`.
 */
export type WireRepoState = 'ready' | 'failed' | 'migrate-required' | 'maintenance';

/** The refusal code each wire state carries, or null for the one that serves. */
const CODE_BY_STATE: Readonly<Record<WireRepoState, string | null>> = {
  ready: null,
  failed: 'ORK_REPO_FAILED',
  'migrate-required': 'ORK_MIGRATE_REQUIRED',
  maintenance: 'ORK_SERVICE_MAINTENANCE',
};

/** What the daemon answered an Open with. */
export interface Resolution {
  registration: string;
  path: string;
  name: string;
  /** `ready`, or the reason it is not — the wire's four. */
  state: WireRepoState;
  reason: string | null;
}

/**
 * The open resolved: adopt the registration, and merge with an entry that
 * already holds it.
 *
 * The merge is the duplicate rule doing its work one step later than the path
 * check above. Two checkouts of one repository resolve to one registration,
 * and the second must select the first rather than sitting beside it with the
 * same graph and a different name.
 */
export function resolveRepo(state: ReposState, key: string, at: Resolution): ReposState {
  const existing = state.open.find(
    (repo) => repo.key !== key && repo.registration === at.registration,
  );
  if (existing !== undefined) {
    const open = state.open
      .filter((repo) => repo.key !== key)
      .map((repo) =>
        repo.key === existing.key
          ? { ...repo, state: at.state, reason: at.reason, code: null, closeError: null }
          : repo,
      );
    const selected = state.selected === key ? existing.key : state.selected;
    return { open, selected };
  }
  const selected = state.selected === key ? at.registration : state.selected;
  return {
    open: state.open.map((repo) =>
      repo.key === key
        ? {
            ...repo,
            key: at.registration,
            registration: at.registration,
            path: at.path,
            name: at.name,
            state: at.state,
            reason: at.reason,
            code: null,
            closeError: null,
          }
        : repo,
    ),
    selected,
  };
}

/**
 * The open was refused. The entry stays on the list under its old key with the
 * state the code names: a repository that cannot be served is still one the
 * reader asked for, and hiding it would leave them with nothing to retry.
 */
export function refuseRepo(state: ReposState, key: string, code: string, message: string): ReposState {
  return replace(state, key, (repo) => ({
    ...repo,
    state: stateForCode(code),
    code,
    reason: message,
    count: null,
  }));
}

/** A `repo.state` frame: the state moved under an entry that is already open. */
export function stateOfRepo(
  state: ReposState,
  key: string,
  next: WireRepoState,
  reason: string | null,
): ReposState {
  return replace(state, key, (repo) => ({
    ...repo,
    // Every wire state is a display state of the same name, so the switcher
    // words a repository being converted the same way it words one refused at
    // open — the reader should not have to know which frame carried the fact.
    state: next,
    reason,
    code: CODE_BY_STATE[next],
    // A repository that stopped serving has no count this window can trust.
    count: next === 'ready' ? repo.count : null,
  }));
}

/** This repository's needs-me count, derived from the snapshot that arrived. */
export function countRepo(state: ReposState, key: string, count: number): ReposState {
  return replace(state, key, (repo) => ({ ...repo, count }));
}

/** Select an entry. An unknown key selects nothing rather than throwing. */
export function selectRepo(state: ReposState, key: string): ReposState {
  return repoAt(state, key) === null ? state : { ...state, selected: key };
}

/**
 * A close that could not finish: the entry stays open, carrying the reason,
 * and the switcher offers Retry (specification `01M21RJYQP`, decision 7 —
 * "Failure keeps it open with Retry and the specific problem").
 */
export function closeFailed(state: ReposState, key: string, reason: string): ReposState {
  return replace(state, key, (repo) => ({ ...repo, closeError: reason }));
}

/** Clear a previous close failure — a Retry starting. */
export function retryingClose(state: ReposState, key: string): ReposState {
  return replace(state, key, (repo) => ({ ...repo, closeError: null }));
}

/**
 * The close succeeded: the entry leaves the list, and the selection follows
 * the rule.
 *
 * "Closing an inactive repository preserves the selection. Closing the
 * selected repository selects the next entry at its previous index, otherwise
 * the preceding entry, otherwise welcome" (specification `01M21RJYQP`,
 * decision 7). Next-at-index rather than next-in-list is the same thing said
 * from the reader's side: the entry that slides into the gap is the one their
 * eye is already on.
 */
export function closedRepo(state: ReposState, key: string): ReposState {
  const index = state.open.findIndex((repo) => repo.key === key);
  if (index === -1) return state;
  const open = state.open.filter((repo) => repo.key !== key);
  if (state.selected !== key) return { ...state, open };
  const next = open[index] ?? open[index - 1] ?? null;
  return { open, selected: next === null ? null : next.key };
}

/** The Dock total, and whether anything is missing from it. */
export interface DockTotal {
  /** The sum of every count this window knows. */
  total: number;
  /**
   * Something open has no count: a repository in a non-ready state, or one
   * whose first snapshot has not arrived. The total is then a floor, and the
   * UI says so rather than presenting it as complete.
   */
  partial: boolean;
}

export function dockTotal(state: ReposState): DockTotal {
  let total = 0;
  let partial = false;
  for (const repo of state.open) {
    if (repo.count === null) partial = true;
    else total += repo.count;
  }
  return { total, partial };
}
