/**
 * Where the chassis stands with respect to a repo, as the page reads it, and
 * the two routings that hang off it: which surface the page shows, and which
 * zone of the welcome page answers a failure.
 *
 * The shape mirrors `app/src-tauri/src/launch.rs` — a union tagged on `state`
 * with camelCase tags, read once via the `launch_state` command and pushed
 * thereafter as `ork:launch-state`. Everything here is data in, data out, so
 * what the page does with a launch state can be pinned without a chassis, a
 * daemon or a DOM.
 */

export interface LaunchEndpoint {
  port: number;
  token: string;
}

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
  | { state: 'running'; path: string; endpoint: LaunchEndpoint }
  | LaunchFailure;

/** Nothing open and nothing trying — also what the page falls back to when the
 *  chassis cannot be asked, since it is the chassis's own default. */
export const NO_REPO: LaunchState = { state: 'noRepo' };

/**
 * The daemon's code for a git repo with no graph on its data branch: the one
 * failure the welcome page can offer to fix, rather than only report.
 */
export const ORK_NOT_INITIALIZED = 'ORK_NOT_INITIALIZED';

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
  | { zone: 'init'; path: string; lead: string }
  | { zone: 'error'; path: string; lead: string; code: string; message: string };

/**
 * Which zone of the welcome page answers a failure. A repo that is an `ork
 * init` away from working gets the offer, naming the path the init would run
 * in; every other code gets the error zone, carrying the daemon's own message
 * and code — the page never paraphrases a failure it does not understand.
 */
export function failureZone(failure: LaunchFailure): FailureZone {
  const { path, code, message, source } = failure;
  if (code === ORK_NOT_INITIALIZED) {
    return {
      zone: 'init',
      path,
      lead:
        source === 'boot'
          ? `ork started in ${path}, which has no graph yet.`
          : `${path} has no graph yet.`,
    };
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
