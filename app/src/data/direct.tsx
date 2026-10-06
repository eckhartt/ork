import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ClientOp, ServerEvent } from '@ork/core/types';
import { loadRemoteDrafts, reconcileRemoteScope, setRemoteDraftPort } from '../editor/drafts.js';
import { chassisInvoke } from '../launch/open.js';
import { setCurrentRepo } from '../launch/repoScope.js';
import { RemoteGraphBridge } from '../remote/bridge.js';
import { planeDraftPort } from '../remote/drafts.js';
import { isRemoteKey, refOfKey, remoteKey } from '../remote/keys.js';
import { chassisRemoteNative, type RemoteNative } from '../remote/native.js';
import { RemotePlane, type RemoteGraphEntry } from '../remote/plane.js';
import { selectedRepo } from '../repos/repos.js';
import {
  deviceStateArrangement,
  readStateStrict,
  readView,
  saveOpenList,
  setArrangementStore,
  type GraphAssociations,
} from '../state/arrangement.js';
import { nativeDeviceStateBridge, type DeviceStateInvoke } from '../state/deviceBridge.js';
import { IMMEDIATE, flushSaves, queueSave } from '../state/saves.js';
import { hasChassis } from './chassis.js';
import {
  OrkContextProvider,
  repoViewOf,
  watchLaunchTarget,
  type ConnectionStatus,
  type OrkConnection,
  type RepoGraph,
} from './connection.js';
import { DirectWindow } from './directWindow.js';
import { setRemotePlane } from './remotePlane.js';

/**
 * The window on remote profiles directly (`01M44WRMWZ`; specification
 * `01M44SZ5ZZ` §7 and §8) — what `ork remote desktop direct` selects.
 *
 * It answers the same `useOrk()` contract the panels and canvas already use,
 * so the existing graph workflows run unchanged, but nothing in it talks to a
 * daemon: no endpoint is discovered, no service is elected, no session is
 * opened. Instead:
 *
 * - **Graphs are explicit.** A checkout is opened only through the
 *   association this device recorded for it (the CLI's own routing), and a
 *   stored graph only through the one profile that names its service. A
 *   checkout with no association, a service no profile names, or one more than
 *   one profile names is refused with the reason — never served locally.
 * - **Data comes from the service.** Snapshots and updates arrive on the
 *   profile's stream, writes and reads go through the native bridge, which
 *   holds the key. A failure is the answer; nothing falls back.
 * - **Device state is this device's.** The open list, selection, preferences
 *   and per-graph views live in ClientPersistence through the native bridge,
 *   read before anything is drawn and written atomically. Drafts are durable
 *   records there too, loaded back on open and reconciled when the graph is
 *   live again.
 */

/** The save-queue key the arrangement read is held under until it lands. */
export const DIRECT_RESTORE_KEY = 'restore:direct-state';

/** Where a stored graph's entry lives in the window's list: its key, and its graph. */
export function directAssociations(): GraphAssociations {
  return {
    refOf: (registration) => refOfKey(registration),
    resolve: (ref) => ({
      kind: 'registration',
      id: remoteKey(ref),
      checkout: '',
      displayName: ref.graphId,
      availability: 'available',
    }),
  };
}

export interface DirectDeps {
  native?: RemoteNative;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export function DirectOrkProvider({ children, deps = {} }: { children: ReactNode; deps?: DirectDeps }) {
  const native = useMemo(() => deps.native ?? chassisRemoteNative(), [deps.native]);
  const invoke = deps.invoke ?? chassisInvoke;
  const ref = useRef<{ plane: RemotePlane; window: DirectWindow } | null>(null);
  if (ref.current === null) {
    const plane = new RemotePlane(native, new RemoteGraphBridge((request) => native.request(request)));
    const window = new DirectWindow({
      plane,
      readStateStrict,
      readView,
      saveOpenList,
      loadDrafts: loadRemoteDrafts,
      reconcileDrafts: reconcileRemoteScope,
      onSelected: setCurrentRepo,
    });
    ref.current = { plane, window };
  }
  const { plane, window } = ref.current;
  const repos = useSyncExternalStore(
    (listener) => window.subscribe(listener),
    () => window.repos,
  );
  const revision = useSyncExternalStore(
    (listener) => plane.subscribe(listener),
    () => plane.revisionCounter,
  );
  const [source, setSource] = useState(window.source);

  // The plane, the draft port and the arrangement store: wired before anything mounts.
  useEffect(() => {
    setRemotePlane(plane);
    setRemoteDraftPort(planeDraftPort(plane));
    setArrangementStore(deviceStateArrangement(nativeDeviceStateBridge(invoke as DeviceStateInvoke), directAssociations()));
    void plane.start();
    return () => {
      setRemoteDraftPort(null);
      setRemotePlane(null);
      plane.dispose();
    };
  }, [invoke, plane]);

  // The stored arrangement first — held in the save queue with Retry until it is read.
  useEffect(() => {
    queueSave(DIRECT_RESTORE_KEY, null, () => window.restore(), IMMEDIATE);
    void flushSaves([DIRECT_RESTORE_KEY]);
  }, [window]);

  useEffect(() => {
    if (!hasChassis()) return;
    let disposed = false;
    const stop = watchLaunchTarget((target) => {
      if (disposed) return;
      void window.applyTarget(target).then(() => setSource(window.source));
    });
    return () => {
      disposed = true;
      void stop.then((off) => off());
    };
  }, [window]);

  const graphs = useMemo(() => {
    const map = new Map<string, RepoGraph>();
    for (const entry of plane.all()) map.set(entry.key, { snapshot: entry.snapshot, info: entry.info });
    return map as ReadonlyMap<string, RepoGraph>;
    // `revision` is the plane's change counter: a new map exactly when something moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plane, revision]);

  const selected = selectedRepo(repos);
  const selectedEntry: RemoteGraphEntry | undefined = selected?.registration ? plane.entry(selected.registration) : undefined;
  const connection = selectedEntry ? plane.connections().find((c) => c.profileId === selectedEntry.ref.profileId) : undefined;

  const status: ConnectionStatus =
    selectedEntry === undefined
      ? connection?.status.state === 'offline'
        ? 'offline'
        : 'online'
      : selectedEntry.availability === 'live'
        ? 'online'
        : selectedEntry.availability === 'loading' && connection?.status.state !== 'offline'
          ? 'connecting'
          : 'offline';
  const error =
    selectedEntry?.availability === 'closed' || selectedEntry?.availability === 'stale'
      ? selectedEntry.reason
      : connection?.status.state === 'offline'
        ? connection.status.reason
        : null;

  const rpcOn = useCallback(
    async <T,>(registration: string | null, op: ClientOp | string, args: unknown[] = []): Promise<T> => {
      if (op === 'session.close') return undefined as T; // there is no session to give back
      const key = registration ?? selectedRepo(window.repos)?.registration ?? null;
      if (key === null || !isRemoteKey(key)) {
        throw Object.assign(new Error('no remote graph is selected; nothing was sent'), { code: 'ORK_NOT_FOUND' });
      }
      return plane.call<T>(key, op as ClientOp, args);
    },
    [plane, window],
  );
  const rpc = useCallback(<T,>(op: ClientOp, args: unknown[] = []) => rpcOn<T>(null, op, args), [rpcOn]);

  const repo = useMemo(() => repoViewOf(repos, graphs, source), [repos, graphs, source]);

  const value = useMemo<OrkConnection>(
    () => ({
      status,
      error,
      info: selectedEntry?.info ?? null,
      repo,
      repos,
      graphs,
      build: null,
      chassisBuild: null,
      buildMismatch: null,
      stopped: null,
      reconnect: () => plane.reconnect(),
      snapshot: selectedEntry?.snapshot ?? null,
      openRepository: (path: string) => void window.openCheckout(path),
      selectRepository: (key: string) => window.select(key),
      closeRepository: async (key: string) => window.close(key),
      noteCloseFailure: (key: string, reason: string) => window.noteCloseFailure(key, reason),
      rpc,
      rpcOn: rpcOn as OrkConnection['rpcOn'],
      // Nothing is sent as a page goes away: drafts are durable on this device first.
      rpcOnUnload: () => false,
      subscribe: (listener: (event: ServerEvent) => void) =>
        plane.onGraphEvent((event) => listener(event as unknown as ServerEvent)),
      // No daemon sends this window a navigation; a local zoom is answered
      // to the chassis by the navigation driver (`nav/localNav.ts`).
      answerNavigation: () => {},
      openGraph: (key: string) => {
        if (!isRemoteKey(key)) return false;
        void window.openKey(key);
        return true;
      },
      direct: true,
    }),
    [status, error, selectedEntry, repo, repos, graphs, plane, window, rpc, rpcOn],
  );

  return <OrkContextProvider value={value}>{children}</OrkContextProvider>;
}
