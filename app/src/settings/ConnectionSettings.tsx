import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { hasChassis } from '../data/chassis.js';
import { useOrk } from '../data/connection.js';
import { copyText } from '../data/clipboard.js';
import { RemoteGraphBridge, type DesktopMode } from '../remote/bridge.js';
import { isRemoteKey } from '../remote/keys.js';
import { chassisRemoteNative } from '../remote/native.js';
import {
  ConnectionSettings,
  type AssociationForm,
  type ConnectionSettingsState,
  type ProfileForm,
} from './connections.js';

/**
 * The desktop settings for connections (owner ruling D2, ticket
 * `01M44WRMWZ`): this device's endpoint profiles, its checkout → graph
 * associations, and whether the window reaches graphs through remote
 * profiles directly or through the local daemon.
 *
 * One panel over the window, opened from the switcher bar — settings, not an
 * onboarding flow. There is no field for a key anywhere: a profile names the
 * credential-store label its key is filed under, and shows the command that
 * stores one.
 */

let open = false;
const openListeners = new Set<() => void>();

export function openConnectionSettings(): void {
  open = true;
  for (const listener of openListeners) listener();
}

export function closeConnectionSettings(): void {
  open = false;
  for (const listener of openListeners) listener();
}

function useSettingsOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      openListeners.add(listener);
      return () => openListeners.delete(listener);
    },
    () => open,
    () => false,
  );
}

const field =
  'w-full rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 font-mono text-[11px] text-ink-100 placeholder:text-ink-600';
const button =
  'shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50 disabled:opacity-50';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-ink-800 px-4 py-3">
      <h3 className="mb-2 text-[11px] uppercase tracking-wide text-ink-400">{title}</h3>
      {children}
    </section>
  );
}

export interface ConnectionSettingsViewProps {
  state: ConnectionSettingsState;
  /** The window's own mode, as it started. */
  windowMode: 'direct' | 'legacy';
  /** A checkout to offer for association: the selected one, where it is a folder. */
  suggestedCheckout: string | null;
  onClose(): void;
  onSaveProfile(form: ProfileForm): void;
  onCheckProfile(profileId: string): void;
  onAssociate(form: AssociationForm): void;
  onSetMode(mode: DesktopMode): void;
  onCopy?(text: string): void;
}

const emptyProfile: ProfileForm = { profileId: '', origin: 'https://', serviceId: '', account: '', replace: false };

/** The panel, drawn from its state: pinned without a chassis or a DOM. */
export function ConnectionSettingsView(props: ConnectionSettingsViewProps) {
  const { state } = props;
  const read = state.read;
  const [profile, setProfile] = useState<ProfileForm>(emptyProfile);
  const [assoc, setAssoc] = useState<AssociationForm>({
    profileId: '',
    graphId: '',
    checkout: props.suggestedCheckout ?? '',
    replace: false,
  });
  const assocProfile = assoc.profileId || read?.profiles[0]?.profileId || '';
  const check = state.checks.get(assocProfile);
  const shownMode = state.pendingMode ?? read?.mode ?? props.windowMode;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink-950/80 pt-12" role="dialog" aria-label="connection settings">
      <div className="w-[640px] max-w-[95vw] rounded-md border border-ink-700 bg-ink-900 text-xs text-ink-300">
        <div className="flex items-center px-4 py-2">
          <h2 className="text-sm text-ink-50">Connections</h2>
          <button type="button" onClick={props.onClose} className={`ml-auto ${button}`}>
            close
          </button>
        </div>
        {state.loading && read === null && <div className="px-4 pb-3 text-ink-400">reading this device’s settings…</div>}
        {state.loadError !== null && (
          <div className="px-4 pb-3" style={{ color: 'var(--color-danger)' }}>
            the settings could not be read: {state.loadError}
          </div>
        )}
        {state.notice !== null && (
          <div className="px-4 pb-3" data-notice={state.notice.tone} style={state.notice.tone === 'error' ? { color: 'var(--color-danger)' } : undefined}>
            {state.notice.text}
          </div>
        )}

        <Section title="how this window reaches graphs">
          <div className="flex items-center gap-3">
            {(['legacy', 'direct'] as const).map((mode) => (
              <label key={mode} className="flex items-center gap-1">
                <input
                  type="radio"
                  name="desktop-mode"
                  checked={shownMode === mode}
                  disabled={state.busy || read === null}
                  onChange={() => props.onSetMode(mode)}
                />
                {mode === 'direct' ? 'remote profiles (direct, no local daemon)' : 'local daemon (legacy)'}
              </label>
            ))}
          </div>
          <div className="mt-1 text-ink-500">
            This window started in {props.windowMode === 'direct' ? 'direct' : 'legacy'} mode
            {state.pendingMode !== null && state.pendingMode !== props.windowMode ? '; the saved change applies when it next starts' : ''}.
          </div>
        </Section>

        <Section title="profiles">
          {read !== null && read.profiles.length === 0 && <div className="text-ink-500">no profiles on this device yet</div>}
          {read?.profiles.map((p) => {
            const c = state.checks.get(p.profileId);
            return (
              <div key={p.profileId} className="mb-2" data-profile={p.profileId}>
                <div className="flex items-center gap-2">
                  <span className="text-ink-50">{p.profileId}</span>
                  <span className="truncate font-mono text-ink-400">{p.origin}</span>
                  <button type="button" className={`ml-auto ${button}`} disabled={c?.state === 'checking'} onClick={() => props.onCheckProfile(p.profileId)}>
                    check
                  </button>
                </div>
                <div className="font-mono text-[11px] text-ink-500">
                  service {p.serviceId} · key label {p.credentialAccount}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-ink-500">
                  <span>store its key with:</span>
                  <code className="truncate font-mono text-[11px] text-ink-300 select-all">{p.storeHint}</code>
                  {props.onCopy && (
                    <button type="button" className={button} onClick={() => props.onCopy!(p.storeHint)}>
                      copy
                    </button>
                  )}
                </div>
                {c?.state === 'ok' && (
                  <div className="text-ink-400" data-check="ok">
                    reached: {c.graphs.length === 0 ? 'no registered graphs' : c.graphs.map((g) => `${g.displayName} (${g.availability})`).join(', ')}
                  </div>
                )}
                {c?.state === 'failed' && (
                  <div data-check="failed" style={{ color: 'var(--color-danger)' }}>
                    {c.message} ({c.code})
                  </div>
                )}
              </div>
            );
          })}
          <form
            className="mt-2 grid grid-cols-2 gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              props.onSaveProfile(profile);
            }}
          >
            <input className={field} placeholder="profile id (e.g. htpc)" value={profile.profileId} onChange={(e) => setProfile({ ...profile, profileId: e.target.value })} />
            <input className={field} placeholder="https://host[:port]" value={profile.origin} onChange={(e) => setProfile({ ...profile, origin: e.target.value })} />
            <input className={field} placeholder="service id (from the server)" value={profile.serviceId} onChange={(e) => setProfile({ ...profile, serviceId: e.target.value })} />
            <input
              className={field}
              placeholder="key label in the OS credential store (not the key)"
              value={profile.account}
              autoComplete="off"
              onChange={(e) => setProfile({ ...profile, account: e.target.value })}
            />
            <label className="flex items-center gap-1 text-ink-400">
              <input type="checkbox" checked={profile.replace} onChange={(e) => setProfile({ ...profile, replace: e.target.checked })} />
              replace an existing profile with this id
            </label>
            <button type="submit" className={`justify-self-end ${button}`} disabled={state.busy}>
              save profile
            </button>
          </form>
        </Section>

        <Section title="checkout associations">
          {read !== null && read.associations.length === 0 && <div className="text-ink-500">no checkouts are associated on this device</div>}
          {read?.associations.map((a) => (
            <div key={a.checkout} className="font-mono text-[11px] text-ink-400" data-association={a.checkout}>
              {a.checkout} → {a.graphId} on {a.serviceId} (profile {a.profileId})
            </div>
          ))}
          {read !== null && read.profiles.length > 0 && (
            <form
              className="mt-2 grid grid-cols-2 gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                props.onAssociate({ ...assoc, profileId: assocProfile });
              }}
            >
              <input className={`col-span-2 ${field}`} placeholder="/path/to/checkout" value={assoc.checkout} onChange={(e) => setAssoc({ ...assoc, checkout: e.target.value })} />
              <select className={field} value={assocProfile} onChange={(e) => setAssoc({ ...assoc, profileId: e.target.value, graphId: '' })}>
                {read.profiles.map((p) => (
                  <option key={p.profileId} value={p.profileId}>
                    {p.profileId}
                  </option>
                ))}
              </select>
              {check?.state === 'ok' && check.graphs.length > 0 ? (
                <select className={field} value={assoc.graphId} onChange={(e) => setAssoc({ ...assoc, graphId: e.target.value })}>
                  <option value="">choose a graph…</option>
                  {check.graphs.map((g) => (
                    <option key={g.graphId} value={g.graphId} disabled={g.availability !== 'available'}>
                      {g.displayName} ({g.availability})
                    </option>
                  ))}
                </select>
              ) : (
                <div className="flex gap-1">
                  <input className={field} placeholder="graph id" value={assoc.graphId} onChange={(e) => setAssoc({ ...assoc, graphId: e.target.value })} />
                  <button type="button" className={button} onClick={() => props.onCheckProfile(assocProfile)}>
                    list
                  </button>
                </div>
              )}
              <label className="flex items-center gap-1 text-ink-400">
                <input type="checkbox" checked={assoc.replace} onChange={(e) => setAssoc({ ...assoc, replace: e.target.checked })} />
                replace this checkout’s association
              </label>
              <button type="submit" className={`justify-self-end ${button}`} disabled={state.busy}>
                associate
              </button>
            </form>
          )}
          <div className="mt-1 text-ink-500">The service is asked to confirm the graph first; nothing is associated from a remote URL or a guess.</div>
        </Section>
      </div>
    </div>
  );
}

/** The panel, wired to the chassis bridge, shown while open. Nothing without a chassis. */
export function ConnectionSettingsHost() {
  const isOpen = useSettingsOpen();
  const { direct, repo } = useOrk();
  const settings = useMemo(() => (hasChassis() ? new ConnectionSettings(new RemoteGraphBridge(chassisRemoteNative().request)) : null), []);
  const state = useSyncExternalStore(
    (listener) => (settings === null ? () => {} : settings.subscribe(listener)),
    () => settings?.state ?? null,
    () => null,
  );
  useEffect(() => {
    if (isOpen && settings !== null) void settings.load();
  }, [isOpen, settings]);
  if (!isOpen || settings === null || state === null) return null;
  const suggested = repo.path !== null && !isRemoteKey(repo.path) ? repo.path : null;
  return (
    <ConnectionSettingsView
      state={state}
      windowMode={direct ? 'direct' : 'legacy'}
      suggestedCheckout={suggested}
      onClose={closeConnectionSettings}
      onSaveProfile={(form) => void settings.saveProfile(form)}
      onCheckProfile={(id) => void settings.checkProfile(id)}
      onAssociate={(form) => void settings.associate(form)}
      onSetMode={(mode) => void settings.setMode(mode)}
      onCopy={(text) => void copyText(text)}
    />
  );
}
