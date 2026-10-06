import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { GLOBAL_OPS } from '@ork/core/types';
import type {
  ApplicationState,
  BuildManifest,
  ClientOp,
  OpenEntry,
  GraphSnapshot,
  NavigationOutcome,
  OrkInfo,
  RepoOpenResult,
  RpcResponse,
  ServerEvent,
  SessionOpenResult,
} from '@ork/core/types';
import { appBuildId } from './buildManifest';
import { hasChassis, listenForThisWindow, type Unlisten } from './chassis';
import { readServiceMarker, reconnectService, suppressionNotice } from './serviceMarker';
import { needsMeCount } from '../canvas/wayfinder.js';
import {
  noteRestoredView,
  readState,
  readView,
  restoredState,
  saveOpenList,
  setArrangementTransport,
  type ArrangementRpc,
} from '../state/arrangement.js';
import type { LaunchSource } from '../launch/launchState.js';
import { chassisInvoke } from '../launch/open.js';
import { restoreFromTestDeviceState } from '../state/deviceStateOptIn.js';
import { setCurrentRepo } from '../launch/repoScope.js';
import { RemoteGraphBridge, type DesktopMode, type RouteAnswer } from '../remote/bridge.js';
import { chassisRemoteNative } from '../remote/native.js';
import { DirectOrkProvider } from './direct.js';
import {
  NO_REPOS,
  closeFailed,
  closedRepo,
  countRepo,
  openRepo,
  refuseRepo,
  repoAt,
  repoName,
  resolveRepo,
  selectRepo,
  selectedRepo,
  stateOfRepo,
  type ReposState,
} from '../repos/repos.js';

/**
 * The daemon API is the sole data plane (design decision 15); the webview
 * reaches it over the loopback listener the daemon opens for the UI, found
 * via (in order): URL params (?port&token — browser dev against a manual
 * daemon), the Tauri chassis command, or Vite env.
 */
export interface Endpoint {
  port: number;
  token: string;
  /**
   * The build ID of the chassis that handed this over, where there is one. It
   * rides on the bootstrap because it is a constant for the life of the
   * process and the page already makes exactly one call to learn where the
   * daemon is; a second RPC for it would not be warranted. Absent in browser
   * dev, which has no chassis.
   */
  build?: string;
}

/**
 * The header and query parameter this page names its build in — the same two
 * spellings the CLI and the daemon use. The header on `fetch`, the query
 * parameter where a header is impossible: a browser WebSocket handshake cannot
 * set one, and neither can `navigator.sendBeacon` on page teardown.
 */
export const BUILD_HEADER = 'x-ork-build';
export const BUILD_PARAM = 'build';

/**
 * Ask the chassis to join this home's service and hand over the credentials.
 *
 * Asked on **every** connection attempt, not once. The chassis elects through
 * the native service host each time, which is what "the existing UI attempts
 * restart through the same election" means (specification `01M21RJYQP`,
 * decision 2): a window coming back after a drop must not reuse the endpoint of
 * a service that is gone, and there is nothing on this side that could tell.
 *
 * A chassis refusal carries a code — `ORK_INTENTIONAL_STOP` for a service
 * somebody stopped on purpose, `ORK_SERVICE_STARTING` for one that has not come
 * up — and it is kept on the error, because the retry loop's own suppression
 * check reads the marker rather than this, and the reader needs the words.
 */
async function discoverEndpoint(): Promise<Endpoint> {
  const params = new URLSearchParams(window.location.search);
  const fromParams = params.get('port');
  if (fromParams) return { port: Number(fromParams), token: params.get('token') ?? '' };

  if ('__TAURI_INTERNALS__' in window) {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      return await invoke<Endpoint>('daemon_endpoint');
    } catch (err) {
      // A rejected Tauri command hands back the serialized error value, not an
      // Error — so a plain rethrow would lose the message the reader needs.
      const refusal = err as { code?: string; message?: string };
      throw Object.assign(
        new Error(refusal.message ?? 'the chassis could not join the ork service'),
        refusal.code === undefined ? {} : { code: refusal.code },
      );
    }
  }

  const envPort = import.meta.env.VITE_ORK_PORT as string | undefined;
  if (envPort) {
    return { port: Number(envPort), token: (import.meta.env.VITE_ORK_TOKEN as string) ?? '' };
  }
  throw new Error('no daemon endpoint — pass ?port=…&token=… or run inside the ork shell');
}

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

/** The part of WebSocket the connection drives, so a test can stand in for it. */
interface Socket {
  onmessage: ((message: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onopen?: (() => void) | null;
  send?: (data: string) => void;
  close: () => void;
}

/**
 * What this connection attaches with: the logical session, and the repository
 * handles to subscribe on the stream once it is acknowledged.
 *
 * `handles` is allowed to be empty, and that is not a failure: a window
 * launched with no repository, or one whose repository the service refused,
 * still holds a live session on a live service — it simply has nothing to
 * subscribe to yet.
 */
export interface Attachment {
  session: string;
  handles: string[];
}

/** One repository subscription this connection is following. */
interface Tracked {
  id: string;
  handle: string;
  /** The last sequence applied. A frame that is not this plus one is a gap. */
  sequence: number;
}

export interface ConnectionHooks {
  discover: () => Promise<Endpoint>;
  onEvent: (event: ServerEvent) => void;
  /** Went offline; the message is the reason, or null when the socket just dropped. */
  onOffline: (error: string | null) => void;
  open?: (url: string) => Socket;
  /**
   * Asked before every automatic retry: may this window bring the connection
   * back on its own?
   *
   * A non-null answer stops the retry loop dead and is shown to the reader.
   * That is the specification's rule about an intentional stop (`01M21RJYQP`,
   * decision 2): an existing UI remembers the intentional-stop sequence and
   * stays disconnected once it changes, so nothing here may reconnect without
   * first reading what happened to the service. Only `reconnect` resumes.
   */
  suppressed?: () => Promise<string | null>;
  /** The retry loop stopped, with the reason to show. */
  onSuppressed?: (reason: string) => void;
  /**
   * The session and handles to attach this stream with, or null for a daemon
   * that has no session surface.
   *
   * Asked once per connection attempt, never reused across one: "reconnect
   * creates a new session, reacquires each subscribed repository, and takes
   * new snapshots; no durable event replay" (specification `01M21RJYQP`,
   * decision 4). A reconnect therefore calls this again and gets a fresh
   * session and fresh handles — there is nothing here that could resume the
   * old one, by design.
   */
  attach?: () => Promise<Attachment | null>;
  /**
   * A subscription had to be taken again: a gap in the sequence, or an
   * out-of-order event. The connection has already resubscribed; this is for
   * the reader that wants to know its picture was rebuilt rather than patched.
   */
  onResubscribe?: (subscription: string, reason: string) => void;
}

/** A connection in flight: how to end it, and how to resume a suppressed one. */
export interface ConnectionHandle {
  dispose: () => void;
  /** Explicit Reconnect. The one thing that clears a suppression. */
  reconnect: () => void;
  /**
   * Subscribe to one more repository on the live stream, answering with the
   * subscription id to give back later.
   *
   * This is what a repository opened *after* the connection came up needs: a
   * window with three repositories open has one session and one stream, and a
   * fourth Open must not take a fresh session to be heard (specification
   * `01M21RJYQP`, decision 7 — "Do not reload the webview on repository
   * switch"). Subscriptions taken this way are dropped on a reconnect like
   * every other, because a reconnect reopens each repository and takes new
   * snapshots; the caller subscribes again with its new handles.
   *
   * A call with no attached stream tracks the subscription and sends nothing:
   * the frame goes out when the acknowledgement arrives, never before it.
   */
  subscribe: (handle: string) => string;
  /** Give one subscription back. Idempotent, and safe after a drop. */
  unsubscribe: (subscription: string) => void;
  /**
   * Answer a navigation command, naming the ID it arrived under.
   *
   * The other half of the navigation exchange (specification `01M21RJYQP`,
   * decision 4): the daemon waits five seconds for this and then tells its
   * caller `ORK_UNKNOWN_DELIVERY` instead. Sent only on an acknowledged
   * stream — an answer on a socket that has not attached names a session the
   * daemon cannot check — and dropped in silence otherwise, which is exactly
   * the case the daemon's own deadline is for.
   */
  answerNavigation: (result: {
    navigation: string;
    outcome: NavigationOutcome;
    reason: string | null;
  }) => void;
  /**
   * This connection's local generation, which every caller tags its own
   * callbacks with. It advances on every attempt, so a reply that arrives
   * after a reconnect can be recognized as belonging to a session that is
   * gone and dropped instead of applied.
   */
  generation: () => number;
}

/**
 * The delays between automatic attempts, in order: "On an unexplained
 * disconnect, the existing UI attempts restart through the same election with
 * delays of 250 ms, 1 s, 2 s, then 5 s between attempts while open"
 * (specification `01M21RJYQP`, decision 2).
 *
 * The last one stands for every attempt after it. The ladder is not what bounds
 * the sequence — the marker is, through `suppressed` below — it is what keeps a
 * momentary drop cheap to recover from and a lasting one cheap to wait through.
 */
export const RETRY_LADDER = [250, 1000, 2000, 5000] as const;

/** How long to wait before attempt number `attempt` (zero-based). */
export function retryDelay(attempt: number): number {
  const at = Math.max(0, Math.min(attempt, RETRY_LADDER.length - 1));
  return RETRY_LADDER[at]!;
}

/**
 * One socket at a time, reopened after a close, and the disposer that ends it.
 *
 * This lives outside the effect because the case that matters cannot be
 * reached from inside one. Disposal can land while `discover` is still in
 * flight: there is no socket to close yet, so the disposer closes nothing,
 * and the continuation then opens a socket that nobody holds a reference to —
 * it is never closed, never retried after it drops, and goes on dispatching
 * every broadcast it receives. StrictMode mounts twice on every development
 * load, so that is not an edge case there; it is the default.
 */
export function openConnection(hooks: ConnectionHooks): ConnectionHandle {
  const open = hooks.open ?? ((url: string) => new WebSocket(url) as unknown as Socket);
  let disposed = false;
  let ws: Socket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let halted = false;
  /**
   * This connection's local generation: one per attempt, monotonic, never
   * reused.
   *
   * Every callback is tagged with the generation it was started in and does
   * nothing if that is no longer the live one — "the client tags all callbacks
   * with its local connection generation and ignores abandoned generations"
   * (specification `01M21RJYQP`, decision 4). It matters because node IDs are
   * not unique across repositories: an event from an abandoned session,
   * applied, can write one repository's nodes into another's canvas.
   */
  let generation = 0;
  /**
   * How many attempts have failed in a row. Reset by an acknowledged attach and
   * by an explicit Reconnect, so a window that has been up for a day and drops
   * once retries in 250 ms rather than in five seconds.
   */
  let failures = 0;
  /** The stream generation the daemon acknowledged for the live connection. */
  let stream: number | null = null;
  /** The subscriptions the live connection is following, by subscription id. */
  let tracked = new Map<string, Tracked>();
  let subscriptionSeq = 0;
  /** The live socket's sender, or null before one is open. */
  let sendFrame: ((frame: unknown) => void) | null = null;
  /** Whether the daemon has acknowledged this stream: nothing goes out first. */
  let attached = false;

  /**
   * Start following one repository. Tracked immediately and sent when there is
   * an acknowledged stream to send it on.
   */
  const startSubscription = (handle: string, id: string): string => {
    tracked.set(id, { id, handle, sequence: -1 });
    if (attached) sendFrame?.({ type: 'subscribe', id, handle });
    return id;
  };

  /**
   * Schedule the next attempt — unless the service was stopped on purpose, in
   * which case there is no next attempt until somebody asks for one. The check
   * is here, on the retry path, and not on the first connect: a fresh page is
   * allowed to start normally, and it is the *already-open* window that has to
   * respect a stop.
   */
  const again = async () => {
    const reason = (await hooks.suppressed?.()) ?? null;
    if (disposed) return;
    if (reason !== null) {
      halted = true;
      hooks.onSuppressed?.(reason);
      return;
    }
    const after = retryDelay(failures);
    failures += 1;
    retry = setTimeout(connect, after);
  };

  const connect = async () => {
    if (disposed || halted) return;
    const mine = (generation += 1);
    stream = null;
    tracked = new Map();
    attached = false;
    sendFrame = null;
    /** Is this callback still the live connection's? */
    const current = () => !disposed && mine === generation;
    try {
      const endpoint = await hooks.discover();
      // Discovery can take a turn, and a dispose or a newer attempt can land
      // inside it. Either way this attempt is abandoned before it opens
      // anything: a socket nobody holds a reference to is never closed, never
      // retried and never stops dispatching.
      if (!current()) return;
      const attachment = (await hooks.attach?.()) ?? null;
      if (!current()) return;
      const socket = open(
        `ws://127.0.0.1:${endpoint.port}/ws?token=${endpoint.token}&${BUILD_PARAM}=${encodeURIComponent(
          appBuildId,
        )}`,
      );
      ws = socket;

      const send = (frame: unknown) => {
        try {
          socket.send?.(JSON.stringify(frame));
        } catch {
          /* a socket that died mid-frame drops through onclose to the retry */
        }
      };
      sendFrame = send;
      const subscribe = (handle: string, id: string) => {
        startSubscription(handle, id);
      };
      const attach = () => {
        if (attachment === null) return;
        send({ type: 'session.attach', session: attachment.session });
      };
      // A daemon that never opens is one the retry loop handles; a fake in a
      // test is open the moment it exists. Both are covered by sending on
      // `onopen` where there is one and immediately where there is not.
      if ('onopen' in socket) socket.onopen = () => current() && attach();
      else attach();

      socket.onmessage = (message) => {
        if (!current()) return;
        const event = JSON.parse(message.data as string) as ServerEvent;
        if (event.type === 'session.attached') {
          stream = event.generation;
          attached = true;
          // Anything subscribed before the acknowledgement waited for it: a
          // stream that has not attached names no session, so the daemon has
          // nothing to check a handle against. It goes out now, ahead of the
          // attachment's own handles, in the order it was asked for.
          for (const waiting of tracked.values()) {
            send({ type: 'subscribe', id: waiting.id, handle: waiting.handle });
          }
          // Attached is the definition of "this attempt worked": the ladder
          // starts again from its first rung for whatever happens next.
          failures = 0;
          // The acknowledgement is the gate: subscriptions go out after it and
          // never before, because a stream that has not attached names no
          // session and the daemon has nothing to check a handle against.
          for (const handle of attachment?.handles ?? []) {
            subscriptionSeq += 1;
            subscribe(handle, `s${subscriptionSeq}`);
          }
          hooks.onEvent(event);
          return;
        }
        if (event.type === 'repo.snapshot' || event.type === 'repo.event') {
          // An event from a stream this client has abandoned is dropped
          // whatever it says: it belongs to a generation that is no longer
          // ours, and its node IDs may name another repository's nodes.
          if (stream !== null && event.generation !== stream) return;
          const follow = tracked.get(event.subscription);
          if (follow === undefined) return;
          if (event.type === 'repo.snapshot') {
            follow.sequence = event.sequence;
            hooks.onEvent(event);
            return;
          }
          if (event.sequence !== follow.sequence + 1) {
            // A gap or an out-of-order event: nothing partial is applied. The
            // subscription is taken again, which brings a fresh snapshot with
            // its own sequence, because there is no durable replay to ask for.
            const reason =
              event.sequence <= follow.sequence
                ? `sequence ${event.sequence} arrived after ${follow.sequence}`
                : `sequence ${event.sequence} follows ${follow.sequence}: ${
                    event.sequence - follow.sequence - 1
                  } missed`;
            tracked.delete(follow.id);
            subscribe(follow.handle, follow.id);
            hooks.onResubscribe?.(follow.id, reason);
            return;
          }
          follow.sequence = event.sequence;
          hooks.onEvent(event);
          return;
        }
        if (event.type === 'stream.invalid' && event.subscription === null) {
          // The stream itself is gone — superseded by a newer generation of
          // this session, or its session expired. Nothing further on it may be
          // applied; the close below starts a fresh session.
          hooks.onEvent(event);
          hooks.onOffline(event.message);
          socket.close();
          return;
        }
        hooks.onEvent(event);
      };
      socket.onclose = () => {
        if (!current()) return;
        attached = false;
        sendFrame = null;
        hooks.onOffline(null);
        void again();
      };
      socket.onerror = () => socket.close();
    } catch (err) {
      if (!current()) return;
      hooks.onOffline((err as Error).message);
      void again();
    }
  };
  void connect();

  return {
    dispose: () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    },
    reconnect: () => {
      if (disposed) return;
      halted = false;
      failures = 0;
      if (retry) clearTimeout(retry);
      // The socket this replaces is closed rather than abandoned: its
      // callbacks are already ignored by generation, and a socket nobody holds
      // is a socket nobody ever closes.
      ws?.close();
      void connect();
    },
    subscribe: (handle: string) => {
      subscriptionSeq += 1;
      return startSubscription(handle, `s${subscriptionSeq}`);
    },
    unsubscribe: (subscription: string) => {
      if (!tracked.delete(subscription)) return;
      if (attached) sendFrame?.({ type: 'unsubscribe', id: subscription });
    },
    answerNavigation: (result) => {
      if (!attached) return;
      sendFrame?.({ type: 'navigation.result', ...result });
    },
    generation: () => generation,
  };
}

/**
 * The refusal for a reply that belongs to a connection this window abandoned,
 * or null when it is still the live one's.
 *
 * Every HTTP callback is tagged with the connection generation it was sent in
 * — "the client tags all callbacks with its local connection generation and
 * ignores abandoned generations" (specification `01M21RJYQP`, decision 4).
 * The check is the generation and never the contents, because node IDs are
 * not unique across repositories: a stale reply can look exactly like the
 * answer the reader is entitled to.
 */
export function abandonedReply(
  op: string,
  sent: number,
  now: number,
): (Error & { code?: string }) | null {
  if (sent === now) return null;
  return Object.assign(
    new Error(
      `'${op}' was answered by a connection this window has abandoned (generation ${sent}, ` +
        `now ${now}). nothing from it is applied — the reconnect took a fresh session, fresh ` +
        'handles and fresh snapshots',
    ),
    { code: 'ORK_STALE_GENERATION' },
  );
}

/**
 * The repository this window was told to show, and how that went.
 *
 * The chassis names the target — a launch, an Open, a second launch's
 * forwarded target — and the *service* answers whether it can be served. So
 * this is the two halves put together, and it is what the launch gate draws.
 */
export interface RepoView {
  /** Null for a launch with no repository at all: the welcome page. */
  path: string | null;
  /** Who asked. The welcome page words a boot and an Open differently. */
  source: 'boot' | 'user';
  /**
   * Why this repository cannot be shown: a `repo.open` refusal, or a failure
   * creating its graph. Null while it is fine, and while an open is in flight.
   */
  failure: { code: string; message: string } | null;
  /**
   * A handle has been held for this target at least once.
   *
   * Sticky until the target changes, deliberately: a connection that drops
   * under an open repository is an offline banner over a graph, not a window
   * that has stopped having a repository.
   */
  opened: boolean;
}

/** What the chassis says the target is. The service's half is not in here. */
export interface LaunchTarget {
  path: string | null;
  source: 'boot' | 'user';
  failure: { code: string; message: string } | null;
}

/**
 * One open repository's data, as this window holds it.
 *
 * The info arrives with the Open and the snapshot with the subscription, so
 * either half can be missing for a moment — and a `repo.event` carries a
 * snapshot and no info, which is why the info is kept rather than replaced.
 */
export interface RepoGraph {
  snapshot: GraphSnapshot | null;
  info: OrkInfo | null;
}

export interface OrkConnection {
  status: ConnectionStatus;
  error: string | null;
  /** The selected repository's info, or null while there is none. */
  info: OrkInfo | null;
  /** The selected repository, as the launch gate reads it. */
  repo: RepoView;
  /** Every repository this window has open, and which one is selected. */
  repos: ReposState;
  /**
   * The graphs this window is holding, by registration.
   *
   * Every open repository is subscribed and every snapshot is kept, because
   * an unselected repository still has to report what needs the owner — "fetch
   * attention counts for other open repositories with count-only
   * subscriptions, which may load daemon graph data but never instantiate
   * their canvases" (specification `01M21RJYQP`, decision 7). Only the
   * selected registration's graph is ever drawn: `snapshot` below is that one,
   * and it is the only thing a canvas can be built from.
   */
  graphs: ReadonlyMap<string, RepoGraph>;
  /** The daemon's build, as its attach acknowledgement names it. Null until
   *  one arrives. */
  build: BuildManifest | null;
  /** The chassis's own build ID, from the bootstrap. Null in browser dev. */
  chassisBuild: string | null;
  /**
   * The daemon refused this page as a different build. Sticky for the life of
   * the page: retrying cannot fix it, and the reader needs the instructions to
   * stay on screen while they act on them.
   */
  buildMismatch: string | null;
  /**
   * The service was stopped on purpose — or its marker could not be read — so
   * this window has stopped trying to reconnect and is waiting to be told to.
   * Null while the connection is retrying normally.
   */
  stopped: string | null;
  /** Explicit Reconnect: clear the suppression and connect again. */
  reconnect: () => void;
  /** The selected repository's snapshot, and the only one anything draws. */
  snapshot: GraphSnapshot | null;
  /** Open a repository, or select the one already open at that path. */
  openRepository: (path: string) => void;
  /** Show a repository this window already has open. Never reloads anything. */
  selectRepository: (key: string) => void;
  /**
   * Give a repository back: unsubscribe, release its handle, and take it off
   * the list, applying the selection rule.
   *
   * It does **not** flush anything: what is unsaved is the draft store's, and
   * ordering the flush before the close is `repos/close.ts`, which is the
   * caller. Everything here is the part that cannot be undone.
   */
  closeRepository: (key: string) => Promise<void>;
  /** A close that could not finish. The entry stays, with Retry and the why. */
  noteCloseFailure: (key: string, reason: string) => void;
  /** An RPC against the selected repository. */
  rpc: <T>(op: ClientOp, args?: unknown[]) => Promise<T>;
  /**
   * An RPC against one named registration, whichever repository is selected.
   *
   * This is what a draft saves through: "Navigation switches immediately;
   * pending drafts continue saving through their original registration and
   * handle acquisition" (specification `01M21RJYQP`, decision 7). A save that
   * went through the selected repository would write one repository's text
   * into another's node, because node IDs are not unique across repositories.
   */
  rpcOn: <T>(
    registration: string | null,
    op: ClientOp | ArrangementOp | 'session.close',
    args?: unknown[],
  ) => Promise<T>;
  /**
   * Fire-and-forget RPC for page teardown in the browser. `beforeunload` and
   * `pagehide` cannot await, so the request goes out with `keepalive` (it
   * outlives the document) and carries the token in the query string: the
   * daemon accepts it there, which keeps the request CORS-simple — an
   * `authorization` header would force a preflight, and a teardown rarely
   * survives two round trips.
   *
   * Returns whether the request was definitely accepted for delivery. False
   * means unknown, never "certainly not": the result cannot be observed, so
   * callers must treat this as a net under a real save, never as one.
   */
  rpcOnUnload: (op: ClientOp, args?: unknown[], registration?: string | null) => boolean;
  /** Structured session/pty events fan out to subscribers (steps 5–6). */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /**
   * Answer a navigation command, naming the ID it arrived under.
   *
   * The window's half of the exchange decision 4 defines. Dropped in silence
   * when there is no acknowledged stream to send it on, which is exactly the
   * case the daemon's own five-second deadline answers.
   */
  answerNavigation: (result: {
    navigation: string;
    outcome: NavigationOutcome;
    reason: string | null;
  }) => void;
  /**
   * True when this window is on remote profiles directly (`01M44WRMWZ`): its
   * graphs come from the service, its arrangement and drafts from this device,
   * and no daemon is involved. Absent on the legacy daemon connection.
   */
  direct?: boolean;
  /**
   * Open a migrated graph by its window key (`remote:<service>/<graph>`)
   * through this device's one profile for that service — how a local zoom
   * reaches a graph the window does not have open (`01M44WRW8H`). No path is
   * involved. False when it cannot: the legacy connection has no such thing.
   */
  openGraph?: (key: string) => boolean;
}

const Ctx = createContext<OrkConnection | null>(null);

/** The context's provider, for the direct-mode connection in `direct.tsx`. */
export const OrkContextProvider = Ctx.Provider;

export function useOrk(): OrkConnection {
  const value = useContext(Ctx);
  if (!value) throw new Error('useOrk outside OrkProvider');
  return value;
}

/** The ops that take no repository handle: the daemon refuses one on them. */
const GLOBAL = new Set<string>(GLOBAL_OPS);

/**
 * The arrangement's four operations, which are daemon ops rather than graph
 * ops and so are not `ClientOp`s.
 *
 * `rpcOn` carries them because the envelope it builds is the one they need —
 * the session on every request, and the handle on exactly the two that take
 * one. Spelled here rather than widened to `RpcOp` so that the ops this page
 * may send stay a short list somebody can read.
 */
export type ArrangementOp = 'state.read' | 'state.patch' | 'view.read' | 'view.write';

/**
 * The open list, as local state stores it: the entries that have a
 * registration, and the selection among them.
 *
 * An entry whose Open has not resolved has no registration and is not in here.
 * That is right rather than a gap: an open the daemon has not accepted is not
 * a repository this machine has open, and storing a path under a tag that
 * means "registration" would be storing a reference to nothing.
 */
export function openListOf(repos: ReposState): { open: OpenEntry[]; selected: OpenEntry | null } {
  const open: OpenEntry[] = [];
  for (const repo of repos.open) {
    if (repo.registration !== null) open.push({ kind: 'registration', id: repo.registration });
  }
  const selected = selectedRepo(repos);
  const id = selected?.registration ?? null;
  return {
    open,
    selected: id === null ? null : { kind: 'registration', id },
  };
}

/**
 * Whether this list is settled enough to store.
 *
 * An Open in flight is a repository this window has *asked* for and the daemon
 * has not answered about. Storing the list while one is out would write the
 * others without it, and a window killed in that moment would come back having
 * forgotten the repository it was in the middle of opening. Waiting costs one
 * round trip and gets it right.
 */
export function settledForStorage(repos: ReposState): boolean {
  return !repos.open.some((repo) => repo.registration === null && repo.state === 'opening');
}

/** The chassis pushes the repository this window is to show on this event. */
const TARGET_EVENT = 'ork:launch-target';

/** …and asks for a reconnect on this one, when a second launch counts as one. */
const RECONNECT_EVENT = 'ork:reconnect';

/**
 * The target before the chassis has been asked.
 *
 * Outside the chassis — browser development against a manually started daemon
 * — there is nothing to ask, so `?repo=` names the checkout to open. With
 * neither, the page holds a session and no repository, which is honest: this
 * build has no way to guess which graph a bare browser tab means.
 */
function initialTarget(): LaunchTarget {
  const none: LaunchTarget = { path: null, source: 'boot', failure: null };
  // `window` is absent under server rendering, which is how several suites
  // draw this tree: no chassis, no location, and no repository to name.
  if (hasChassis() || typeof window === 'undefined') return none;
  const asked = new URLSearchParams(window.location?.search ?? '').get('repo');
  return asked === null || asked === '' ? none : { ...none, path: asked };
}

/**
 * Follow the chassis's target: the listener first, then the read, so a change
 * landing between the two is seen rather than missed.
 */
export async function watchLaunchTarget(onTarget: (target: LaunchTarget) => void): Promise<Unlisten> {
  const stop = await listenForThisWindow<LaunchTarget>(TARGET_EVENT, onTarget);
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    onTarget(await invoke<LaunchTarget>('launch_target'));
  } catch {
    // A chassis that cannot be asked has pointed this window at nothing, which
    // is the welcome page — the one surface that needs nothing from it.
  }
  return stop;
}

/**
 * One RPC over the loopback listener, outside the React tree.
 *
 * The provider's own `rpc` needs a session and a handle to send; these calls
 * are how it gets them, so they cannot go through it.
 */
async function rpcOver<T>(
  endpoint: Endpoint,
  request: { op: string; args?: unknown[]; session?: string; handle?: string },
): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${endpoint.token}`,
      [BUILD_HEADER]: appBuildId,
    },
    body: JSON.stringify({ args: [], ...request }),
  });
  const body = (await res.json()) as RpcResponse;
  if (!body.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
  return body.result as T;
}

/** A refusal's code, or the generic one for a failure that carries none. */
function refusalOf(err: unknown): { code: string; message: string } {
  const refusal = err as Error & { code?: string };
  return { code: refusal.code ?? 'ORK_ERROR', message: refusal.message };
}

/**
 * The handle an RPC goes out on: the one named registration's, or the
 * selected repository's when none is named.
 *
 * A named registration this session holds no handle for answers with null
 * rather than falling back to the selection — a draft whose repository has
 * been closed must fail to save, never save into whatever is on screen.
 */
export function handleFor(
  handles: ReadonlyMap<string, string>,
  repos: ReposState,
  registration?: string | null,
): string | null {
  if (registration !== undefined && registration !== null) {
    return handles.get(registration) ?? null;
  }
  const selected = selectedRepo(repos);
  if (selected === null || selected.registration === null) return null;
  return handles.get(selected.registration) ?? null;
}

/**
 * The selected repository, in the shape the launch gate reads.
 *
 * The failure is reported only while there is no graph to show. A repository
 * that opened badly has none, and the welcome page's failure zone is where the
 * reader answers it; a repository that went `failed` *under* an open canvas
 * keeps that canvas, and the switcher names the state beside it — taking a
 * working view away because the next reload will fail is not what "put the
 * reason in front of the reader" asks for.
 */
export function repoViewOf(
  repos: ReposState,
  graphs: ReadonlyMap<string, RepoGraph>,
  source: LaunchSource,
): RepoView {
  const selected = selectedRepo(repos);
  if (selected === null) return { path: null, source, failure: null, opened: false };
  const graph = selected.registration === null ? undefined : graphs.get(selected.registration);
  const drawn = graph?.snapshot != null;
  const settled = selected.state !== 'opening' && selected.state !== 'ready';
  return {
    path: selected.path,
    source,
    failure:
      settled && !drawn
        ? { code: selected.code ?? 'ORK_ERROR', message: selected.reason ?? '' }
        : null,
    opened: drawn,
  };
}

/**
 * Whether a checkout this legacy window is about to open on the daemon is a
 * migrated graph (`01M44WRMWZ`). Answered by the CLI's own routing over this
 * device's explicit associations; set by the mode gate where there is a
 * chassis to ask. A migrated checkout is refused — it is never opened on the
 * local daemon — and a check that cannot be answered refuses too.
 */
let migratedCheck: ((path: string) => Promise<RouteAnswer>) | null = null;

/** Test seam, and the gate's: install or clear the legacy window's migrated-graph check. */
export function setMigratedCheck(check: ((path: string) => Promise<RouteAnswer>) | null): void {
  migratedCheck = check;
}

/** The refusal for a migrated checkout in a legacy window, or null to open it as before. */
export async function migratedRefusal(path: string): Promise<{ code: string; message: string } | null> {
  if (migratedCheck === null) return null;
  let route: RouteAnswer;
  try {
    route = await migratedCheck(path);
  } catch (err) {
    const refusal = err as { code?: string; message?: string };
    return {
      code: refusal.code ?? 'ORK_ERROR',
      message: `whether ${path} is a migrated graph could not be checked (${refusal.message ?? String(err)}); it was not opened locally`,
    };
  }
  if (route.kind === 'local') return null;
  return {
    code: 'ORK_MIGRATED_GRAPH',
    message:
      `${path} is associated with migrated graph ${route.graphId} on service ${route.serviceId}, so it is not opened on the ` +
      'local daemon. Edit it from a window on remote profiles (`ork remote desktop direct`) or with the `ork` CLI.',
  };
}

/**
 * The window's connection: the legacy daemon, or remote profiles directly.
 *
 * Decided once per window from this device's explicit desktop mode (`ork
 * remote desktop`). With no chassis — browser development and the suites —
 * there is no mode to ask and the legacy connection is used, as before. A mode
 * that cannot be read is shown, with Retry; it never falls through to the
 * daemon on its own.
 */
export function OrkProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<DesktopMode | 'unknown' | { failed: string }>(() =>
    hasChassis() ? 'unknown' : 'legacy',
  );
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!hasChassis()) return;
    let disposed = false;
    const bridge = new RemoteGraphBridge(chassisRemoteNative().request);
    void bridge.mode().then(
      (answered) => {
        if (disposed) return;
        // A legacy window refuses migrated checkouts rather than opening them on the daemon.
        setMigratedCheck(answered === 'legacy' ? (path) => bridge.route({ checkout: path }) : null);
        setMode(answered);
      },
      (err: Error) => {
        if (!disposed) setMode({ failed: err.message });
      },
    );
    return () => {
      disposed = true;
    };
  }, [attempt]);
  if (mode === 'unknown') return <div className="h-full bg-ink-950" />;
  if (typeof mode === 'object') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-ink-950 text-xs text-ink-400">
        <div style={{ color: 'var(--color-danger)' }}>this window could not read how it reaches graphs</div>
        <div className="max-w-xl text-center">{mode.failed}</div>
        <div>nothing was started. `ork remote desktop` shows or sets it.</div>
        <button
          type="button"
          onClick={() => {
            setMode('unknown');
            setAttempt((n) => n + 1);
          }}
          className="rounded border border-ink-700 px-2 py-0.5 text-ink-200 hover:text-ink-50"
        >
          Retry
        </button>
      </div>
    );
  }
  if (mode === 'direct') return <DirectOrkProvider>{children}</DirectOrkProvider>;
  return <LegacyOrkProvider>{children}</LegacyOrkProvider>;
}

function LegacyOrkProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [build, setBuild] = useState<BuildManifest | null>(null);
  const [chassisBuild, setChassisBuild] = useState<string | null>(null);
  const [buildMismatch, setBuildMismatch] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);
  /** The open repositories. A ref beside the state because every hook below is
   *  created once and has to read the current list, not the one it closed over. */
  const [repos, setRepos] = useState<ReposState>(NO_REPOS);
  const reposRef = useRef<ReposState>(NO_REPOS);
  const [graphs, setGraphs] = useState<ReadonlyMap<string, RepoGraph>>(new Map());
  const graphsRef = useRef<ReadonlyMap<string, RepoGraph>>(graphs);
  const endpointRef = useRef<Endpoint | null>(null);
  const listenersRef = useRef(new Set<(event: ServerEvent) => void>());
  const handleRef = useRef<ConnectionHandle | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** The logical session this connection holds. A ref: every RPC reads it and
   *  nothing draws it. */
  const sessionRef = useRef<string | null>(null);
  /** The handle and the stream subscription this session holds per
   *  registration. Both die with the session and are taken again on reconnect. */
  const handlesRef = useRef(new Map<string, string>());
  const subsRef = useRef(new Map<string, string>());
  /** The Opens in flight, as `<session>|<key>`. A launch target arriving while
   *  the attach is walking the list would otherwise open one repository twice
   *  and leave a handle nothing ever gives back. */
  const openingRef = useRef(new Set<string>());
  /** Who asked for the newest open. The welcome page words boot and user
   *  differently, and that is the whole of what it is for. */
  const [source, setSource] = useState<LaunchSource>('boot');
  /**
   * Whether the stored arrangement has been read yet.
   *
   * Once per window lifetime, not once per connection: a reconnect takes a
   * fresh session and reopens what this window holds, and reading the stored
   * list again would put back a repository the reader has since closed.
   */
  const restoredRef = useRef(false);
  /**
   * The test-only device-state restore, started at mount: true once this
   * launch opted in and the arrangement was read from ClientPersistence — with
   * no daemon — and applied; false at once where the daemon adapter, the
   * production default, still reads it. Unsettled while an opted-in read is
   * failing, and attach waits on it before opening a session, so no repository
   * opens and no canvas or preference control exists over unread state.
   */
  const deviceRestoreRef = useRef<Promise<boolean>>(Promise.resolve(false));
  /**
   * Whether an explicit launch or Open target has been applied.
   *
   * "An explicit valid launch/Open target wins over restored selection"
   * (specification `01M21RJYQP`, decision 7). Set synchronously by the chassis
   * listener, so it holds whichever of the two arrives first: an explicit
   * target before the restore suppresses the restored selection, and one after
   * it selects over the top.
   */
  const explicitRef = useRef(false);
  /** The open list as last stored, so an unchanged list is not written again. */
  const storedListRef = useRef<string | null>(null);

  /**
   * Store the open list and the selection, together and only when they moved.
   *
   * Guarded three ways, and each guard is a way of writing something wrong:
   * before the stored list has been read this window would overwrite it with
   * whatever it happens to hold; while an Open is in flight the list is
   * missing the repository it is in the middle of adding; and an unchanged
   * list is a write that says nothing.
   */
  const persistOpenList = useCallback((repos: ReposState) => {
    if (!restoredRef.current || !settledForStorage(repos)) return;
    const list = openListOf(repos);
    const written = JSON.stringify(list);
    if (written === storedListRef.current) return;
    storedListRef.current = written;
    // No debounce: an open, a close and a select are deliberate and rare, and
    // a window killed 300 ms after one would come back having forgotten it.
    saveOpenList(list.open, list.selected);
  }, []);

  /** Write the open list, eagerly into the ref and then into the render. */
  const updateRepos = useCallback((change: (state: ReposState) => ReposState) => {
    const next = change(reposRef.current);
    if (next === reposRef.current) return;
    reposRef.current = next;
    persistOpenList(next);
    // The draft store and the tab registry key on the registration, and both
    // are read by lazy initializers that run while a component mounts — so the
    // scope moves here, synchronously, rather than in an effect that would run
    // after the first render of whatever the new selection mounted.
    setCurrentRepo(selectedRepo(next)?.registration ?? null);
    setRepos(next);
  }, [persistOpenList]);

  /** Hold what arrived for one repository, and re-derive its needs-me count. */
  const noteGraph = useCallback(
    (registration: string, snapshot: GraphSnapshot | null, info: OrkInfo | null) => {
      const previous = graphsRef.current.get(registration);
      const merged: RepoGraph = {
        snapshot: snapshot ?? previous?.snapshot ?? null,
        info: info ?? previous?.info ?? null,
      };
      const next = new Map(graphsRef.current);
      next.set(registration, merged);
      graphsRef.current = next;
      setGraphs(next);
      if (merged.snapshot === null) return;
      updateRepos((state) =>
        countRepo(state, registration, needsMeCount(merged.snapshot!, merged.info?.config ?? null)),
      );
    },
    [updateRepos],
  );

  const forgetGraph = useCallback((registration: string) => {
    if (!graphsRef.current.has(registration)) return;
    const next = new Map(graphsRef.current);
    next.delete(registration);
    graphsRef.current = next;
    setGraphs(next);
  }, []);

  /**
   * Open one repository on the live session, and follow it where asked.
   *
   * `session` is the session the caller was on. Everything after an await is
   * dropped when that is no longer the live one: a reply from a session this
   * window has abandoned names a handle that no longer exists, and applying it
   * would leave an entry pointing at nothing.
   */
  const openOnService = useCallback(
    async (key: string, path: string, session: string, follow: boolean) => {
      const endpoint = endpointRef.current;
      if (endpoint === null) return;
      const inFlight = `${session}|${key}`;
      if (openingRef.current.has(inFlight)) return;
      openingRef.current.add(inFlight);
      try {
        // A migrated graph's checkout never opens on the local daemon.
        const migrated = await migratedRefusal(path);
        if (migrated !== null) throw Object.assign(new Error(migrated.message), { code: migrated.code });
        if (sessionRef.current !== session) return;
        const repository = await rpcOver<RepoOpenResult>(endpoint, {
          op: 'repo.open',
          args: [{ checkout: path }],
          session,
        });
        if (sessionRef.current !== session) return;
        const registration = repository.registration.id;
        handlesRef.current.set(registration, repository.handle);
        // The stored view, read BEFORE this entry becomes ready — which is
        // what makes the tab store's lazy seed and the preference hook's read
        // the reader's own arrangement rather than a default they are about to
        // have replaced. A canvas cannot mount until the entry resolves, and
        // the entry does not resolve until this returns.
        try {
          await readView(registration);
        } catch (err) {
          // Only a store that refuses to mount over defaults throws here (the
          // device-state opt-in): the Open is refused below, so the handle it
          // took is given back now rather than held until the session ends.
          if (handlesRef.current.get(registration) === repository.handle) {
            handlesRef.current.delete(registration);
          }
          await rpcOver(endpoint, { op: 'repo.close', args: [repository.handle], session }).catch(
            () => {},
          );
          throw err;
        }
        if (sessionRef.current !== session) return;
        updateRepos((state) =>
          resolveRepo(state, key, {
            registration,
            path: repository.registration.checkout || path,
            name: repository.registration.displayName || repoName(path),
            state: repository.state,
            reason: repository.reason,
          }),
        );
        noteGraph(registration, null, repository.info);
        if (follow && !subsRef.current.has(registration)) {
          const id = handleRef.current?.subscribe(repository.handle);
          if (id !== undefined) subsRef.current.set(registration, id);
        }
      } catch (err) {
        if (sessionRef.current !== session) return;
        const refusal = refusalOf(err);
        updateRepos((state) => refuseRepo(state, key, refusal.code, refusal.message));
      } finally {
        openingRef.current.delete(inFlight);
      }
    },
    [noteGraph, updateRepos],
  );

  /**
   * Put back what this machine had open, from local state.
   *
   * Runs once, on the first attach of a window's life, before the loop that
   * opens the list — so the entries it adds are opened by that same loop and
   * there is no second open path to keep in step.
   *
   * The selection is the delicate half. "An explicit valid launch/Open target
   * wins over restored selection. Without one, use stored selection, including
   * its unavailable screen; if none, use the first open entry, otherwise the
   * welcome screen" (specification `01M21RJYQP`, decision 7) — so a target the
   * chassis has already delivered suppresses the stored one, and one that
   * arrives later selects over the top of it by its own Open.
   *
   * An entry tagged `legacy-recent` is restored exactly like a registration:
   * its recorded path is opened, and a path that resolves to nothing becomes
   * an entry in an unavailable state, which is the "missing legacy window can
   * still restore an unavailable screen" case rather than an exception to it.
   */
  const restoreArrangement = useCallback(
    (stored: ApplicationState) => {
      // Seeded from what was read, so the first settled list — which is the
      // same list — is not written straight back out.
      storedListRef.current = JSON.stringify({
        open: stored.open.map((entry) => ({ kind: entry.kind, id: entry.id })),
        selected: stored.selected,
      });
      updateRepos((state) => {
        let next = state;
        const keys = new Map<string, string>();
        for (const entry of stored.open) {
          if (entry.checkout === '') continue;
          const step = openRepo(next, entry.checkout);
          next = step.state;
          keys.set(`${entry.kind} ${entry.id}`, step.key);
        }
        if (explicitRef.current) return next;
        const wanted =
          stored.selected === null
            ? undefined
            : keys.get(`${stored.selected.kind} ${stored.selected.id}`);
        // Stored selection, then the first open entry, then the welcome screen
        // — which is what a null selection draws.
        const selected = wanted ?? next.open[0]?.key ?? null;
        return { ...next, selected };
      });
    },
    [updateRepos],
  );

  const openRepository = useCallback(
    (path: string) => {
      const step = openRepo(reposRef.current, path);
      updateRepos(() => step.state);
      // A duplicate of a live entry selected it; there is nothing to open, and
      // opening it again would take a second handle on one registration. A
      // duplicate of a refused one is a retry, and is opened like a new entry.
      if (!step.opens) return;
      const session = sessionRef.current;
      // No session yet: the entry is on the list at `opening`, and the attach
      // that comes with the connection opens everything on it.
      if (session !== null) void openOnService(step.key, path, session, true);
    },
    [openOnService, updateRepos],
  );

  const selectRepository = useCallback(
    (key: string) => updateRepos((state) => selectRepo(state, key)),
    [updateRepos],
  );

  const noteCloseFailure = useCallback(
    (key: string, reason: string) => updateRepos((state) => closeFailed(state, key, reason)),
    [updateRepos],
  );

  const closeRepository = useCallback(
    async (key: string) => {
      const entry = repoAt(reposRef.current, key);
      const registration = entry?.registration ?? null;
      if (registration !== null) {
        const subscription = subsRef.current.get(registration);
        if (subscription !== undefined) {
          handleRef.current?.unsubscribe(subscription);
          subsRef.current.delete(registration);
        }
        const handle = handlesRef.current.get(registration);
        const endpoint = endpointRef.current;
        const session = sessionRef.current;
        handlesRef.current.delete(registration);
        forgetGraph(registration);
        if (handle !== undefined && endpoint !== null && session !== null) {
          // Best effort. The handle dies with the session anyway, and a
          // service that will not take it back must not keep a repository the
          // reader has finished with on the list.
          try {
            // The handle rides in the arguments here, not in the envelope:
            // `repo.close` is the one repository op that *names* a handle
            // rather than being addressed by one.
            await rpcOver(endpoint, { op: 'repo.close', args: [handle], session });
          } catch {
            /* nothing to do here: the entry goes either way */
          }
        }
      }
      updateRepos((state) => closedRepo(state, key));
    },
    [forgetGraph, updateRepos],
  );

  // The chassis names the repository, now and whenever it changes: a launch, an
  // Open, or a second launch forwarding its target into this window. It is an
  // Open and never a reload — "do not reload the webview on repository switch"
  // (specification `01M21RJYQP`, decision 7).
  useEffect(() => {
    if (!hasChassis()) return;
    let disposed = false;
    const apply = (target: LaunchTarget) => {
      if (disposed) return;
      setSource(target.source);
      if (target.path === null) return;
      // Explicit, whichever order it arrives in relative to the restore: this
      // is a launch or an Open somebody asked for, and it beats what was
      // selected last time.
      explicitRef.current = true;
      const failure = target.failure;
      if (failure !== null) {
        // A target the chassis could not make a graph in is still an entry: it
        // is what the reader asked for, and the welcome page's failure zone is
        // where they answer it.
        const step = openRepo(reposRef.current, target.path);
        updateRepos(() => refuseRepo(step.state, step.key, failure.code, failure.message));
        return;
      }
      openRepository(target.path);
    };
    const stop = watchLaunchTarget(apply);
    return () => {
      disposed = true;
      void stop.then((off) => off());
    };
  }, [openRepository, updateRepos]);

  // A second launch onto a suppressed window counts as Reconnect, and the
  // chassis says so rather than deciding for the page.
  useEffect(() => {
    if (!hasChassis()) return;
    let disposed = false;
    const stop = listenForThisWindow<void>(RECONNECT_EVENT, () => {
      if (disposed) return;
      setStopped(null);
      setStatus('connecting');
      handleRef.current?.reconnect();
    });
    return () => {
      disposed = true;
      void stop.then((off) => off());
    };
  }, []);

  /**
   * Keep this session alive on the cadence the service asked for, and end the
   * previous timer: one connection, one heartbeat.
   */
  const keepAlive = useCallback((session: string, everyMs: number) => {
    if (heartbeatRef.current !== null) clearInterval(heartbeatRef.current);
    if (!(everyMs > 0)) return;
    heartbeatRef.current = setInterval(() => {
      const endpoint = endpointRef.current;
      if (endpoint === null || sessionRef.current !== session) return;
      // Best effort, and deliberately unawaited: a heartbeat that does not
      // arrive is a connection that is going anyway, and the socket's own drop
      // is what starts the retry.
      void rpcOver(endpoint, { op: 'session.heartbeat', session }).catch(() => {});
    }, everyMs);
  }, []);

  const rpcOn = useCallback(
    async <T,>(
      registration: string | null,
      op: ClientOp | ArrangementOp | 'session.close',
      args: unknown[] = [],
    ): Promise<T> => {
      const endpoint = endpointRef.current;
      if (!endpoint) throw new Error('not connected');
      const handle = handleFor(handlesRef.current, reposRef.current, registration);
      // Tagged with the connection generation it was sent in. A reply that
      // lands after a reconnect belongs to a session that is gone, and
      // applying it would write one repository's answer into whatever the
      // window is showing now — node IDs are not unique across repositories,
      // so "it looks like ours" is not a check.
      const sent = handleRef.current?.generation() ?? 0;
      const res = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${endpoint.token}`,
          // Every ordinary request names the build that sent it; the daemon
          // refuses one that names another, or none.
          [BUILD_HEADER]: appBuildId,
        },
        // The session, and — for anything but a global op — the handle. A
        // global op that carried one would be *rejected* rather than read as
        // a selection (specification `01M21RJYQP`, decision 4), so the two
        // are decided here rather than by the caller.
        body: JSON.stringify({
          op,
          args,
          ...(sessionRef.current === null ? {} : { session: sessionRef.current }),
          ...(GLOBAL.has(op) || handle === null ? {} : { handle }),
        }),
      });
      const body = (await res.json()) as RpcResponse;
      const abandoned = abandonedReply(op, sent, handleRef.current?.generation() ?? sent);
      if (abandoned !== null) throw abandoned;
      if (!body.ok) {
        // `details` travels with the refusal, not just the code and the prose:
        // a body conflict carries the competing text, and the draft that lost
        // reconciles against it in the same breath as the refusal rather than
        // one round trip later, during which it could move again
        // (`01M21W87H9`).
        throw Object.assign(new Error(body.error.message), {
          code: body.error.code,
          details: body.error.details,
        });
      }
      return body.result as T;
    },
    [],
  );


  /**
   * Point the arrangement at this connection, before anything can use it.
   *
   * Declared above the connection effect and registered in an effect of its
   * own so that ordering is not an accident: effects run in declaration order,
   * and the connection's first `state.read` goes out from inside the effect
   * below. `rpcOn` is stable — it closes over refs and nothing else — so this
   * runs once per window rather than once per broadcast.
   */
  useEffect(() => {
    setArrangementTransport(rpcOn as ArrangementRpc);
    return () => setArrangementTransport(null);
  }, [rpcOn]);

  /**
   * Test-only: a chassis launched with explicit device-state graph
   * associations moves the arrangement onto ClientPersistence and reads it
   * now, at mount, rather than after the daemon answers — so the stored
   * arrangement comes back with no daemon running (`01M44WRCFC`). Without
   * the opt-in this settles false at once and the daemon adapter reads the
   * arrangement in `attach`, exactly as before.
   */
  useEffect(() => {
    if (!hasChassis()) return;
    const claim = () => {
      if (restoredRef.current) return false;
      restoredRef.current = true;
      return true;
    };
    deviceRestoreRef.current = restoreFromTestDeviceState(
      chassisInvoke,
      () => reposRef.current,
      claim,
      restoreArrangement,
    ).then((started) => started.restored.then(() => started.optedIn));
  }, [restoreArrangement]);

  useEffect(() => {
    const handle = openConnection({
        discover: async () => {
          // Never memoized: every attempt asks the chassis to join again, so a
          // window coming back after a drop gets the endpoint of the service
          // that is running now rather than the one that went away.
          const endpoint = await discoverEndpoint();
          endpointRef.current = endpoint;
          setChassisBuild(endpoint.build ?? null);
          return endpoint;
        },
        attach: async () => {
          const endpoint = endpointRef.current;
          if (endpoint === null) return null;
          // Under the test-only device-state opt-in, nothing is opened until the
          // stored arrangement has been read and applied: a failing read keeps
          // this window at its banner and Retry, never on defaults.
          const deviceState = await deviceRestoreRef.current.catch(() => false);
          const opened = await rpcOver<SessionOpenResult>(endpoint, { op: 'session.open' });
          sessionRef.current = opened.session;
          setBuild({
            id: opened.build,
            revision: 'unknown',
            digest: '',
            builtAt: '',
            label: opened.build,
          });
          setBuildMismatch(null);
          // A fresh session holds nothing: "reconnect creates a new session,
          // reacquires each subscribed repository, and takes new snapshots"
          // (specification `01M21RJYQP`, decision 4).
          handlesRef.current = new Map();
          subsRef.current = new Map();
          openingRef.current = new Set();
          // "On launch, read application state first, restore the repository
          // list and tab snapshots, then load the selected graph" (decision
          // 7). First, and once per window: a reconnect reopens what this
          // window holds now, not what it started from.
          // Under the test-only device-state opt-in the arrangement is read at
          // mount, without the daemon, and only that read may restore it: one
          // that failed stays on the banner with Retry and the window is not
          // marked restored, so nothing here reads it again or writes over it.
          // The repositories a successful restore put back are reopened below.
          if (!deviceState) {
            if (!restoredRef.current) {
              restoredRef.current = true;
              const stored = await readState();
              if (stored !== null) restoreArrangement(stored);
            }
          }
          // Every repository this window has open is reacquired, in list
          // order. One that refuses is recorded and the next is still opened:
          // a failed repository may not stop the others coming back.
          for (const entry of reposRef.current.open) {
            await openOnService(entry.key, entry.path, opened.session, false);
          }
          // The subscriptions go out on the acknowledgement below, never here:
          // a stream that has not attached names no session.
          return { session: opened.session, handles: [] };
        },
        onEvent: (event) => {
          if (event.type === 'session.attached') {
            setStatus('online');
            setError(null);
            // Every repository this session holds a handle for, followed on
            // the stream it has just acknowledged. An unselected repository is
            // subscribed exactly like the selected one — that is what keeps
            // its attention count current — and only the selected one is drawn.
            for (const [registration, handle] of handlesRef.current) {
              if (subsRef.current.has(registration)) continue;
              const id = handleRef.current?.subscribe(handle);
              if (id !== undefined) subsRef.current.set(registration, id);
            }
            // "Heartbeat every 15 seconds and expire a session after 60
            // seconds without authenticated RPC or heartbeat" (specification
            // `01M21RJYQP`, decision 4). The cadence is the service's, off the
            // acknowledgement, so the two cannot drift — and it is kept even
            // though this page also does HTTP constantly, because a window
            // nobody is typing in does not.
            keepAlive(event.session, event.heartbeatMs);
          } else if (event.type === 'repo.snapshot') {
            noteGraph(event.registration, event.snapshot, event.info);
            setStatus('online');
            setError(null);
          } else if (event.type === 'repo.event') {
            noteGraph(event.registration, event.snapshot, null);
          } else if (event.type === 'repo.state') {
            // A state change is a fact about whether that graph can be served
            // at all, never about the window: a background repository that
            // fails leaves the selected one exactly where it was.
            updateRepos((state) =>
              stateOfRepo(state, event.registration, event.state, event.reason),
            );
          } else if (event.type === 'mismatch') {
            // The refusal in place of a hello. The socket is already closing,
            // and the retry underneath will keep getting the same answer — so
            // the message stays up rather than flickering with each attempt.
            setBuild(event.details.daemon.build === null ? null : {
              id: event.details.daemon.build,
              revision: 'unknown',
              digest: '',
              builtAt: '',
              label: event.details.daemon.build,
            });
            setBuildMismatch(event.message);
            setError(event.message);
            setStatus('offline');
          }
          for (const listener of listenersRef.current) listener(event);
        },
        onOffline: (message) => {
          setStatus('offline');
          if (message !== null) setError(message);
        },
        // The read the specification puts before any automatic restart. It
        // costs one chassis call per retry, on a connection that is already
        // down; a browser dev page has no chassis and is never suppressed.
        suppressed: async () => {
          const marker = await readServiceMarker();
          if (marker === null || !marker.suppressed) return null;
          return suppressionNotice(marker);
        },
        onSuppressed: (reason) => {
          setStatus('offline');
          setStopped(reason);
          setError(reason);
        },
      });
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      if (heartbeatRef.current !== null) clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
      handle.dispose();
    };
  }, [keepAlive, noteGraph, openOnService, restoreArrangement, updateRepos]);

  // Explicit Reconnect. It clears the chassis's suppression first — that is
  // what "only Reconnect clears their suppression" means — and only then asks
  // the socket loop to try again.
  const reconnect = useCallback(() => {
    setStopped(null);
    setStatus('connecting');
    void reconnectService().finally(() => handleRef.current?.reconnect());
  }, []);

  // Stable identity on purpose: unload handlers are registered once and must
  // not be torn down and re-added on every broadcast.
  const rpcOnUnload = useCallback(
    (op: ClientOp, args: unknown[] = [], registration?: string | null): boolean => {
      const endpoint = endpointRef.current;
      if (!endpoint) return false;
      const handle = handleFor(handlesRef.current, reposRef.current, registration);
      const url =
        `http://127.0.0.1:${endpoint.port}/rpc?token=${encodeURIComponent(endpoint.token)}` +
        // sendBeacon cannot set a header, so this page names its build the other
        // way the daemon accepts it.
        `&${BUILD_PARAM}=${encodeURIComponent(appBuildId)}`;
      const payload = JSON.stringify({
        op,
        args,
        ...(sessionRef.current === null ? {} : { session: sessionRef.current }),
        ...(GLOBAL.has(op) || handle === null ? {} : { handle }),
      });
      try {
        // sendBeacon is the transport browsers promise to drain after the
        // document dies, and it reports whether the request was accepted.
        if (navigator.sendBeacon(url, payload)) return true;
        // It refused. Both transports draw on the same per-origin keepalive
        // quota (64 KiB), so a body that was too large for one is too large for
        // the other — this only recovers refusals that were not about size, and
        // a body over the quota does not go out on this path at all. Nothing
        // here can be awaited or observed, so the send stays unconfirmed and
        // the next unload event is free to try it again.
        void fetch(url, { method: 'POST', body: payload, keepalive: true }).catch(() => {});
        return false;
      } catch {
        // Nothing left to try, and nothing to report to: the page is going.
        return false;
      }
    },
    [],
  );

  const selected = selectedRepo(repos);
  const selectedGraph =
    selected === null || selected.registration === null
      ? undefined
      : graphs.get(selected.registration);
  const repo = useMemo(() => repoViewOf(repos, graphs, source), [repos, graphs, source]);
  const rpc = useCallback(
    <T,>(op: ClientOp, args: unknown[] = []): Promise<T> => rpcOn<T>(null, op, args),
    [rpcOn],
  );

  const value = useMemo<OrkConnection>(
    () => ({
      status,
      error,
      info: selectedGraph?.info ?? null,
      repo,
      repos,
      graphs,
      build,
      chassisBuild,
      buildMismatch,
      stopped,
      reconnect,
      snapshot: selectedGraph?.snapshot ?? null,
      openRepository,
      selectRepository,
      closeRepository,
      noteCloseFailure,
      rpc,
      rpcOn,
      rpcOnUnload,
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
      answerNavigation: (result) => handleRef.current?.answerNavigation(result),
    }),
    [
      status,
      error,
      selectedGraph,
      repo,
      repos,
      graphs,
      build,
      chassisBuild,
      buildMismatch,
      stopped,
      reconnect,
      openRepository,
      selectRepository,
      closeRepository,
      noteCloseFailure,
      rpc,
      rpcOn,
      rpcOnUnload,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
