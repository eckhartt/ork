import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LaunchFrame, LaunchGate, watchLaunchState } from './LaunchGate.js';
import { INITIAL_VIEW, type LaunchState, type LaunchView } from './launchState.js';

/**
 * The gate, from both sides: following the chassis without one, and rendering
 * a view as markup without a DOM.
 */

const RUNNING: LaunchState = {
  state: 'running',
  path: '/work/ork',
  endpoint: { port: 4321, token: 'tok' },
};

const NO_REPO: LaunchState = { state: 'noRepo' };

/** Past every pending microtask and timer callback due now. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A chassis whose read and whose transitions are driven by hand. */
function fakeChassis(read: () => Promise<LaunchState>) {
  const seen: LaunchState[] = [];
  let push: ((state: LaunchState) => void) | null = null;
  let listening = false;
  return {
    seen,
    listening: () => listening,
    push: (state: LaunchState) => push?.(state),
    hooks: {
      read,
      listen: async (onState: (state: LaunchState) => void) => {
        push = onState;
        listening = true;
        return () => {
          listening = false;
        };
      },
      onState: (state: LaunchState) => seen.push(state),
    },
  };
}

describe('watchLaunchState', () => {
  it('applies where the chassis stands at mount', async () => {
    const chassis = fakeChassis(async () => RUNNING);
    const dispose = watchLaunchState(chassis.hooks);
    await settle();

    expect(chassis.seen).toEqual([RUNNING]);
    dispose();
  });

  it('applies every transition the chassis pushes', async () => {
    const chassis = fakeChassis(async () => NO_REPO);
    const dispose = watchLaunchState(chassis.hooks);
    await settle();

    chassis.push({ state: 'opening', path: '/work/ork' });
    chassis.push(RUNNING);
    expect(chassis.seen).toEqual([NO_REPO, { state: 'opening', path: '/work/ork' }, RUNNING]);
    dispose();
  });

  it('drops the read when a transition has already landed', async () => {
    // The read is taken before the transition and answers after it: applying
    // it would walk the page back to a state the chassis has left.
    let answer!: (state: LaunchState) => void;
    const chassis = fakeChassis(() => new Promise<LaunchState>((resolve) => (answer = resolve)));
    const dispose = watchLaunchState(chassis.hooks);
    await settle();

    chassis.push(RUNNING);
    answer(NO_REPO);
    await settle();

    expect(chassis.seen).toEqual([RUNNING]);
    dispose();
  });

  it('stops listening when disposed', async () => {
    const chassis = fakeChassis(async () => NO_REPO);
    const dispose = watchLaunchState(chassis.hooks);
    await settle();
    expect(chassis.listening()).toBe(true);

    dispose();
    expect(chassis.listening()).toBe(false);
    chassis.push(RUNNING);
    expect(chassis.seen).toEqual([NO_REPO]);
  });

  it('stops the listener that arrives after disposal', async () => {
    // StrictMode's first mount is disposed while `listen` is still in flight,
    // and a listener nobody holds would go on driving an unmounted tree.
    const chassis = fakeChassis(async () => NO_REPO);
    const dispose = watchLaunchState(chassis.hooks);
    dispose();
    await settle();

    expect(chassis.listening()).toBe(false);
    chassis.push(RUNNING);
    expect(chassis.seen).toEqual([]);
  });

  it('falls back to noRepo when the chassis cannot be asked', async () => {
    const chassis = fakeChassis(async () => {
      throw new Error('no such command');
    });
    const dispose = watchLaunchState(chassis.hooks);
    await settle();

    expect(chassis.seen).toEqual([NO_REPO]);
    dispose();
  });
});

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

describe('LaunchGate', () => {
  afterEach(() => vi.unstubAllGlobals());

  const gate = () =>
    renderToStaticMarkup(createElement(LaunchGate, null, createElement('div', null, GRAPH)));

  it('stands aside in browser dev, where there is no chassis', () => {
    // ?port&token or Vite env: the graph mounts exactly as it did before the
    // gate existed, and discovery answers for itself.
    vi.stubGlobal('window', {});
    expect(gate()).toContain(GRAPH);
  });

  it('holds the graph back until the chassis says it is running', () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    expect(gate()).not.toContain(GRAPH);
  });
});
