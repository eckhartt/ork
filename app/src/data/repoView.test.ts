import { describe, expect, it } from 'vitest';
import type { GraphSnapshot } from '@ork/core/types';
import { handleFor, repoViewOf, type RepoGraph } from './connection.js';
import { launchStateOf } from '../launch/launchState.js';
import {
  NO_REPOS,
  openRepo,
  refuseRepo,
  resolveRepo,
  selectRepo,
  stateOfRepo,
  type ReposState,
} from '../repos/repos.js';

/**
 * The two things the connection derives from the open list without touching a
 * socket: which repository the launch gate is drawing, and which handle an RPC
 * goes out on.
 *
 * Both are the multi-repository hazard in miniature. Node IDs are not unique
 * across repositories, so a view that drew the wrong entry, or a save that went
 * out on the wrong handle, would land on a real node in the wrong graph.
 */

const SNAPSHOT = { nodes: [], problems: [] } as unknown as GraphSnapshot;
const drawn = (registration: string): ReadonlyMap<string, RepoGraph> =>
  new Map([[registration, { snapshot: SNAPSHOT, info: null }]]);

function opened(
  state: ReposState,
  path: string,
  registration: string,
  at: Partial<{ state: 'ready' | 'failed'; reason: string | null }> = {},
): ReposState {
  const step = openRepo(state, path);
  return resolveRepo(step.state, step.key, {
    registration,
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    state: at.state ?? 'ready',
    reason: at.reason ?? null,
  });
}

describe('the selected repository, as the gate reads it', () => {
  it('is the welcome page with nothing open', () => {
    const view = repoViewOf(NO_REPOS, new Map(), 'boot');
    expect(view.path).toBeNull();
    expect(launchStateOf(view).state).toBe('noRepo');
  });

  it('is opening while the Open is in flight', () => {
    const { state } = openRepo(NO_REPOS, '/work/ork');
    expect(launchStateOf(repoViewOf(state, new Map(), 'boot'))).toEqual({
      state: 'opening',
      path: '/work/ork',
    });
  });

  it('is running once a snapshot has arrived for it', () => {
    const state = opened(NO_REPOS, '/work/ork', 'reg-a');
    expect(launchStateOf(repoViewOf(state, drawn('reg-a'), 'boot'))).toEqual({
      state: 'running',
      path: '/work/ork',
    });
  });

  it('reports a refused Open, with the code the daemon gave', () => {
    const step = openRepo(NO_REPOS, '/work/gone');
    const state = refuseRepo(step.state, step.key, 'ORK_REPO_UNAVAILABLE', 'it moved');
    const view = repoViewOf(state, new Map(), 'user');
    expect(view.failure).toEqual({ code: 'ORK_REPO_UNAVAILABLE', message: 'it moved' });
    expect(launchStateOf(view).state).toBe('failed');
  });

  it('keeps the canvas of a repository that failed under it', () => {
    // A repository that stopped serving does not take a working view away:
    // the switcher names the state beside it, and the reader decides.
    const state = stateOfRepo(opened(NO_REPOS, '/work/ork', 'reg-a'), 'reg-a', 'failed', 'boom');
    const view = repoViewOf(state, drawn('reg-a'), 'boot');
    expect(view.failure).toBeNull();
    expect(launchStateOf(view).state).toBe('running');
  });

  it('follows the selection rather than the newest entry', () => {
    const two = opened(opened(NO_REPOS, '/work/ork', 'reg-a'), '/work/atc', 'reg-b');
    const back = selectRepo(two, 'reg-a');
    expect(repoViewOf(back, drawn('reg-a'), 'boot').path).toBe('/work/ork');
  });

  it('draws nothing for a repository whose graph belongs to another one', () => {
    // The aliasing check: a snapshot held under `reg-b` may not stand in for
    // the selected `reg-a`, whatever node IDs it happens to contain.
    const two = selectRepo(opened(opened(NO_REPOS, '/a', 'reg-a'), '/b', 'reg-b'), 'reg-a');
    expect(repoViewOf(two, drawn('reg-b'), 'boot').opened).toBe(false);
  });
});

describe('the handle an RPC goes out on', () => {
  const handles = new Map([
    ['reg-a', 'handle-a'],
    ['reg-b', 'handle-b'],
  ]);
  const two = selectRepo(opened(opened(NO_REPOS, '/a', 'reg-a'), '/b', 'reg-b'), 'reg-a');

  it('is the selected repository’s when none is named', () => {
    expect(handleFor(handles, two)).toBe('handle-a');
    expect(handleFor(handles, two, null)).toBe('handle-a');
  });

  it('is the named registration’s, whatever is selected', () => {
    // What a draft typed in b saves through after the reader switched to a.
    expect(handleFor(handles, two, 'reg-b')).toBe('handle-b');
  });

  it('refuses a registration this session holds no handle for', () => {
    // Never the selection as a fallback: a draft whose repository has been
    // closed must fail to save, not save into whatever is on screen.
    expect(handleFor(handles, two, 'reg-gone')).toBeNull();
  });

  it('has none while nothing is open', () => {
    expect(handleFor(new Map(), NO_REPOS)).toBeNull();
  });
});
