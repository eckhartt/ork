import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OrkProvider } from '../data/connection.js';
import { ROOT } from '../data/graph.js';
import { DEFAULT_PRESENTATION } from '@ork/core/types';
import { toSnapshot } from './persist.js';
import { noteRestoredView, resetArrangement } from '../state/arrangement.js';
import { setCurrentRepo } from '../launch/repoScope.js';
import { TabStrip, ROOT_TAB_TITLE } from './TabStrip.js';
import { clearTabStores } from './registry.js';
import { TabsProvider } from './useTabs.js';
import { goTo, initialTabs, openTab, type CanvasLocation, type TabsState } from './tabs.js';

/**
 * The strip, mounted.
 *
 * What it is CALLED is `labels.ts` and what a click DOES is `tabs.ts`, both
 * tested by calling them. What is left — that the row draws one control per
 * tab, that the last tab is drawn without a way to close it, and that the `+`
 * is there at all — needs a render, and this app's renders are static: no
 * effects run, so nothing here can click anything. These are claims about what
 * comes out of the first paint.
 *
 * The tab list is planted as this registration's RESTORED view rather than
 * pushed into the store, because that is the only door into a provider that
 * seeds itself — and it makes this a test of the restore path too.
 */

const at = (focus: string): CanvasLocation => ({ focus, sel: null, mode: null });

/** The registration this window's one repository is scoped to. */
const REGISTRATION = 'reg-strip';

/** What the connection would have read out of local state before mounting. */
function plant(state: TabsState | null) {
  resetArrangement();
  setCurrentRepo(REGISTRATION);
  if (state === null) return;
  noteRestoredView({
    registration: REGISTRATION,
    tabs: toSnapshot(state),
    presentation: DEFAULT_PRESENTATION,
    refusal: null,
  });
}

// One tab store per registration, held outside React and outliving every
// render — which is the whole point of it, and which means a case that plants
// a different list has to start from an empty registry rather than from
// whatever the case before it left behind.
beforeEach(() => clearTabStores());

afterEach(() => {
  setCurrentRepo(null);
  resetArrangement();
});

const strip = (seed: CanvasLocation = at(ROOT)) =>
  renderToStaticMarkup(
    createElement(
      OrkProvider,
      null,
      createElement(TabsProvider, { at: seed, children: createElement(TabStrip) }),
    ),
  );

/** Three tabs on three different nodes, the third on screen. */
function three(): TabsState {
  let state = initialTabs(at('01aaaaaaaa11'));
  state = openTab(state);
  state = goTo(state, at('01bbbbbbbb22'));
  state = openTab(state);
  state = goTo(state, at('01cccccccc33'));
  return state;
}

describe('one tab', () => {
  it('offers a way to open another', () => {
    plant(null);
    expect(strip()).toContain('aria-label="new tab"');
  });

  it('is drawn without a way to close it', () => {
    // The last tab cannot close — `closeTab` refuses it, and the strip does
    // not draw a control that would only ever be refused.
    plant(null);
    expect(strip()).not.toContain('aria-label="close');
  });

  it('calls the whole graph by the rail’s word for it', () => {
    plant(null);
    expect(strip()).toContain(ROOT_TAB_TITLE);
  });
});

describe('a restored tab list', () => {
  it('comes back as a row of tabs', () => {
    plant(three());
    const html = strip();
    expect(html.match(/role="tab"/g)).toHaveLength(3);
  });

  it('draws a close control on each of them', () => {
    plant(three());
    expect(strip().match(/aria-label="close /g)).toHaveLength(3);
  });

  it('marks exactly one as the tab on screen', () => {
    plant(three());
    const html = strip();
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html.match(/aria-selected="false"/g)).toHaveLength(2);
  });

  it('names each tab by its focus while the snapshot is still empty', () => {
    // No broadcast has landed in a static render, so every title falls back to
    // the short id — which is what a person would use to go and look it up.
    plant(three());
    const html = strip();
    expect(html).toContain('01aaaaaa');
    expect(html).toContain('01bbbbbb');
    expect(html).toContain('01cccccc');
  });
});
