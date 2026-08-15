import { describe, expect, it } from 'vitest';
import { ROOT } from '../data/graph.js';
import { canvasNavigation, canvasSearch, validateCanvasSearch } from './canvasSearch.js';

/**
 * The canvas route's URL, and the navigations that write it.
 *
 * The reason subtree mode is here at all is the bug it caused while it was
 * React state: focusing a node from the root turned the mode on and *then*
 * navigated, and for the commits in between the page was rendered with the
 * mode on at the root — the one combination that cannot be — so the effect
 * guarding that invariant turned the mode back off mid-transition. The node
 * got framed and never rooted, every time, from the root. So the test that
 * matters most below is the boring one: focus and mode come out of a single
 * navigation.
 */

describe('validateCanvasSearch', () => {
  it('reads both params off a URL', () => {
    expect(validateCanvasSearch({ sel: 'node-a', mode: 'subtree' })).toEqual({
      sel: 'node-a',
      mode: 'subtree',
    });
  });

  it('is empty for a bare URL', () => {
    expect(validateCanvasSearch({})).toEqual({});
  });

  it('drops a mode it does not know', () => {
    // These come off a hash anyone can type. An unrecognised mode means "draw
    // it the ordinary way", which is the one answer that is never wrong.
    for (const mode of ['', 'sub-tree', 'SUBTREE', 'true', 1, true, null, {}, ['subtree']]) {
      expect(validateCanvasSearch({ mode })).toEqual({});
    }
  });

  it('drops a selection that is not a string, and an empty one', () => {
    for (const sel of ['', 42, null, undefined, {}, ['node-a']]) {
      expect(validateCanvasSearch({ sel })).toEqual({});
    }
  });

  it('keeps each param independently of the other', () => {
    expect(validateCanvasSearch({ sel: 'node-a' })).toEqual({ sel: 'node-a' });
    expect(validateCanvasSearch({ mode: 'subtree' })).toEqual({ mode: 'subtree' });
    expect(validateCanvasSearch({ sel: 7, mode: 'subtree' })).toEqual({ mode: 'subtree' });
  });

  it('ignores anything else on the URL', () => {
    expect(validateCanvasSearch({ sel: 'node-a', zoom: '3', tab: 'body' })).toEqual({
      sel: 'node-a',
    });
  });
});

describe('canvasSearch', () => {
  it('leaves a key out rather than writing it empty', () => {
    // `?sel=&mode=` is noise in the address bar, and the router treats a
    // missing key and an empty one as different searches.
    expect(canvasSearch(null, null)).toEqual({});
    expect(canvasSearch('', null)).toEqual({});
    expect(canvasSearch(undefined, undefined)).toEqual({});
  });

  it('round-trips through validation', () => {
    const written = canvasSearch('node-a', 'subtree');
    expect(validateCanvasSearch({ ...written })).toEqual(written);
  });
});

describe('canvasNavigation', () => {
  it('carries the focus and the mode in ONE navigation', () => {
    // The whole of the fix: there is no way to spell "become a subtree" that
    // is not also "focus this node", so nothing can observe the half-applied
    // state in between.
    expect(canvasNavigation('node-a', { mode: 'subtree' })).toEqual({
      to: '/n/$nodeId',
      params: { nodeId: 'node-a' },
      search: { mode: 'subtree' },
    });
  });

  it('carries the selection too, for the moves that keep one', () => {
    expect(canvasNavigation('node-a', { sel: 'node-b', mode: 'subtree' })).toEqual({
      to: '/n/$nodeId',
      params: { nodeId: 'node-a' },
      search: { sel: 'node-b', mode: 'subtree' },
    });
  });

  it('drops the mode when it is not asked for', () => {
    // Leaving the subtree is one navigation as well — same focus, no mode.
    expect(canvasNavigation('node-a', { sel: 'node-b', mode: null })).toEqual({
      to: '/n/$nodeId',
      params: { nodeId: 'node-a' },
      search: { sel: 'node-b' },
    });
  });

  it('goes home with nothing attached', () => {
    // Why the root can never be in subtree mode: the invariant is structural,
    // enforced by the link rather than by an effect watching for the
    // combination and undoing it.
    expect(canvasNavigation(ROOT)).toEqual({
      to: '/n/$nodeId',
      params: { nodeId: ROOT },
      search: {},
    });
  });
});
