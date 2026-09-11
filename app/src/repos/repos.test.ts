import { describe, expect, it } from 'vitest';
import {
  closeFailed,
  closedRepo,
  countRepo,
  dockTotal,
  NO_REPOS,
  openRepo,
  pendingKey,
  refuseRepo,
  repoAt,
  resolveRepo,
  selectRepo,
  selectedRepo,
  stateForCode,
  stateLabel,
  stateOfRepo,
  type ReposState,
} from './repos.js';

/**
 * The open list without a daemon, a chassis or a DOM. What is pinned here is
 * the four rules a switcher gets wrong: duplicates by registration rather than
 * by path, an entry that exists while its open is in flight, the selection
 * rule on close, and a total that says when it is a floor.
 */

/** Open `path` and resolve it to `registration`, as the daemon would. */
function opened(
  state: ReposState,
  path: string,
  registration: string,
  at: Partial<{ state: 'ready' | 'failed'; reason: string | null; name: string }> = {},
): ReposState {
  const step = openRepo(state, path);
  return resolveRepo(step.state, step.key, {
    registration,
    path,
    name: at.name ?? path.slice(path.lastIndexOf('/') + 1),
    state: at.state ?? 'ready',
    reason: at.reason ?? null,
  });
}

const keys = (state: ReposState) => state.open.map((repo) => repo.key);

describe('opening', () => {
  it('adds the repository and selects it', () => {
    const { state, key } = openRepo(NO_REPOS, '/work/a');
    expect(keys(state)).toEqual([pendingKey('/work/a')]);
    expect(state.selected).toBe(key);
    expect(repoAt(state, key)?.state).toBe('opening');
  });

  it('adds a second repository and selects it, keeping the first', () => {
    const first = opened(NO_REPOS, '/work/a', 'reg-a');
    const second = opened(first, '/work/b', 'reg-b');
    expect(keys(second)).toEqual(['reg-a', 'reg-b']);
    expect(second.selected).toBe('reg-b');
  });

  it('selects the existing entry for a duplicate path rather than adding one', () => {
    const state = opened(opened(NO_REPOS, '/work/a', 'reg-a'), '/work/b', 'reg-b');
    const again = openRepo(state, '/work/a');
    expect(keys(again.state)).toEqual(['reg-a', 'reg-b']);
    expect(again.state.selected).toBe('reg-a');
    expect(again.key).toBe('reg-a');
  });

  it('selects the existing registration when a second checkout resolves onto it', () => {
    // A linked worktree and its main checkout are two paths and one
    // registration: the second must select the first, not sit beside it.
    const first = opened(NO_REPOS, '/work/a', 'reg-a');
    const step = openRepo(first, '/work/a-worktree');
    expect(keys(step.state)).toHaveLength(2);
    const merged = resolveRepo(step.state, step.key, {
      registration: 'reg-a',
      path: '/work/a',
      name: 'a',
      state: 'ready',
      reason: null,
    });
    expect(keys(merged)).toEqual(['reg-a']);
    expect(merged.selected).toBe('reg-a');
  });

  it('keeps the entry, with the state its refusal names, when the open is refused', () => {
    const step = openRepo(NO_REPOS, '/work/gone');
    const state = refuseRepo(step.state, step.key, 'ORK_REPO_UNAVAILABLE', 'it moved');
    const entry = repoAt(state, step.key);
    expect(entry?.state).toBe('unavailable');
    expect(entry?.reason).toBe('it moved');
    expect(entry?.count).toBeNull();
    expect(state.selected).toBe(step.key);
  });

  it('opens a refused entry again, in place, when its path is opened explicitly', () => {
    // "Create graph" on a checkout that had none: the first open was refused
    // with ORK_NOT_INITIALIZED, the chassis made the graph and launched the
    // same path again. That is a retry of an entry holding no handle, not a
    // request to look at the old refusal.
    const first = openRepo(NO_REPOS, '/work/new');
    const refused = refuseRepo(first.state, first.key, 'ORK_NOT_INITIALIZED', 'no graph yet');
    const again = openRepo(refused, '/work/new');
    expect(again.opens).toBe(true);
    expect(again.key).toBe(first.key);
    expect(keys(again.state)).toEqual([first.key]);
    const entry = repoAt(again.state, again.key);
    expect(entry?.state).toBe('opening');
    expect(entry?.code).toBeNull();
    expect(entry?.reason).toBeNull();
    expect(again.state.selected).toBe(first.key);
  });

  it('selects, and does not open again, an entry that is opening or has a registration', () => {
    const opening = openRepo(NO_REPOS, '/work/a');
    expect(opening.opens).toBe(true);
    expect(openRepo(opening.state, '/work/a').opens).toBe(false);
    // A registration that stopped serving still holds its handle: the daemon
    // reports its state over the stream, and a second open would take a
    // second handle on it.
    const failed = stateOfRepo(opened(NO_REPOS, '/work/b', 'reg-b'), 'reg-b', 'failed', 'broken');
    const again = openRepo(failed, '/work/b');
    expect(again.opens).toBe(false);
    expect(repoAt(again.state, 'reg-b')?.state).toBe('failed');
  });
});

describe('states', () => {
  it('names the refusals decision 2 treats as repository states', () => {
    expect(stateForCode('ORK_REPO_FAILED')).toBe('failed');
    expect(stateForCode('ORK_REPO_UNAVAILABLE')).toBe('unavailable');
    expect(stateForCode('ORK_REPO_OWNED_ELSEWHERE')).toBe('owned-elsewhere');
    expect(stateForCode('ORK_MIGRATE_REQUIRED')).toBe('migrate-required');
    expect(stateForCode('ORK_SERVICE_MAINTENANCE')).toBe('maintenance');
  });

  it('calls a refusal it has no state for an error rather than inventing one', () => {
    expect(stateForCode('ORK_SOMETHING_NEW')).toBe('error');
  });

  it('says nothing about a ready repository and names every other state', () => {
    expect(stateLabel('ready')).toBeNull();
    expect(stateLabel('failed')).toBe('failed');
    expect(stateLabel('owned-elsewhere')).toBe('owned elsewhere');
    expect(stateLabel('migrate-required')).toBe('migration required');
  });

  it('drops the count when a repository stops being ready', () => {
    const ready = countRepo(opened(NO_REPOS, '/work/a', 'reg-a'), 'reg-a', 4);
    const failed = stateOfRepo(ready, 'reg-a', 'failed', 'the graph will not load');
    expect(repoAt(failed, 'reg-a')?.count).toBeNull();
    expect(repoAt(failed, 'reg-a')?.reason).toBe('the graph will not load');
  });

  it('carries the two states the cutover added, with the code each names', () => {
    const ready = countRepo(opened(NO_REPOS, '/work/a', 'reg-a'), 'reg-a', 4);

    // A repository below graph format 3: it opened, and it refuses
    // (`01M21W89QQ`). The switcher words it and the count is not trusted.
    const legacy = stateOfRepo(ready, 'reg-a', 'migrate-required', 'run ork migrate --shared-daemon');
    expect(repoAt(legacy, 'reg-a')?.state).toBe('migrate-required');
    expect(repoAt(legacy, 'reg-a')?.code).toBe('ORK_MIGRATE_REQUIRED');
    expect(repoAt(legacy, 'reg-a')?.count).toBeNull();
    expect(stateLabel('migrate-required')).toBe('migration required');

    // And one this service is converting right now.
    const converting = stateOfRepo(ready, 'reg-a', 'maintenance', 'being converted');
    expect(repoAt(converting, 'reg-a')?.state).toBe('maintenance');
    expect(repoAt(converting, 'reg-a')?.code).toBe('ORK_SERVICE_MAINTENANCE');

    // Each wire state agrees with the code table an open refusal is read
    // through, so a repository refused at open and one that moved under an
    // open subscription reach the same display state.
    expect(stateForCode('ORK_MIGRATE_REQUIRED')).toBe('migrate-required');
    expect(stateForCode('ORK_SERVICE_MAINTENANCE')).toBe('maintenance');
  });

  it('serves the graph again when a failed repository reloads', () => {
    const failed = stateOfRepo(opened(NO_REPOS, '/work/a', 'reg-a'), 'reg-a', 'failed', 'boom');
    const back = stateOfRepo(failed, 'reg-a', 'ready', null);
    expect(repoAt(back, 'reg-a')?.state).toBe('ready');
    expect(repoAt(back, 'reg-a')?.reason).toBeNull();
  });
});

describe('the dock total', () => {
  it('sums the counts it knows', () => {
    let state = opened(opened(NO_REPOS, '/work/a', 'reg-a'), '/work/b', 'reg-b');
    state = countRepo(countRepo(state, 'reg-a', 2), 'reg-b', 3);
    expect(dockTotal(state)).toEqual({ total: 5, partial: false });
  });

  it('is partial while a count is unknown', () => {
    const state = countRepo(
      opened(opened(NO_REPOS, '/work/a', 'reg-a'), '/work/b', 'reg-b'),
      'reg-a',
      2,
    );
    expect(dockTotal(state)).toEqual({ total: 2, partial: true });
  });

  it('is partial when a repository is in a state that has no count', () => {
    const state = stateOfRepo(
      countRepo(opened(opened(NO_REPOS, '/a', 'reg-a'), '/b', 'reg-b'), 'reg-a', 2),
      'reg-b',
      'failed',
      'boom',
    );
    expect(dockTotal(state)).toEqual({ total: 2, partial: true });
  });

  it('is complete and empty with nothing open', () => {
    expect(dockTotal(NO_REPOS)).toEqual({ total: 0, partial: false });
  });
});

describe('a background repository cannot block the selected one', () => {
  it('leaves the selected entry, its state and its count untouched when another fails', () => {
    // "A failed background repository cannot block the selected one"
    // (`01M21W86J6`). A `repo.state` frame is a fact about one registration.
    let state = opened(opened(NO_REPOS, '/a', 'reg-a'), '/b', 'reg-b');
    state = selectRepo(countRepo(countRepo(state, 'reg-a', 2), 'reg-b', 1), 'reg-a');
    const failed = stateOfRepo(state, 'reg-b', 'failed', 'the graph will not load');
    expect(failed.selected).toBe('reg-a');
    expect(repoAt(failed, 'reg-a')).toEqual(repoAt(state, 'reg-a'));
    expect(repoAt(failed, 'reg-b')?.state).toBe('failed');
  });

  it('leaves the selected entry alone when a background Open is refused', () => {
    const first = selectRepo(opened(NO_REPOS, '/a', 'reg-a'), 'reg-a');
    const step = openRepo(first, '/b');
    // The reader goes back to a while b is still opening, and b is refused.
    const back = selectRepo(step.state, 'reg-a');
    const refused = refuseRepo(back, step.key, 'ORK_REPO_OWNED_ELSEWHERE', 'another home');
    expect(refused.selected).toBe('reg-a');
    expect(repoAt(refused, 'reg-a')?.state).toBe('ready');
  });
});

describe('closing', () => {
  const three = () =>
    opened(opened(opened(NO_REPOS, '/a', 'reg-a'), '/b', 'reg-b'), '/c', 'reg-c');

  it('preserves the selection when an inactive repository closes', () => {
    const state = selectRepo(three(), 'reg-c');
    const closed = closedRepo(state, 'reg-a');
    expect(keys(closed)).toEqual(['reg-b', 'reg-c']);
    expect(closed.selected).toBe('reg-c');
  });

  it('selects the next entry at the closed one’s index', () => {
    const closed = closedRepo(selectRepo(three(), 'reg-b'), 'reg-b');
    expect(closed.selected).toBe('reg-c');
  });

  it('falls back to the preceding entry when the closed one was last', () => {
    const closed = closedRepo(selectRepo(three(), 'reg-c'), 'reg-c');
    expect(closed.selected).toBe('reg-b');
  });

  it('falls back to welcome when the last repository closes', () => {
    const one = opened(NO_REPOS, '/a', 'reg-a');
    const closed = closedRepo(one, 'reg-a');
    expect(closed.open).toEqual([]);
    expect(closed.selected).toBeNull();
    expect(selectedRepo(closed)).toBeNull();
  });

  it('keeps a repository whose close failed, with the reason and a way to retry', () => {
    const state = closeFailed(three(), 'reg-b', 'a draft could not be saved');
    expect(keys(state)).toEqual(['reg-a', 'reg-b', 'reg-c']);
    expect(repoAt(state, 'reg-b')?.closeError).toBe('a draft could not be saved');
  });

  it('changes nothing for a key that is not open', () => {
    const state = three();
    expect(closedRepo(state, 'reg-z')).toBe(state);
  });
});
