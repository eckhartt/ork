import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RecentsList, RemoveFromRecents } from './Recents.js';
import type { RecentRepo } from './recentRepos.js';

/**
 * The list as actual markup, no DOM required — the same way the rest of the
 * pre-graph surface is pinned next door. What matters is the order the chassis
 * gave, which row Return will act on, and that a repo whose path is gone reads
 * as gone and offers the one thing left to do with it.
 */

const repo = (path: string, missing = false): RecentRepo => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  lastOpened: '2026-08-14T09:00:00Z',
  missing,
});

const list = (repos: RecentRepo[], selected = 0): string =>
  renderToStaticMarkup(
    createElement(RecentsList, { repos, selected, onOpen: () => {}, onRemove: () => {} }),
  );

describe('RecentsList', () => {
  it('says the list is empty rather than drawing nothing', () => {
    expect(list([])).toContain('No repos here yet');
  });

  it('draws every repo in the order it was given, by name and by path', () => {
    const html = list([repo('/work/ork'), repo('/work/other')]);
    expect(html).toContain('ork');
    expect(html).toContain('/work/other');
    expect(html.indexOf('/work/ork')).toBeLessThan(html.indexOf('/work/other'));
  });

  it('highlights exactly the preselected entry, which is the newest', () => {
    const html = list([repo('/work/newest'), repo('/work/older')]);
    const marks = html.match(/aria-current="true"/g) ?? [];
    expect(marks).toHaveLength(1);
    expect(html.indexOf('aria-current="true"')).toBeLessThan(html.indexOf('/work/older'));
  });

  it('highlights whichever entry the selection has moved to', () => {
    const html = list([repo('/work/newest'), repo('/work/older')], 1);
    expect(html.indexOf('/work/newest')).toBeLessThan(html.indexOf('aria-current="true"'));
  });

  it('says how the keyboard works, since nothing else on the page does', () => {
    expect(list([repo('/work/ork')])).toContain('Return opens');
    expect(list([])).not.toContain('Return opens');
  });

  it('refuses to open a repo whose path is gone, and offers to remove it', () => {
    const html = list([repo('/work/vanished', true)]);
    expect(html).toContain('disabled');
    expect(html).toContain('>gone</span>');
    expect(html).toContain('Remove');
    expect(html).toContain('/work/vanished is not there any more');
  });

  it('offers no removal for a repo that is still there', () => {
    const html = list([repo('/work/ork')]);
    expect(html).not.toContain('disabled');
    expect(html).not.toContain('Remove');
  });
});

const removal = (repos: RecentRepo[], path: string): string =>
  renderToStaticMarkup(createElement(RemoveFromRecents, { repos, path, onRemove: () => {} }));

describe('RemoveFromRecents', () => {
  it('offers to drop the repo whose open just failed', () => {
    expect(removal([repo('/work/ork')], '/work/ork')).toContain('Remove from recents');
  });

  it('offers nothing for a repo that was never on the list', () => {
    expect(removal([repo('/work/ork')], '/work/elsewhere')).toBe('');
    expect(removal([], '/work/ork')).toBe('');
  });
});
