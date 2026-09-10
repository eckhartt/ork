import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openListOf, settledForStorage } from '../data/connection.js';
import {
  NO_REPOS,
  closedRepo,
  openRepo,
  refuseRepo,
  resolveRepo,
  selectRepo,
  type ReposState,
} from './repos.js';

/**
 * What this window stores about its open repositories, and when (`01M21W86W9`).
 *
 * The projection is a pure function of the open list, so it is tested by
 * calling it. The *ordering* around it — read the application state first,
 * read each repository's view before its entry resolves, let an explicit
 * launch target beat the stored selection — needs a router, a chassis and a
 * daemon to drive, and this app renders statically. So those claims are made
 * against the source, the same split `tabs/wiring.test.ts` already makes.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const CONNECTION = read('../data/connection.tsx');

/** An entry that has resolved to a registration. */
function opened(state: ReposState, path: string, registration: string): ReposState {
  const step = openRepo(state, path);
  return resolveRepo(step.state, step.key, {
    registration,
    path,
    name: registration,
    state: 'ready',
    reason: null,
  });
}

describe('the stored open list is the entries that have a registration', () => {
  it('tags each one and names the selection among them', () => {
    let repos = opened(NO_REPOS, '/work/a', 'reg-a');
    repos = opened(repos, '/work/b', 'reg-b');
    expect(openListOf(repos)).toEqual({
      open: [
        { kind: 'registration', id: 'reg-a' },
        { kind: 'registration', id: 'reg-b' },
      ],
      selected: { kind: 'registration', id: 'reg-b' },
    });
  });

  it('leaves out an Open the daemon has not answered', () => {
    // An open in flight is not a repository this machine has open, and storing
    // a path under a tag that means "registration" would store a reference to
    // nothing — which the daemon refuses, correctly.
    const repos = openRepo(opened(NO_REPOS, '/work/a', 'reg-a'), '/work/b').state;
    expect(openListOf(repos).open).toEqual([{ kind: 'registration', id: 'reg-a' }]);
  });

  it('follows the selection, so a switch is a write', () => {
    let repos = opened(NO_REPOS, '/work/a', 'reg-a');
    repos = opened(repos, '/work/b', 'reg-b');
    expect(openListOf(selectRepo(repos, 'reg-a')).selected).toEqual({
      kind: 'registration',
      id: 'reg-a',
    });
  });

  it('answers an empty list and no selection once the last one closes', () => {
    const repos = closedRepo(opened(NO_REPOS, '/work/a', 'reg-a'), 'reg-a');
    expect(openListOf(repos)).toEqual({ open: [], selected: null });
  });
});

describe('the list is only stored once it has settled', () => {
  it('waits while an Open is in flight', () => {
    const repos = openRepo(opened(NO_REPOS, '/work/a', 'reg-a'), '/work/b').state;
    expect(settledForStorage(repos)).toBe(false);
  });

  it('is settled when every entry has been answered, refusals included', () => {
    expect(settledForStorage(opened(NO_REPOS, '/work/a', 'reg-a'))).toBe(true);
    expect(settledForStorage(NO_REPOS)).toBe(true);
  });
});

describe('an explicit target that cannot be served errors where it is', () => {
  it('stays its own entry rather than pointing into another repository', () => {
    // "Explicit node routes apply only with an explicit verified repository
    // target; an invalid target displays an error without redirecting that
    // node into another repository" (decision 7). The refused Open keeps its
    // own entry, with its own state and reason, and the repository that was
    // already open is untouched — no selection moves onto it, and nothing of
    // the failed target's is attached to it.
    const open = opened(NO_REPOS, '/work/a', 'reg-a');
    const asked = openRepo(open, '/work/gone');
    const refused = refuseRepo(asked.state, asked.key, 'ORK_REPO_UNAVAILABLE', 'it moved');

    const failed = refused.open.find((repo) => repo.key === asked.key)!;
    expect(failed.state).toBe('unavailable');
    expect(failed.reason).toBe('it moved');
    expect(failed.registration).toBeNull();
    expect(refused.open.find((repo) => repo.key === 'reg-a')).toEqual(
      open.open.find((repo) => repo.key === 'reg-a'),
    );
    // And nothing about it is stored: an entry with no registration is not a
    // repository this machine has open.
    expect(openListOf(refused).open).toEqual([{ kind: 'registration', id: 'reg-a' }]);
    // The stored selection is not moved onto the repository that did open.
    expect(openListOf(refused).selected).toBeNull();
  });
});

describe('the order the connection restores in', () => {
  it('reads the application state first, and once per window', () => {
    // "On launch, read application state first, restore the repository list
    // and tab snapshots, then load the selected graph" (decision 7). Once per
    // window and not once per connection: a reconnect reopens what this window
    // holds now, not what it started from.
    expect(CONNECTION).toContain('if (!restoredRef.current) {');
    expect(CONNECTION).toContain('const stored = await readState();');
    expect(CONNECTION).toContain('if (stored !== null) restoreArrangement(stored);');
    expect(CONNECTION.indexOf('const stored = await readState();')).toBeLessThan(
      CONNECTION.indexOf('for (const entry of reposRef.current.open) {'),
    );
  });

  it('reads a repository’s view before its entry becomes ready', () => {
    // The tab store is seeded in a lazy initializer and the preference hook
    // reads in one too — both run while a component mounts, and a canvas
    // cannot mount until the entry resolves. So the read has to be before it.
    expect(CONNECTION).toContain('await readView(registration);');
    expect(CONNECTION.indexOf('await readView(registration);')).toBeLessThan(
      CONNECTION.indexOf('resolveRepo(state, key, {'),
    );
  });

  it('lets an explicit launch target beat the stored selection', () => {
    expect(CONNECTION).toContain('explicitRef.current = true;');
    expect(CONNECTION).toContain('if (explicitRef.current) return next;');
  });

  it('falls back to the stored selection, then the first entry, then welcome', () => {
    expect(CONNECTION).toContain('const selected = wanted ?? next.open[0]?.key ?? null;');
  });

  it('does not write the list back out straight after reading it', () => {
    expect(CONNECTION).toContain('storedListRef.current = JSON.stringify({');
  });

  it('stores an open, a close and a select without a debounce', () => {
    expect(CONNECTION).toContain('saveOpenList(list.open, list.selected);');
    expect(CONNECTION).toContain('if (!restoredRef.current || !settledForStorage(repos)) return;');
  });
});
