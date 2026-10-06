import { describe, expect, it } from 'vitest';
import type { ApplicationState, OpenEntry } from '@ork/core/types';
import type { RouteAnswer } from '../remote/bridge.js';
import { remoteKey } from '../remote/keys.js';
import type { RemoteGraphEntry } from '../remote/plane.js';
import { selectedRepo } from '../repos/repos.js';
import { DirectWindow, NOT_ASSOCIATED } from './directWindow.js';

/**
 * A direct window's graph list (`01M44WRMWZ`): read before written, graphs
 * opened only by explicit profile or association, refusals kept with their
 * reason, explicit targets over stored selection, view and drafts before
 * ready, and drafts reconciled when a graph is live again.
 */

const SVC = 'svc_0123456789abcdef';
const G1 = '01J00000000000000000000001';
const G2 = '01J00000000000000000000002';
const K1 = remoteKey({ serviceId: SVC, graphId: G1 });
const K2 = remoteKey({ serviceId: SVC, graphId: G2 });

function state(open: string[], selected: string | null): ApplicationState {
  return {
    open: open.map((id) => ({ kind: 'registration', id, checkout: '', displayName: id, availability: 'available' })),
    selected: selected === null ? null : { kind: 'registration', id: selected },
    preferences: {} as never,
    globalSeedCompleted: false,
  } as ApplicationState;
}

function setup(opts: {
  stored?: ApplicationState | Error;
  routes?: Record<string, RouteAnswer | Error>;
  profiles?: Array<{ profileId: string; serviceId: string }>;
  failView?: string;
  failDrafts?: string;
} = {}) {
  const log: string[] = [];
  const saved: Array<{ open: OpenEntry[]; selected: OpenEntry | null }> = [];
  const entries = new Map<string, RemoteGraphEntry>();
  const planeListeners = new Set<() => void>();
  let readFails = opts.stored instanceof Error ? 1 : 0;
  const plane = {
    open: (ref: { profileId: string; serviceId: string; graphId: string }, checkout: string | null, name: string) => {
      const key = remoteKey(ref);
      log.push(`plane.open ${key} via ${ref.profileId}`);
      entries.set(key, { key, ref, checkout, name, incarnation: 1, snapshot: null, info: null, generation: null, revision: null, availability: 'loading', reason: null, code: null });
      return key;
    },
    close: (key: string) => {
      log.push(`plane.close ${key}`);
      entries.delete(key);
    },
    entry: (key: string) => entries.get(key),
    all: () => [...entries.values()],
    subscribe: (l: () => void) => {
      planeListeners.add(l);
      return () => planeListeners.delete(l);
    },
    bridge: {
      route: async ({ checkout }: { checkout: string }) => {
        log.push(`route ${checkout}`);
        const answer = opts.routes?.[checkout] ?? { kind: 'local' };
        if (answer instanceof Error) throw answer;
        return answer;
      },
      profiles: async () => ({ profiles: opts.profiles ?? [{ profileId: 'htpc', serviceId: SVC }] }),
    },
  };
  const window = new DirectWindow({
    plane,
    readStateStrict: async () => {
      log.push('readState');
      if (readFails > 0) {
        readFails -= 1;
        throw new Error('lock held elsewhere');
      }
      return opts.stored instanceof Error || opts.stored === undefined ? state([], null) : opts.stored;
    },
    readView: async (key) => {
      log.push(`readView ${key}`);
      if (key === opts.failView) throw Object.assign(new Error('view unreadable'), { code: 'ORK_DEVICE_STATE_INVALID' });
    },
    saveOpenList: (open, selected) => saved.push({ open, selected }),
    loadDrafts: async (key) => {
      log.push(`loadDrafts ${key}`);
      if (key === opts.failDrafts) throw Object.assign(new Error('draft unreadable'), { code: 'ORK_DEVICE_STATE_INVALID' });
    },
    reconcileDrafts: async (key) => {
      log.push(`reconcile ${key}`);
    },
  });
  const become = (key: string, availability: RemoteGraphEntry['availability']) => {
    entries.get(key)!.availability = availability;
    for (const l of planeListeners) l();
  };
  const goLive = (key: string) => become(key, 'live');
  return { window, log, saved, entries, goLive, become };
}

describe('restore', () => {
  it('reads first and stores nothing before; a failed read can be retried and only then writes', async () => {
    const t = setup({ stored: new Error('x') });
    await expect(t.window.restore()).rejects.toThrow(/could not be read from this device \(lock held elsewhere\)/);
    expect(t.window.isRestored).toBe(false);
    await t.window.applyTarget({ path: '/work/a', source: 'user', failure: null }); // held until the read
    expect(t.saved).toEqual([]);
    expect(t.log).not.toContain('route /work/a');
    await t.window.restore();
    expect(t.window.isRestored).toBe(true);
    expect(t.log).toContain('route /work/a');
  });

  it('reopens stored graphs through the profile naming their service, and selects the stored one', async () => {
    const t = setup({ stored: state([K1, K2], K2) });
    await t.window.restore();
    expect(t.log).toEqual(expect.arrayContaining([`plane.open ${K1} via htpc`, `plane.open ${K2} via htpc`]));
    // The view, then the plane, then the drafts — before the entry is ready.
    const order = t.log.filter((l) => l.endsWith(K1) || l.includes(`${K1} via`));
    expect(order).toEqual([`readView ${K1}`, `plane.open ${K1} via htpc`, `loadDrafts ${K1}`]);
    expect(selectedRepo(t.window.repos)?.registration).toBe(K2);
    expect(t.window.repos.open.map((r) => r.state)).toEqual(['ready', 'ready']);
    // The list it read is not written straight back.
    expect(t.saved).toEqual([]);
  });

  it('keeps a stored graph no profile names — or two do — with the reason, and opens nothing', async () => {
    const none = setup({ stored: state([K1], null), profiles: [] });
    await none.window.restore();
    expect(none.window.repos.open[0]).toMatchObject({ code: NOT_ASSOCIATED, reason: expect.stringMatching(/no profile on this device names service/) });
    expect(none.log.some((l) => l.startsWith('plane.open'))).toBe(false);
    const two = setup({ stored: state([K1], null), profiles: [{ profileId: 'a', serviceId: SVC }, { profileId: 'b', serviceId: SVC }] });
    await two.window.restore();
    expect(two.window.repos.open[0]).toMatchObject({ code: 'ORK_REMOTE_AMBIGUOUS' });
  });

  it('an explicit target beats the stored selection', async () => {
    const t = setup({
      stored: state([K1], K1),
      routes: { '/work/b': { kind: 'remote', profileId: 'htpc', serviceId: SVC, graphId: G2, origin: 'https://x', checkout: '/work/b' } },
    });
    await t.window.applyTarget({ path: '/work/b', source: 'boot', failure: null });
    await t.window.restore();
    expect(selectedRepo(t.window.repos)?.registration).toBe(K2);
    expect(t.saved.at(-1)).toEqual({
      open: [{ kind: 'registration', id: K1 }, { kind: 'registration', id: K2 }],
      selected: { kind: 'registration', id: K2 },
    });
  });
});

describe('opening checkouts', () => {
  it('an unassociated checkout is refused with the way forward; nothing local starts', async () => {
    const t = setup();
    await t.window.restore();
    await t.window.openCheckout('/work/plain');
    expect(t.window.repos.open[0]).toMatchObject({ code: NOT_ASSOCIATED, reason: expect.stringMatching(/ork remote associate.*Nothing was started locally/s) });
    expect(t.log.some((l) => l.startsWith('plane.open'))).toBe(false);
    expect(t.saved).toEqual([]); // a refusal is not a graph on this device: nothing new to store
  });

  it('routing that cannot be read refuses, failing closed', async () => {
    const t = setup({ routes: { '/work/a': Object.assign(new Error('association record unreadable'), { code: 'ORK_DEVICE_STATE_INVALID' }) } });
    await t.window.restore();
    await t.window.openCheckout('/work/a');
    expect(t.window.repos.open[0]).toMatchObject({ code: 'ORK_DEVICE_STATE_INVALID' });
  });

  it('an associated checkout opens its graph, keyed by service and graph, and is stored', async () => {
    const t = setup({ routes: { '/work/a': { kind: 'remote', profileId: 'htpc', serviceId: SVC, graphId: G1, origin: 'https://x', checkout: '/work/a' } } });
    await t.window.restore();
    await t.window.openCheckout('/work/a');
    expect(t.window.repos.open[0]).toMatchObject({ key: K1, registration: K1, path: '/work/a', name: 'a', state: 'ready' });
    expect(t.saved.at(-1)).toEqual({ open: [{ kind: 'registration', id: K1 }], selected: { kind: 'registration', id: K1 } });
    // Opening it again selects it; nothing is opened twice.
    await t.window.openCheckout('/work/a');
    expect(t.log.filter((l) => l.startsWith('plane.open'))).toHaveLength(1);
  });

  it('a view or a draft record that cannot be read refuses the graph rather than showing defaults', async () => {
    const routes = { '/work/a': { kind: 'remote', profileId: 'htpc', serviceId: SVC, graphId: G1, origin: 'https://x', checkout: '/work/a' } as RouteAnswer };
    const view = setup({ routes, failView: K1 });
    await view.window.restore();
    await view.window.openCheckout('/work/a');
    expect(view.window.repos.open[0]).toMatchObject({ code: 'ORK_DEVICE_STATE_INVALID', state: 'error' });
    expect(view.log.some((l) => l.startsWith('plane.open'))).toBe(false);
    const drafts = setup({ routes, failDrafts: K1 });
    await drafts.window.restore();
    await drafts.window.openCheckout('/work/a');
    expect(drafts.window.repos.open[0]).toMatchObject({ code: 'ORK_DEVICE_STATE_INVALID', reason: expect.stringMatching(/drafts for the graph could not be read/) });
    expect(drafts.log).toContain(`plane.close ${K1}`);
  });
});

describe('while open', () => {
  it('reconciles a graph’s drafts each time it comes back live, and closing stores the list', async () => {
    const t = setup({ stored: state([K1, K2], K1) });
    await t.window.restore();
    t.goLive(K1);
    expect(t.log.filter((l) => l === `reconcile ${K1}`)).toHaveLength(1);
    t.goLive(K1); // still live: nothing new
    expect(t.log.filter((l) => l === `reconcile ${K1}`)).toHaveLength(1);
    t.become(K1, 'stale');
    t.goLive(K1);
    expect(t.log.filter((l) => l === `reconcile ${K1}`)).toHaveLength(2);
    t.window.close(K1);
    expect(t.log).toContain(`plane.close ${K1}`);
    expect(t.saved.at(-1)).toEqual({ open: [{ kind: 'registration', id: K2 }], selected: { kind: 'registration', id: K2 } });
  });
});

describe('a graph by identity: a local zoom target, and its checkout (01M44WRW8H)', () => {
  function withAssociations(associations: Array<{ checkout: string; profileId: string; serviceId: string; graphId: string }> | Error, profiles?: Array<{ profileId: string; serviceId: string }>) {
    const t = setup(profiles === undefined ? {} : { profiles });
    const bridge = (t.window as unknown as { deps: { plane: { bridge: Record<string, unknown> } } }).deps.plane.bridge;
    bridge.settings = async () => {
      t.log.push('settings');
      if (associations instanceof Error) throw associations;
      return { associations };
    };
    return t;
  }

  it('opens by key through the one profile for its service, with the one associated checkout', async () => {
    const t = withAssociations([{ checkout: '/work/plans', profileId: 'htpc', serviceId: SVC, graphId: G1 }]);
    await t.window.restore();
    await t.window.openKey(K1);
    expect(t.log).toContain(`plane.open ${K1} via htpc`);
    expect(t.entries.get(K1)!.checkout).toBe('/work/plans');
    expect(t.window.repos.open.find((r) => r.registration === K1)).toMatchObject({ path: '/work/plans', name: 'plans', state: 'ready' });
    // Nothing was routed from a path: the key alone opened it.
    expect(t.log.some((l) => l.startsWith('route '))).toBe(false);
  });

  it('no association, two of them, or unreadable records: the graph opens with no checkout', async () => {
    for (const associations of [
      [],
      [
        { checkout: '/work/a', profileId: 'htpc', serviceId: SVC, graphId: G1 },
        { checkout: '/work/b', profileId: 'htpc', serviceId: SVC, graphId: G1 },
      ],
      [{ checkout: '/work/other', profileId: 'htpc', serviceId: SVC, graphId: G2 }],
      new Error('unreadable'),
    ]) {
      const t = withAssociations(associations);
      await t.window.restore();
      await t.window.openKey(K1);
      expect(t.entries.get(K1)!.checkout).toBeNull();
      expect(t.window.repos.open.find((r) => r.registration === K1)).toMatchObject({ path: K1, state: 'ready' });
    }
  });

  it('a stored graph gets its associated checkout back on restore', async () => {
    const t = withAssociations([{ checkout: '/work/plans', profileId: 'htpc', serviceId: SVC, graphId: G1 }]);
    (t.window as unknown as { deps: { readStateStrict: () => Promise<ApplicationState> } }).deps.readStateStrict = async () => state([K1, K2], K1);
    await t.window.restore();
    expect(t.entries.get(K1)!.checkout).toBe('/work/plans');
    expect(t.entries.get(K2)!.checkout).toBeNull();
  });

  it('with no profile for the service, nothing opens and the reason is kept', async () => {
    const t = withAssociations([], [{ profileId: 'other', serviceId: 'svc_ffffffffffffffff' }]);
    await t.window.restore();
    await t.window.openKey(K1);
    expect(t.log.some((l) => l.startsWith('plane.open'))).toBe(false);
    expect(t.window.repos.open.find((r) => r.path === K1)).toMatchObject({ registration: null, code: NOT_ASSOCIATED });
  });

  it('a key that is not a migrated graph opens nothing, and one before the restore waits for it', async () => {
    const t = withAssociations([]);
    await t.window.openKey('/work/plans');
    await t.window.openKey(K1);
    expect(t.log.some((l) => l.startsWith('plane.open'))).toBe(false);
    await t.window.restore();
    expect(t.log).toContain(`plane.open ${K1} via htpc`);
    expect(t.log.filter((l) => l.startsWith('plane.open'))).toHaveLength(1);
  });
});
