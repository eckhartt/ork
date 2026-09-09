import { describe, expect, it } from 'vitest';
import {
  advanceView,
  failureZone,
  INITIAL_VIEW,
  repoName,
  type LaunchFailure,
  type LaunchState,
  type LaunchView,
} from './launchState.js';

/**
 * What a launch state means, without a chassis. The routings pinned here are
 * the two the app cannot get wrong: the graph mounts for `running` and for
 * nothing else, and a failure the page can fix is offered rather than reported.
 */

const RUNNING: LaunchState = {
  state: 'running',
  path: '/work/ork',
  endpoint: { port: 4321, token: 'tok' },
};

const failed = (code: string, over: Partial<LaunchFailure> = {}): LaunchFailure => ({
  state: 'failed',
  path: '/work/ork',
  code,
  message: 'boom',
  source: 'boot',
  ...over,
});

/** The view after the chassis has said `states` in order. */
const after = (...states: LaunchState[]): LaunchView =>
  states.reduce(advanceView, INITIAL_VIEW);

describe('advanceView', () => {
  it('shows neither surface until the chassis has answered', () => {
    // Welcome as the default would flash in front of every ordinary launch,
    // which settles on `running` before the page is even mounted.
    expect(INITIAL_VIEW.surface).toBe('pending');
    expect(INITIAL_VIEW.opening).toBeNull();
  });

  it('mounts the graph for running and for nothing else', () => {
    expect(after(RUNNING).surface).toBe('graph');
    for (const state of [
      { state: 'noRepo' } as const,
      { state: 'opening', path: '/work/ork' } as const,
      failed('ORK_DAEMON'),
    ]) {
      expect(after(state).surface).not.toBe('graph');
    }
  });

  it('shows the welcome page with nothing to answer for noRepo', () => {
    expect(after({ state: 'noRepo' })).toEqual({
      surface: 'welcome',
      failure: null,
      opening: null,
    });
  });

  it('shows the welcome page carrying the failure for failed', () => {
    const failure = failed('ORK_DAEMON');
    expect(after(failure)).toEqual({ surface: 'welcome', failure, opening: null });
  });

  it('dims the welcome page when an open starts from it', () => {
    const view = after({ state: 'noRepo' }, { state: 'opening', path: '/work/other' });
    expect(view).toEqual({ surface: 'welcome', failure: null, opening: '/work/other' });
  });

  it('dims the graph when an open starts from it', () => {
    const view = after(RUNNING, { state: 'opening', path: '/work/other' });
    expect(view).toEqual({ surface: 'graph', failure: null, opening: '/work/other' });
  });

  it('keeps the failure under the overlay while a retry is in flight', () => {
    const failure = failed('ORK_DAEMON');
    const view = after(failure, { state: 'opening', path: failure.path });
    expect(view.surface).toBe('welcome');
    expect(view.failure).toEqual(failure);
    expect(view.opening).toBe(failure.path);
  });

  it('mounts no graph for an open that begins before the chassis has answered', () => {
    expect(after({ state: 'opening', path: '/work/ork' }).surface).toBe('pending');
  });

  it('lifts the overlay when the open settles', () => {
    const opening = { state: 'opening', path: '/work/other' } as const;
    expect(after(RUNNING, opening, RUNNING).opening).toBeNull();
    expect(after(RUNNING, opening, failed('ORK_DAEMON')).opening).toBeNull();
    expect(after(RUNNING, opening, { state: 'noRepo' }).opening).toBeNull();
  });

  it('clears a settled failure when the next open succeeds', () => {
    expect(after(failed('ORK_DAEMON'), RUNNING).failure).toBeNull();
  });
});

describe('failureZone', () => {
  it('offers init for a repo with no graph, naming the path', () => {
    const zone = failureZone(failed('ORK_NOT_INITIALIZED', { path: '/work/fresh' }));
    expect(zone).toMatchObject({ zone: 'init', path: '/work/fresh', createRepo: false });
    expect(zone.lead).toContain('/work/fresh');
  });

  it('words the init offer for boot and for a user open', () => {
    const boot = failureZone(failed('ORK_NOT_INITIALIZED', { source: 'boot' }));
    const user = failureZone(failed('ORK_NOT_INITIALIZED', { source: 'user' }));
    expect(boot.zone).toBe('init');
    expect(user.zone).toBe('init');
    expect(boot.lead).not.toBe(user.lead);
  });

  it('reports every other code in the error zone, in the daemon’s own words', () => {
    const zone = failureZone(
      failed('ORK_DAEMON', { message: 'daemon did not answer within 10s' }),
    );
    expect(zone).toMatchObject({
      zone: 'error',
      code: 'ORK_DAEMON',
      message: 'daemon did not answer within 10s',
    });
  });

  it('reports a code it has never seen rather than guessing at it', () => {
    // The daemon's codes are the daemon's to add; an unknown one must reach
    // the user intact instead of falling into the offer.
    const zone = failureZone(failed('ORK_FORMAT', { message: 'migrate first' }));
    expect(zone).toMatchObject({ zone: 'error', code: 'ORK_FORMAT', message: 'migrate first' });
  });

  it('shows a missing Bun as the install guidance the chassis wrote', () => {
    // The prerequisite failure a Dock launch produces: no bun anywhere the
    // GUI's PATH can see. The page has no special case for it and must not
    // grow one — the chassis's message is the actionable text, and the error
    // zone carries it through verbatim.
    const guidance =
      'ork runs on Bun 1.4.2 or newer, and could not find it on this machine.\n' +
      'probed: /usr/bin/bun, /Users/me/.bun/bin/bun\n' +
      'install Bun from https://bun.sh, or set ORK_BUN to the bun binary to use.';
    const zone = failureZone(failed('ORK_NO_BUN', { message: guidance }));
    expect(zone).toMatchObject({ zone: 'error', code: 'ORK_NO_BUN', message: guidance });
    expect(zone.zone === 'error' && zone.message).toContain('1.4.2');
    expect(zone.zone === 'error' && zone.message).toContain('ORK_BUN');
  });

  it('offers to make a repository of a chosen folder that is not one', () => {
    const zone = failureZone(failed('ORK_NO_REPO', { source: 'user', path: '/work/notes' }));
    expect(zone).toMatchObject({ zone: 'init', path: '/work/notes', createRepo: true });
    expect(zone.lead).toContain('/work/notes');
    // The offer answers the failure; the code is not also reported at them.
    expect(zone.lead).not.toContain('ORK_NO_REPO');
  });

  it('offers the two failures it can fix in different words', () => {
    const graph = failureZone(failed('ORK_NOT_INITIALIZED', { source: 'user' }));
    const repo = failureZone(failed('ORK_NO_REPO', { source: 'user' }));
    expect(graph.lead).not.toBe(repo.lead);
  });

  it('reports a boot open of somewhere that is not a repo rather than offering', () => {
    // Unreachable by contract — advance() in launch.rs degrades this one to
    // noRepo before the page ever sees it — and reported rather than offered
    // precisely because the offer would be to initialize wherever ork started.
    expect(failureZone(failed('ORK_NO_REPO', { source: 'boot' })).zone).toBe('error');
  });
});

describe('repoName', () => {
  it.each([
    ['/work/ork', 'ork'],
    ['/work/ork/', 'ork'],
    ['ork', 'ork'],
    ['/', '/'],
  ])('names %s as %s', (path, name) => {
    expect(repoName(path)).toBe(name);
  });
});
