import type {
  ConnectionSettingsRead,
  DesktopMode,
  GraphListing,
  RemoteGraphBridge,
} from '../remote/bridge.js';

/**
 * The desktop's connection settings, as state and actions outside React
 * (owner ruling D2 in ticket `01M44WRMWZ`: "include connection/profile setup
 * in desktop settings for v1").
 *
 * Everything goes through the native bridge, which runs the CLI's own
 * configuration code — the same profile, association and mode records
 * `ork remote …` writes, validated the same way. So the settings and the CLI
 * can never disagree about what is configured.
 *
 * What it never does: take, show or store a key. A profile names the OS
 * credential-store label its key is filed under, and the settings show the
 * platform command that puts a key there (`storeHint`). An association is
 * made only after the service confirms the graph, as on the CLI. The mode is
 * read when a window starts, so a change applies at the next launch and is
 * said to.
 */

export interface ProfileForm {
  profileId: string;
  origin: string;
  serviceId: string;
  account: string;
  replace: boolean;
}

export interface AssociationForm {
  profileId: string;
  graphId: string;
  checkout: string;
  replace: boolean;
}

export type GraphsCheck =
  | { state: 'checking' }
  | { state: 'ok'; graphs: GraphListing[] }
  | { state: 'failed'; code: string; message: string };

export interface ConnectionSettingsState {
  loading: boolean;
  read: ConnectionSettingsRead | null;
  /** The settings could not be read at all. */
  loadError: string | null;
  /** One action at a time; the form stays as typed while it runs. */
  busy: boolean;
  /** The last action's outcome, in the reader's words. */
  notice: { tone: 'ok' | 'error'; text: string } | null;
  /** What each profile's service answered when its graphs were last listed. */
  checks: ReadonlyMap<string, GraphsCheck>;
  /** The mode just saved, which this window will not use until it starts again. */
  pendingMode: DesktopMode | null;
}

type Bridge = Pick<RemoteGraphBridge, 'settings' | 'saveProfile' | 'associate' | 'setMode' | 'graphs'>;

const failure = (err: unknown): { code: string; message: string } => {
  const e = err as { code?: unknown; message?: unknown };
  return {
    code: typeof e.code === 'string' ? e.code : 'ORK_ERROR',
    message: typeof e.message === 'string' ? e.message : String(err),
  };
};

export class ConnectionSettings {
  private value: ConnectionSettingsState = {
    loading: false,
    read: null,
    loadError: null,
    busy: false,
    notice: null,
    checks: new Map(),
    pendingMode: null,
  };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly bridge: Bridge) {}

  get state(): ConnectionSettingsState {
    return this.value;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(change: Partial<ConnectionSettingsState>): void {
    this.value = { ...this.value, ...change };
    for (const listener of this.listeners) listener();
  }

  async load(): Promise<void> {
    this.set({ loading: true, loadError: null });
    try {
      this.set({ loading: false, read: await this.bridge.settings() });
    } catch (err) {
      this.set({ loading: false, loadError: failure(err).message });
    }
  }

  /** Run one action: busy while it runs, its outcome as the notice, the settings read again after. */
  private async act(run: () => Promise<string>): Promise<boolean> {
    if (this.value.busy) return false;
    this.set({ busy: true, notice: null });
    try {
      const text = await run();
      this.set({ busy: false, notice: { tone: 'ok', text } });
      await this.load();
      return true;
    } catch (err) {
      const { code, message } = failure(err);
      this.set({ busy: false, notice: { tone: 'error', text: `${message} (${code})` } });
      return false;
    }
  }

  saveProfile(form: ProfileForm): Promise<boolean> {
    return this.act(async () => {
      const { profile } = await this.bridge.saveProfile({
        profileId: form.profileId.trim(),
        origin: form.origin.trim(),
        serviceId: form.serviceId.trim(),
        account: form.account.trim(),
        replace: form.replace,
      });
      return `saved profile ${profile.profileId}. Its key is not stored by Ork: put it in the OS credential store with: ${profile.storeHint}`;
    });
  }

  /** List a profile's graphs — which is also the check that its key and service answer. */
  async checkProfile(profileId: string): Promise<void> {
    const checks = new Map(this.value.checks);
    checks.set(profileId, { state: 'checking' });
    this.set({ checks });
    let result: GraphsCheck;
    try {
      result = { state: 'ok', graphs: (await this.bridge.graphs(profileId)).graphs };
    } catch (err) {
      result = { state: 'failed', ...failure(err) };
    }
    const next = new Map(this.value.checks);
    next.set(profileId, result);
    this.set({ checks: next });
  }

  associate(form: AssociationForm): Promise<boolean> {
    return this.act(async () => {
      const { association, graph } = await this.bridge.associate({
        profileId: form.profileId,
        graphId: form.graphId.trim(),
        checkout: form.checkout.trim(),
        replace: form.replace,
      });
      return `${association.checkout} is now associated with ${graph.displayName} (${association.graphId}) on ${association.serviceId}`;
    });
  }

  setMode(mode: DesktopMode): Promise<boolean> {
    return this.act(async () => {
      const saved = await this.bridge.setMode(mode);
      this.set({ pendingMode: saved.mode });
      return saved.mode === 'direct'
        ? 'saved: the window uses remote profiles directly when it next starts — quit and reopen it to apply'
        : 'saved: the window uses the local daemon when it next starts — quit and reopen it to apply';
    });
  }
}
