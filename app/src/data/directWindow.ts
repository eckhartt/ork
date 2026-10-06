import type { ApplicationState, GraphRef, GraphSnapshot, OpenEntry, OrkConfig } from '@ork/core/types';
import { needsMeCount } from '../canvas/wayfinder.js';
import type { LaunchSource } from '../launch/launchState.js';
import type { RemoteGraphRef, RouteAnswer } from '../remote/bridge.js';
import { isRemoteKey, refOfKey, remoteKey } from '../remote/keys.js';
import type { RemotePlane } from '../remote/plane.js';
import {
  NO_REPOS,
  closeFailed,
  closedRepo,
  countRepo,
  openRepo,
  refuseRepo,
  repoAt,
  resolveRepo,
  selectRepo,
  selectedRepo,
  type ReposState,
} from '../repos/repos.js';

/**
 * A direct window's graph list, outside React (`01M44WRMWZ`) — the logic of
 * `DirectOrkProvider`, so it can be pinned without a DOM.
 *
 * - The stored arrangement is read first, and nothing is stored before it
 *   is: a window never writes its open list over one it has not read.
 * - A stored graph reopens only through the one profile on this device that
 *   names its service; none, or more than one, keeps the entry with the
 *   reason and opens nothing.
 * - A checkout opens only through its explicit association (the CLI's own
 *   routing). An unassociated one is refused with the way forward; nothing
 *   is ever opened locally in its place.
 * - A graph's view and its durable drafts are read before its entry turns
 *   ready, so nothing mounts over defaults.
 * - An explicit launch or Open target beats the stored selection.
 * - A graph that comes back live has its unsettled drafts reconciled.
 * - A graph reopened by identity — from the stored list, or by a local zoom
 *   (`01M44WRW8H`) — gets back its local checkout only from this device's
 *   own association records, and only when exactly one names it. A graph
 *   with none is still fully viewable and editable; its native actions are
 *   what answer unavailable.
 */

export const NOT_ASSOCIATED = 'ORK_REMOTE_NOT_CONFIGURED';

/** One checkout association, as this device records it. */
export interface Association {
  checkout: string;
  profileId: string;
  serviceId: string;
  graphId: string;
}

export interface LaunchTargetLike {
  path: string | null;
  source: LaunchSource;
  failure: { code: string; message: string } | null;
}

export interface DirectWindowDeps {
  plane: Pick<RemotePlane, 'open' | 'close' | 'entry' | 'all' | 'subscribe'> & {
    bridge: {
      route(target: { checkout: string }): Promise<RouteAnswer>;
      profiles(): Promise<{ profiles: Array<{ profileId: string; serviceId: string }> }>;
      /** This device's connection records; only its associations are read here. */
      settings?(): Promise<{ associations: Association[] }>;
    };
  };
  readStateStrict(): Promise<ApplicationState>;
  readView(key: string): Promise<unknown>;
  saveOpenList(open: OpenEntry[], selected: OpenEntry | null): void;
  loadDrafts(key: string): Promise<void>;
  reconcileDrafts(key: string): Promise<void>;
  /** Told the selected graph's key whenever it moves (the draft store and tabs scope on it). */
  onSelected?(key: string | null): void;
}

function refusalOf(err: unknown): { code: string; message: string } {
  const e = err as { code?: unknown; message?: unknown };
  return {
    code: typeof e.code === 'string' ? e.code : 'ORK_ERROR',
    message: typeof e.message === 'string' ? e.message : String(err),
  };
}

export class DirectWindow {
  private state: ReposState = NO_REPOS;
  private readonly listeners = new Set<() => void>();
  private restored = false;
  private explicit = false;
  private stored: string | null = null;
  private waiting: LaunchTargetLike[] = [];
  private waitingKeys: string[] = [];
  private readonly availability = new Map<string, string>();
  source: LaunchSource = 'boot';

  constructor(private readonly deps: DirectWindowDeps) {
    deps.plane.subscribe(() => this.planeChanged());
  }

  get repos(): ReposState {
    return this.state;
  }

  get isRestored(): boolean {
    return this.restored;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(change: (state: ReposState) => ReposState): void {
    const next = change(this.state);
    if (next === this.state) return;
    const movedSelection = selectedRepo(next)?.registration !== selectedRepo(this.state)?.registration;
    this.state = next;
    this.persist();
    if (movedSelection) this.deps.onSelected?.(selectedRepo(next)?.registration ?? null);
    for (const listener of this.listeners) listener();
  }

  /** Store the open list and selection — only graphs this window has, and only once the stored one was read. */
  private persist(): void {
    if (!this.restored) return;
    if (this.state.open.some((repo) => repo.registration === null && repo.state === 'opening')) return;
    const open: OpenEntry[] = this.state.open
      .filter((repo) => repo.registration !== null && isRemoteKey(repo.registration))
      .map((repo) => ({ kind: 'registration', id: repo.registration! }));
    const chosen = selectedRepo(this.state)?.registration ?? null;
    const selected: OpenEntry | null = chosen !== null && isRemoteKey(chosen) ? { kind: 'registration', id: chosen } : null;
    const written = JSON.stringify({ open, selected });
    if (written === this.stored) return;
    this.stored = written;
    this.deps.saveOpenList(open, selected);
  }

  /**
   * Read the stored arrangement and reopen it. Throws — leaving the window
   * unrestored and storing nothing — when the read fails; the caller's Retry
   * runs it again.
   */
  async restore(): Promise<void> {
    if (this.restored) return;
    let stored: ApplicationState;
    try {
      stored = await this.deps.readStateStrict();
    } catch (err) {
      throw new Error(
        `the stored arrangement could not be read from this device (${(err as Error).message}); nothing will be saved until it is`,
      );
    }
    if (this.restored) return;
    this.restored = true;
    this.stored = JSON.stringify({
      open: stored.open.map((entry) => ({ kind: entry.kind, id: entry.id })),
      selected: stored.selected,
    });
    const refs = stored.open.map((entry) => refOfKey(entry.id)).filter((ref): ref is GraphRef => ref !== null);
    let profiles: Array<{ profileId: string; serviceId: string }> = [];
    let associations: Association[] = [];
    if (refs.length > 0) {
      try {
        profiles = (await this.deps.plane.bridge.profiles()).profiles;
      } catch {
        profiles = [];
      }
      associations = await this.associations();
    }
    await Promise.all(refs.map((ref) => this.reopenStored(ref, profiles, associations)));
    if (!this.explicit) {
      const wanted = stored.selected?.id ?? null;
      this.update((state) => {
        if (wanted !== null && repoAt(state, wanted) !== null) return selectRepo(state, wanted);
        return { ...state, selected: state.open[0]?.key ?? null };
      });
    }
    const waiting = this.waiting.splice(0);
    for (const target of waiting) await this.applyTarget(target);
    for (const key of this.waitingKeys.splice(0)) await this.openKey(key);
  }

  /** This device's associations, or none when they cannot be read: then nothing gets a checkout. */
  private async associations(): Promise<Association[]> {
    const bridge = this.deps.plane.bridge;
    if (bridge.settings === undefined) return [];
    try {
      return (await bridge.settings()).associations;
    } catch {
      return [];
    }
  }

  /**
   * A graph by its window key — what a local zoom names — opened through the
   * one profile on this device for its service, exactly as a stored graph
   * reopens. No path is involved; a key that is not a migrated graph's opens
   * nothing. Held until the stored arrangement is read, like a launch target.
   */
  async openKey(key: string): Promise<void> {
    const ref = refOfKey(key);
    if (ref === null) return;
    if (!this.restored) {
      this.waitingKeys.push(key);
      return;
    }
    let profiles: Array<{ profileId: string; serviceId: string }> = [];
    try {
      profiles = (await this.deps.plane.bridge.profiles()).profiles;
    } catch {
      profiles = [];
    }
    await this.reopenStored(ref, profiles, await this.associations());
  }

  /** A launch or Open target from the chassis; held until the stored arrangement is read. */
  async applyTarget(target: LaunchTargetLike): Promise<void> {
    if (!this.restored) {
      this.waiting.push(target);
      this.explicit = this.explicit || target.path !== null;
      return;
    }
    this.source = target.source;
    if (target.path === null) return;
    this.explicit = true;
    if (target.failure !== null) {
      const step = openRepo(this.state, target.path);
      const failure = target.failure;
      this.update(() => refuseRepo(step.state, step.key, failure.code, failure.message));
      return;
    }
    await this.openCheckout(target.path);
  }

  /** A checkout, routed the way the CLI routes it: its association, or a refusal. */
  async openCheckout(path: string): Promise<void> {
    const step = openRepo(this.state, path);
    this.update(() => step.state);
    if (!step.opens) return;
    let route: RouteAnswer;
    try {
      route = await this.deps.plane.bridge.route({ checkout: path });
    } catch (err) {
      const refusal = refusalOf(err);
      this.update((state) => refuseRepo(state, step.key, refusal.code, refusal.message));
      return;
    }
    if (route.kind === 'local') {
      this.update((state) =>
        refuseRepo(
          state,
          step.key,
          NOT_ASSOCIATED,
          `${path} is not associated with a remote graph on this device, and this window uses remote profiles. ` +
            'Associate it with `ork remote associate`, or set the window back with `ork remote desktop legacy`. ' +
            'Nothing was started locally.',
        ),
      );
      return;
    }
    const ref = { profileId: route.profileId, serviceId: route.serviceId, graphId: route.graphId };
    const name = route.checkout?.split('/').filter(Boolean).pop() ?? route.graphId;
    await this.openGraph(step.key, ref, route.checkout, name);
  }

  /** A stored graph: reopened through the one profile on this device that names its service. */
  async reopenStored(
    ref: GraphRef,
    profiles: Array<{ profileId: string; serviceId: string }>,
    associations: Association[] = [],
  ): Promise<void> {
    const key = remoteKey(ref);
    const step = openRepo(this.state, key);
    this.update(() => step.state);
    const naming = profiles.filter((p) => p.serviceId === ref.serviceId);
    if (naming.length !== 1) {
      this.update((state) =>
        refuseRepo(
          state,
          step.key,
          naming.length === 0 ? NOT_ASSOCIATED : 'ORK_REMOTE_AMBIGUOUS',
          naming.length === 0
            ? `no profile on this device names service ${ref.serviceId}; graph ${ref.graphId} is kept in the list but cannot be opened`
            : `more than one profile names service ${ref.serviceId}; nothing was opened — remove the duplicate profile`,
        ),
      );
      return;
    }
    const profileId = naming[0]!.profileId;
    const associated = associations.filter(
      (a) => a.profileId === profileId && a.serviceId === ref.serviceId && a.graphId === ref.graphId,
    );
    const checkout = associated.length === 1 ? associated[0]!.checkout : null;
    const name = checkout?.split('/').filter(Boolean).pop() ?? ref.graphId;
    await this.openGraph(step.key, { profileId, ...ref }, checkout, name);
  }

  /** Open one graph by identity: its view, then the plane, then its durable drafts, then ready. */
  private async openGraph(pendingKey: string, ref: RemoteGraphRef, checkout: string | null, name: string): Promise<void> {
    const key = remoteKey(ref);
    try {
      await this.deps.readView(key);
    } catch (err) {
      const refusal = refusalOf(err);
      this.update((state) => refuseRepo(state, pendingKey, refusal.code, refusal.message));
      return;
    }
    // The draft port reaches a graph through the plane, so the plane has it first.
    this.deps.plane.open(ref, checkout, name);
    try {
      await this.deps.loadDrafts(key);
    } catch (err) {
      const refusal = refusalOf(err);
      this.deps.plane.close(key);
      this.update((state) =>
        refuseRepo(state, pendingKey, refusal.code, `this device's drafts for the graph could not be read (${refusal.message}); it was not opened over them`),
      );
      return;
    }
    this.update((state) => resolveRepo(state, pendingKey, { registration: key, path: checkout ?? key, name, state: 'ready', reason: null }));
  }

  select(key: string): void {
    this.update((state) => selectRepo(state, key));
  }

  close(key: string): void {
    this.deps.plane.close(key);
    this.update((state) => closedRepo(state, key));
  }

  noteCloseFailure(key: string, reason: string): void {
    this.update((state) => closeFailed(state, key, reason));
  }

  /** Counts for the switcher, and draft reconciliation for every graph that just came back live. */
  private planeChanged(): void {
    for (const entry of this.deps.plane.all()) {
      const before = this.availability.get(entry.key);
      this.availability.set(entry.key, entry.availability);
      if (entry.availability === 'live' && before !== 'live') void this.deps.reconcileDrafts(entry.key);
      if (entry.snapshot !== null) {
        const count = needsMeCount(entry.snapshot as GraphSnapshot, (entry.info?.config ?? null) as OrkConfig | null);
        this.update((state) => countRepo(state, entry.key, count));
      }
    }
  }
}
