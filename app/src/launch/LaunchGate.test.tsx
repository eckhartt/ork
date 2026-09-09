import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LaunchFrame } from './LaunchGate.js';
import { INITIAL_VIEW, type LaunchView } from './launchState.js';

/**
 * The gate's rendering half, as markup, without a DOM.
 *
 * The following half is gone with the chassis's launch state machine: where the
 * repository stands is derived from the connection now (`launchStateOf`, pinned
 * next door), and the gate reads it out of `useOrk` — so what is left here that
 * is worth its own test is what a view *looks* like.
 */

const GRAPH = 'the graph';

const frame = (view: LaunchView): string =>
  renderToStaticMarkup(
    createElement(LaunchFrame, { view, children: createElement('div', null, GRAPH) }),
  );

describe('LaunchFrame', () => {
  it('draws nothing until the chassis has answered', () => {
    expect(frame(INITIAL_VIEW)).toBe('');
  });

  it('draws the graph and nothing else for running', () => {
    const html = frame({ surface: 'graph', failure: null, opening: null });
    expect(html).toContain(GRAPH);
    expect(html).not.toContain('recent repos');
  });

  it('draws the welcome page instead of the graph otherwise', () => {
    const html = frame({ surface: 'welcome', failure: null, opening: null });
    expect(html).toContain('recent repos');
    expect(html).not.toContain(GRAPH);
  });

  it('names the repo being opened over what was already there', () => {
    for (const surface of ['welcome', 'graph'] as const) {
      const html = frame({ surface, failure: null, opening: '/work/other' });
      expect(html).toContain('Opening other…');
      expect(html).toContain('/work/other');
      expect(html).toContain(surface === 'graph' ? GRAPH : 'recent repos');
    }
  });
});
