/**
 * Where this window stands with respect to a repository, as the page reads it,
 * and the two routings that hang off it: which surface the page shows, and
 * which zone of the welcome page answers a failure.
 *
 * It is *derived*, and that is the change the shared daemon made. The chassis
 * used to run a launch state machine per window and push its transitions; it
 * owns no daemon now, so it names the target and the service answers whether it
 * can be served (specification `01M21RJYQP`, decision 7). `launchStateOf` is
 * where the two halves meet, and everything here is data in, data out — so what
 * the page does with a launch state can be pinned without a chassis, a daemon
 * or a DOM.
 */

/** Who asked for the open. The welcome page words the lead-in differently for
 *  the two; nothing else branches on it. */
export type LaunchSource = 'boot' | 'user';

export interface LaunchFailure {
  state: 'failed';
  path: string;
  code: string;
  message: string;
  source: LaunchSource;
}

export type LaunchState =
  | { state: 'noRepo' }
  | { state: 'opening'; path: string }
  | { state: 'running'; path: string }
  | LaunchFailure;

/**
 * The repository as the connection reports it: what the chassis asked for, and
 * how the service answered. Structurally `RepoView` in `data/connection.tsx`,
 * declared here so this module stays free of it.
 */
export interface RepoReport {
  path: string | null;
  source: LaunchSource;
  failure: { code: string; message: string } | null;
  opened: boolean;
}

/**
 * The launch state, from the target and the answer.
 *
 * The order is the rule. A failure wins over everything, because a repository
 * that cannot be served is the one thing the reader has to act on. Then
 * `opened`, which is sticky for the life of a target: a connection that drops
 * under an open graph is an offline banner over that graph, not a window that
 * has stopped having a repository. Then a target still opening, and finally no
 * target at all, which is the welcome page.
 */
export function launchStateOf(repo: RepoReport): LaunchState {
  if (repo.path === null) return NO_REPO;
  if (repo.failure !== null) {
    return {
      state: 'failed',
      path: repo.path,
      code: repo.failure.code,
      message: repo.failure.message,
      source: repo.source,
    };
  }
  if (repo.opened) return { state: 'running', path: repo.path };
  return { state: 'opening', path: repo.path };
}

/** Nothing open and nothing trying — also what the page falls back to when the
 *  chassis cannot be asked, since it is the chassis's own default. */
export const NO_REPO: LaunchState = { state: 'noRepo' };

/**
 * The daemon's code for a git repo with no graph on its data branch: the first
 * of the two failures the welcome page can offer to fix, rather than only
 * report.
 */
export const ORK_NOT_INITIALIZED = 'ORK_NOT_INITIALIZED';

/**
 * The daemon's code for somewhere that is not a git repository at all — the
 * second, one rung lower: there is a folder, and everything else is still to
 * be made.
 *
 * A boot launch in a folder that is not a repository still reaches this page
 * carrying it, because the service is the thing that says so and the chassis no
 * longer degrades anything on the way. `failureZone` is where that is answered:
 * the offer to make a repository is only ever an answer to a folder somebody
 * went and chose.
 */
export const ORK_NO_REPO = 'ORK_NO_REPO';

// ── state → surface ──────────────────────────────────────────────────────

/**
 * What stands under the overlay. `pending` is the moment before the chassis
 * has answered: neither surface is honest yet, and showing the welcome page
 * there would flash it in front of every ordinary launch on the way to the
 * graph.
 */
export type Surface = 'pending' | 'welcome' | 'graph';

export interface LaunchView {
  surface: Surface;
  /** The failure the welcome page must answer, or null. */
  failure: LaunchFailure | null;
  /** The repo an open is in flight for — the overlay's line — or null. */
  opening: string | null;
}

export const INITIAL_VIEW: LaunchView = { surface: 'pending', failure: null, opening: null };

/**
 * state × view → view, the one place the page decides what a launch state
 * means. A transition rather than a function of the state alone because of
 * `opening`: the overlay dims what is *already* there, and only the view
 * knows whether that is the welcome page or a graph the user is still looking
 * at. The graph mounts for `running` and for nothing else, so an open that
 * begins from `pending` dims the ink rather than mounting one.
 */
export function advanceView(view: LaunchView, state: LaunchState): LaunchView {
  switch (state.state) {
    case 'noRepo':
      return { surface: 'welcome', failure: null, opening: null };
    case 'opening':
      return { ...view, opening: state.path };
    case 'running':
      return { surface: 'graph', failure: null, opening: null };
    case 'failed':
      return { surface: 'welcome', failure: state, opening: null };
  }
}

// ── failure → zone ───────────────────────────────────────────────────────

export type FailureZone =
  /** `createRepo` is how much the offer covers: the graph alone, or the git
   *  repository to put it on as well. It rides through to the chassis as the
   *  one confirmation the user gave. */
  | { zone: 'init'; path: string; lead: string; createRepo: boolean }
  | { zone: 'error'; path: string; lead: string; code: string; message: string };

/**
 * Which zone of the welcome page answers a failure. A repo that is an `ork
 * init` away from working gets the offer, naming the path the init would run
 * in, and so does a folder that is not a repository at all — one rung lower,
 * so its offer covers both acts. Every other code gets the error zone,
 * carrying the daemon's own message and code — the page never paraphrases a
 * failure it does not understand.
 */
export function failureZone(failure: LaunchFailure): FailureZone {
  const { path, code, message, source } = failure;
  if (code === ORK_NOT_INITIALIZED) {
    return {
      zone: 'init',
      path,
      createRepo: false,
      lead:
        source === 'boot'
          ? `ork started in ${path}, which has no graph yet.`
          : `${path} has no graph yet.`,
    };
  }
  // Answering this one means making a repository out of a folder, which is
  // only ever an answer to a folder the user went and chose. A boot-sourced one
  // does arrive — ork launched in a directory that is not a repository — and
  // reporting it beats offering to `git init` whatever the terminal was in.
  if (code === ORK_NO_REPO && source === 'user') {
    return { zone: 'init', path, createRepo: true, lead: `${path} is not a git repository.` };
  }
  return {
    zone: 'error',
    path,
    lead:
      source === 'boot'
        ? `ork started in ${path} and its daemon did not come up.`
        : `Opening ${path} failed.`,
    code,
    message,
  };
}

/** The repo's name for a line of prose: the last segment of the path, or the
 *  path itself when it has none. */
export function repoName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || path;
}
