import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DraftMark } from '../editor/drafts.js';
import { SwitcherView } from './RepoSwitcher.js';
import {
  NO_REPOS,
  countRepo,
  closeFailed,
  openRepo,
  refuseRepo,
  resolveRepo,
  selectRepo,
  type ReposState,
} from './repos.js';

/**
 * What the switcher draws, rendered.
 *
 * The app's renders are static — no effects, so nothing here clicks anything.
 * These are claims about the first paint: one row per open repository, the
 * state named where it is not `ready`, an unknown count marked as unknown
 * rather than as a zero, and a total that says when it is only part of the
 * answer.
 */

const draw = (repos: ReposState, mark: (registration: string) => DraftMark = () => 'none') =>
  renderToStaticMarkup(
    createElement(SwitcherView, {
      repos,
      mark,
      onSelect: () => {},
      onClose: () => {},
      onOpen: () => {},
    }),
  );

/** Open `path` and resolve it, as the daemon would. */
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

const two = () => opened(opened(NO_REPOS, '/work/ork', 'reg-a'), '/work/atc', 'reg-b');

describe('the switcher', () => {
  it('draws nothing at all with no repository open', () => {
    expect(draw(NO_REPOS)).toBe('');
  });

  it('lists every open repository, and marks the selected one', () => {
    const html = draw(selectRepo(two(), 'reg-a'));
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="show ork"');
    expect(html).toContain('aria-label="show atc"');
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  });

  it('offers a close on every repository, the last one included', () => {
    // Closing the last repository is welcome, not a refusal: the reader has to
    // be able to put a window back to nothing.
    const one = opened(NO_REPOS, '/work/ork', 'reg-a');
    expect(draw(one)).toContain('aria-label="close ork"');
  });

  it('names the state of a repository that is not ready', () => {
    const failed = opened(NO_REPOS, '/work/ork', 'reg-a', {
      state: 'failed',
      reason: 'the graph will not load',
    });
    expect(draw(failed)).toContain('failed');
  });

  it('names an unavailable repository by its state, not by a code', () => {
    const step = openRepo(NO_REPOS, '/work/gone');
    const html = draw(refuseRepo(step.state, step.key, 'ORK_REPO_UNAVAILABLE', 'it moved'));
    expect(html).toContain('unavailable');
    expect(html).not.toContain('ORK_REPO_UNAVAILABLE');
  });

  it('names one owned elsewhere in words', () => {
    const step = openRepo(NO_REPOS, '/work/other');
    const html = draw(refuseRepo(step.state, step.key, 'ORK_REPO_OWNED_ELSEWHERE', 'another home'));
    expect(html).toContain('owned elsewhere');
  });

  it('marks an unknown count as unknown rather than as nothing to do', () => {
    const failed = opened(NO_REPOS, '/work/ork', 'reg-a', { state: 'failed', reason: 'boom' });
    // A repository whose count cannot be known must not read as a repository
    // with nothing waiting in it.
    expect(draw(failed)).toContain('>?<');
  });

  it('draws the count of a repository that has one', () => {
    expect(draw(countRepo(two(), 'reg-a', 3))).toContain('>3<');
  });

  it('sums the counts it knows, and says nothing is missing when nothing is', () => {
    const both = countRepo(countRepo(two(), 'reg-a', 3), 'reg-b', 2);
    expect(draw(both)).toContain('5 needs you');
    expect(draw(both)).not.toContain('5+');
  });

  it('labels the total partial while a count is unknown', () => {
    // "The UI labels a partial total rather than presenting it as complete"
    // (specification `01M21RJYQP`, decision 7).
    expect(draw(countRepo(two(), 'reg-a', 3))).toContain('3+ needs you');
  });

  it('offers Retry, and the reason, on a repository whose close failed', () => {
    const html = draw(closeFailed(two(), 'reg-a', 'a draft could not be saved'));
    expect(html).toContain('retry');
    expect(html).toContain('a draft could not be saved');
  });

  it('marks a repository holding unsaved text, from wherever the reader is', () => {
    const html = draw(selectRepo(two(), 'reg-b'), (registration) =>
      registration === 'reg-a' ? 'unsaved' : 'none',
    );
    expect(html).toContain('unsaved changes');
    expect(html).not.toContain('could not be saved');
  });

  it('marks a save error apart from unsaved text, in a repository nobody is looking at', () => {
    // "A save error in an inactive repository shows in the switcher and
    // survives navigation until explicit discard" (`01M21W87H9`). The reader
    // is in reg-b; the failure is in reg-a, and it is not the same news as
    // text that is merely on its way.
    const html = draw(selectRepo(two(), 'reg-b'), (registration) =>
      registration === 'reg-a' ? 'error' : 'none',
    );
    expect(html).toContain('could not be saved');
    expect(html).not.toContain('unsaved changes');
  });

  it('offers an Open beside the list', () => {
    expect(draw(two())).toContain('aria-label="open a repository"');
  });
});

describe('the settings entry (owner ruling D2)', () => {
  const withSettings = (repos: ReposState) =>
    renderToStaticMarkup(
      createElement(SwitcherView, { repos, mark: () => 'none' as const, onSelect: () => {}, onClose: () => {}, onOpen: () => {}, onSettings: () => {} }),
    );

  it('is reachable from the welcome page: a bar with only the settings button when nothing is open', () => {
    const out = withSettings(NO_REPOS);
    expect(out).toContain('aria-label="connection settings"');
    expect(out).not.toContain('role="tablist"');
  });

  it('sits beside open… when repositories are open, and is absent where no settings are wired', () => {
    expect(withSettings(two())).toMatch(/open…<\/button><button[^>]*aria-label="connection settings"/);
    expect(draw(two())).not.toContain('connection settings');
  });
});
