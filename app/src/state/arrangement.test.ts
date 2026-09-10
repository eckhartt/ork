import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES, DEFAULT_PRESENTATION, SNAPSHOT_VERSION } from '@ork/core/types';
import type { ApplicationState, TabSnapshot } from '@ork/core/types';
import {
  flushRepository,
  noteRestoredState,
  noteRestoredView,
  readState,
  readView,
  repositoryKeys,
  resetArrangement,
  restoredPreferences,
  restoredPresentation,
  restoredState,
  restoredView,
  savePreferences,
  saveOpenList,
  savePresentation,
  saveTabs,
  setArrangementTransport,
  type ArrangementRpc,
} from './arrangement.js';
import { IMMEDIATE, SAVE_DEBOUNCE_MS, hasPending, resetSaves } from './saves.js';

/**
 * The window's durable arrangement, without a daemon (`01M21W86W9`).
 *
 * What is pinned here is the *shape of what goes out*: a preference patch
 * names fields and never a whole document, a toggle does not wait and a drag
 * does, and a repository's keys are its own so a close flushes exactly them.
 */

interface Call {
  registration: string | null;
  op: string;
  args: unknown[];
}

let calls: Call[];
let answer: (call: Call) => unknown;

const transport: ArrangementRpc = (<T,>(
  registration: string | null,
  op: string,
  args: unknown[] = [],
): Promise<T> => {
  const call = { registration, op, args };
  calls.push(call);
  try {
    return Promise.resolve(answer(call) as T);
  } catch (err) {
    return Promise.reject(err as Error);
  }
}) as ArrangementRpc;

const snapshot = (id: string): TabSnapshot => ({
  v: SNAPSHOT_VERSION,
  tabs: [
    {
      id,
      focus: 'ROOT',
      sel: null,
      mode: null,
      viewport: null,
      filter: {
        statuses: [],
        types: [],
        needsMe: false,
        frontier: false,
        touchedWithin: null,
        text: '',
        neighbourhood: null,
      },
    },
  ],
  activeId: id,
  mru: [],
});

beforeEach(() => {
  vi.useFakeTimers();
  resetSaves();
  resetArrangement();
  calls = [];
  answer = () => undefined;
  setArrangementTransport(transport);
});

afterEach(() => {
  resetSaves();
  resetArrangement();
  vi.useRealTimers();
});

describe('what was restored is here before anything draws', () => {
  it('reads the application state and remembers it synchronously afterwards', async () => {
    const stored: ApplicationState = {
      open: [
        {
          kind: 'registration',
          id: 'reg-a',
          checkout: '/work/a',
          displayName: 'a',
          availability: 'available',
        },
      ],
      selected: { kind: 'registration', id: 'reg-a' },
      preferences: { ...DEFAULT_PREFERENCES, panelWidth: 500 },
      globalSeedCompleted: false,
    };
    answer = () => stored;
    expect(restoredState()).toBeNull();
    // Before the read: the defaults, and `restoredState() === null` is what
    // tells a hook it may not write yet.
    expect(restoredPreferences()).toEqual(DEFAULT_PREFERENCES);

    await readState();
    expect(restoredState()).toEqual(stored);
    expect(restoredPreferences().panelWidth).toBe(500);
  });

  it('reads a repository view and remembers it under its registration', async () => {
    answer = () => ({
      registration: 'reg-a',
      tabs: snapshot('t1'),
      presentation: { ...DEFAULT_PRESENTATION, viewMode: 'tree' },
      refusal: null,
    });
    await readView('reg-a');
    expect(restoredView('reg-a')!.tabs!.activeId).toBe('t1');
    expect(restoredPresentation('reg-a').viewMode).toBe('tree');
    // A repository nothing has read yet gets the defaults, never another
    // repository's.
    expect(restoredPresentation('reg-b')).toEqual(DEFAULT_PRESENTATION);
  });

  it('opens with defaults when the read fails, and writes nothing over the row', async () => {
    answer = () => {
      throw new Error('the ork service refused it');
    };
    expect(await readView('reg-a')).toBeNull();
    expect(restoredView('reg-a')).toBeNull();
    expect(calls.map((c) => c.op)).toEqual(['view.read']);
  });
});

describe('a preference patch names fields', () => {
  it('sends only the field that moved', async () => {
    noteRestoredState({
      open: [],
      selected: null,
      preferences: DEFAULT_PREFERENCES,
      globalSeedCompleted: false,
    });
    savePreferences({ railMode: 'collapsed' }, false);
    await vi.advanceTimersByTimeAsync(IMMEDIATE);
    expect(calls[0]!.args[0]).toEqual({ preferences: { railMode: 'collapsed' } });
    // Global: no registration, so no handle rides along and the daemon does not
    // reject the request for carrying one.
    expect(calls[0]!.registration).toBeNull();
  });

  it('merges into a patch that has not gone out yet rather than replacing it', async () => {
    noteRestoredState({
      open: [],
      selected: null,
      preferences: DEFAULT_PREFERENCES,
      globalSeedCompleted: false,
    });
    savePreferences({ terminalWidth: 720 }, true);
    savePreferences({ panelWidth: 500 }, true);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0]).toEqual({ preferences: { terminalWidth: 720, panelWidth: 500 } });
  });

  it('keeps the cache in step, so a canvas remounted by a switch opens on it', async () => {
    noteRestoredState({
      open: [],
      selected: null,
      preferences: DEFAULT_PREFERENCES,
      globalSeedCompleted: false,
    });
    savePreferences({ terminalWidth: 815 }, true);
    expect(restoredPreferences().terminalWidth).toBe(815);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
  });

  it('waits for a drag and not for a toggle', async () => {
    noteRestoredState({
      open: [],
      selected: null,
      preferences: DEFAULT_PREFERENCES,
      globalSeedCompleted: false,
    });
    savePreferences({ panelWidth: 500 }, true);
    savePreferences({ activityOpen: true }, false);
    await vi.advanceTimersByTimeAsync(0);
    // The toggle went; the drag is still waiting under the same key, merged.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0]).toEqual({
      preferences: { panelWidth: 500, activityOpen: true },
    });
  });
});

describe('the open list and the selection travel together', () => {
  it('sends both in one patch, without waiting', async () => {
    saveOpenList(
      [
        { kind: 'registration', id: 'reg-a' },
        { kind: 'registration', id: 'reg-b' },
      ],
      { kind: 'registration', id: 'reg-b' },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0]!.op).toBe('state.patch');
    expect(calls[0]!.args[0]).toEqual({
      open: [
        { kind: 'registration', id: 'reg-a' },
        { kind: 'registration', id: 'reg-b' },
      ],
      selected: { kind: 'registration', id: 'reg-b' },
    });
  });
});

describe('a repository owns its own keys', () => {
  it('sends tabs and presentation against that registration’s handle', async () => {
    saveTabs('reg-a', snapshot('t1'));
    savePresentation('reg-a', { viewMode: 'tree' });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(calls.every((c) => c.registration === 'reg-a')).toBe(true);
    expect(calls.map((c) => c.op).sort()).toEqual(['view.write', 'view.write']);
  });

  it('flushes exactly that repository on a close, and answers whether it landed', async () => {
    saveTabs('reg-a', snapshot('t1'));
    saveTabs('reg-b', snapshot('t2'));
    expect(await flushRepository('reg-a')).toBe(true);
    expect(hasPending(repositoryKeys('reg-a'))).toBe(false);
    // The other repository is untouched: a close is one repository.
    expect(hasPending(repositoryKeys('reg-b'))).toBe(true);
  });

  it('answers false when the flush would not land, which is what refuses a close', async () => {
    answer = () => {
      throw new Error('the ork service refused it');
    };
    saveTabs('reg-a', snapshot('t1'));
    expect(await flushRepository('reg-a')).toBe(false);
    expect(hasPending(repositoryKeys('reg-a'))).toBe(true);
  });
});

describe('a save made while the socket is down', () => {
  it('stays pending rather than being lost', async () => {
    setArrangementTransport(null);
    saveTabs('reg-a', snapshot('t1'));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(hasPending(repositoryKeys('reg-a'))).toBe(true);
    // And it goes out when there is somewhere to send it.
    setArrangementTransport(transport);
    expect(await flushRepository('reg-a')).toBe(true);
  });
});

describe('the restored view cache follows a presentation edit', () => {
  it('keeps the tabs it already held', async () => {
    noteRestoredView({
      registration: 'reg-a',
      tabs: snapshot('t1'),
      presentation: DEFAULT_PRESENTATION,
      refusal: null,
    });
    savePresentation('reg-a', { showArchived: true });
    expect(restoredView('reg-a')!.tabs!.activeId).toBe('t1');
    expect(restoredPresentation('reg-a').showArchived).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
  });
});
