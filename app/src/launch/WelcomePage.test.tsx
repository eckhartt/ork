import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WelcomePage } from './WelcomePage.js';
import type { LaunchFailure } from './launchState.js';

/**
 * The pre-graph surface as actual markup, no DOM required — the same way the
 * read surface is pinned next door. What matters here is what each zone says
 * and what it does not: a healthy welcome answers for no failure at all, and
 * a failure the page cannot fix reaches the user in the daemon's own words.
 */

const html = (failure: LaunchFailure | null = null): string =>
  renderToStaticMarkup(createElement(WelcomePage, { failure }));

const failed = (over: Partial<LaunchFailure>): LaunchFailure => ({
  state: 'failed',
  path: '/work/ork',
  code: 'ORK_DAEMON',
  message: 'boom',
  source: 'boot',
  ...over,
});

describe('WelcomePage', () => {
  it('offers recents that are empty for now, and a live picker', () => {
    const out = html();
    expect(out).toContain('recent repos');
    expect(out).toContain('No repos here yet');
    expect(out).toContain('Choose…');
    expect(out).not.toContain('disabled');
  });

  it('says nothing about failure when there is none', () => {
    const out = html();
    expect(out).not.toContain('Create graph');
    expect(out).not.toContain('ORK_');
  });

  it('offers to create the graph for a repo that has none, naming the path', () => {
    const out = html(failed({ code: 'ORK_NOT_INITIALIZED', path: '/work/fresh' }));
    expect(out).toContain('/work/fresh');
    expect(out).toContain('Create graph');
    expect(out).toContain('Cancel');
    // The offer answers the failure; it does not also report it as an error.
    expect(out).not.toContain('ORK_NOT_INITIALIZED');
  });

  it('offers to make a repository of a chosen folder that is not one, and a graph on it', () => {
    const out = html(failed({ code: 'ORK_NO_REPO', path: '/work/notes', source: 'user' }));
    expect(out).toContain('/work/notes is not a git repository.');
    expect(out).toContain('Initialize repository and create graph');
    expect(out).toContain('Cancel');
    expect(out).not.toContain('ORK_NO_REPO');
    // Offered, not also reported: the error zone's Try again would be an
    // invitation to open the same folder to the same failure.
    expect(out).not.toContain('Try again');
  });

  it('leaves a boot open of somewhere that is not a repo in the error zone', () => {
    // The chassis degrades that one to noRepo before it can arrive (advance()
    // in launch.rs), and a page that offered on it anyway would be offering to
    // initialize whatever directory ork was started in.
    const out = html(failed({ code: 'ORK_NO_REPO', source: 'boot' }));
    expect(out).toContain('ORK_NO_REPO');
    expect(out).not.toContain('Initialize repository');
  });

  it('reports every other failure with the daemon’s message and its code', () => {
    const out = html(
      failed({ code: 'ORK_FORMAT', message: 'data branch format is 3, this build expects 2' }),
    );
    expect(out).toContain('ORK_FORMAT');
    expect(out).toContain('data branch format is 3, this build expects 2');
    expect(out).toContain('/work/ork');
    expect(out).not.toContain('Create graph');
  });

  it('offers to ask again for a repo whose open failed', () => {
    const out = html(failed({ code: 'ORK_FORMAT' }));
    expect(out).toContain('Try again');
  });

  it('words the lead-in for a boot failure and a user open differently', () => {
    const boot = html(failed({ source: 'boot' }));
    const user = html(failed({ source: 'user' }));
    expect(boot).not.toBe(user);
    // Both still say what the daemon said.
    expect(boot).toContain('boom');
    expect(user).toContain('boom');
  });
});
