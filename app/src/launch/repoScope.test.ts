import { beforeEach, describe, expect, it } from 'vitest';
import { currentRepo, repoScopedKey, setCurrentRepo } from './repoScope.js';

/**
 * The scope every per-repo store key is built from.
 *
 * Small, and load-bearing: web storage is per origin, and this app is one
 * origin however many repos are open in it (decision `01M11DYFC3`). A key that
 * did not name its repo would be a key two repos take turns overwriting — one
 * window's pane state landing on another's, or one repo's answer surviving the
 * navigation into the next.
 */

describe('repoScopedKey', () => {
  it('names the repo the key belongs to', () => {
    expect(repoScopedKey('ork:terminal:open', '/work/ork')).toBe('ork:terminal:open:/work/ork');
  });

  it('keeps two repos apart', () => {
    expect(repoScopedKey('k', '/work/one')).not.toBe(repoScopedKey('k', '/work/two'));
  });

  it('is the bare key when there is no repo', () => {
    // The welcome page has no per-repo state to keep, and browser dev has one
    // repo — a suffix there would only be a suffix.
    expect(repoScopedKey('ork:terminal:open', null)).toBe('ork:terminal:open');
  });

  it('leaves the base alone, so an existing key is still recognisable', () => {
    expect(repoScopedKey('ork:terminal:open', '/work/ork').startsWith('ork:terminal:open')).toBe(
      true,
    );
  });
});

describe('currentRepo', () => {
  beforeEach(() => setCurrentRepo(null));

  it('is nothing until a repo is running', () => {
    expect(currentRepo()).toBeNull();
  });

  it('is whatever was last set', () => {
    setCurrentRepo('/work/ork');
    expect(currentRepo()).toBe('/work/ork');
  });

  it('goes back to nothing when the repo does', () => {
    // A failed switch takes the graph away, and the keys under it must stop
    // answering for a repo this window no longer has.
    setCurrentRepo('/work/ork');
    setCurrentRepo(null);
    expect(currentRepo()).toBeNull();
  });

  it('is readable synchronously, which is the whole reason it is a module value', () => {
    // The readers are lazy `useState` initializers: they run once, at mount,
    // and an answer that arrived a tick later would be an answer they never
    // see.
    setCurrentRepo('/work/ork');
    const readAtMount = ((): string | null => currentRepo())();
    expect(readAtMount).toBe('/work/ork');
  });
});
