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
  BuildManifest,
  ClientOp,
  GraphSnapshot,
  OrkInfo,
  RepoOpenResult,
  RpcResponse,
  ServerEvent,
  SessionOpenResult,
} from '@ork/core/types';
import { appBuildId } from './buildManifest';
import { hasChassis, listenForThisWindow, type Unlisten } from './chassis';
import { readServiceMarker, reconnectService, suppressionNotice } from './serviceMarker';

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
      const subscribe = (handle: string, id: string) => {
        tracked.set(id, { id, handle, sequence: -1 });
        send({ type: 'subscribe', id, handle });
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

export interface OrkConnection {
  status: ConnectionStatus;
  error: string | null;
  info: OrkInfo | null;
  /** The repository this window shows, and how opening it went. */
  repo: RepoView;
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
  snapshot: GraphSnapshot | null;
  rpc: <T>(op: ClientOp, args?: unknown[]) => Promise<T>;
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
  rpcOnUnload: (op: ClientOp, args?: unknown[]) => boolean;
  /** Structured session/pty events fan out to subscribers (steps 5–6). */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
}

const Ctx = createContext<OrkConnection | null>(null);

export function useOrk(): OrkConnection {
  const value = useContext(Ctx);
  if (!value) throw new Error('useOrk outside OrkProvider');
  return value;
}

/** The ops that take no repository handle: the daemon refuses one on them. */
const GLOBAL = new Set<string>(GLOBAL_OPS);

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
async function watchLaunchTarget(onTarget: (target: LaunchTarget) => void): Promise<Unlisten> {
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
 * The provider's own `rpc` needs a session and a handle to send; these two
 * calls are how it gets them, so they cannot go through it.
 */
async function rpcOver<T>(
  endpoint: Endpoint,
  request: { op: string; args?: unknown[]; session?: string },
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

export function OrkProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<OrkInfo | null>(null);
  const [build, setBuild] = useState<BuildManifest | null>(null);
  const [chassisBuild, setChassisBuild] = useState<string | null>(null);
  const [buildMismatch, setBuildMismatch] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
  const [repo, setRepo] = useState<RepoView>(() => ({
    ...initialTarget(),
    opened: false,
  }));
  const endpointRef = useRef<Endpoint | null>(null);
  const listenersRef = useRef(new Set<(event: ServerEvent) => void>());
  const handleRef = useRef<ConnectionHandle | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** The logical session this connection holds, and the repository handle on
   *  it. Refs rather than state: every RPC reads them, and neither is drawn. */
  const sessionRef = useRef<string | null>(null);
  const repoHandleRef = useRef<string | null>(null);
  /** The target the next attach will open. Kept in a ref beside the state so
   *  the attach hook — which is created once — always reads the current one. */
  const targetRef = useRef<LaunchTarget>(initialTarget());

  // The chassis names the repository, now and whenever it changes: a launch, an
  // Open, or a second launch forwarding its target into this window.
  useEffect(() => {
    if (!hasChassis()) return;
    let disposed = false;
    const apply = (target: LaunchTarget) => {
      if (disposed) return;
      const changed = target.path !== targetRef.current.path;
      targetRef.current = target;
      setRepo((current) => ({ ...target, opened: changed ? false : current.opened }));
      // A target that changed is a repository this connection has no handle
      // for: take a fresh session, open the new one, resubscribe. That is the
      // reconnect decision 4 describes, and there is nothing cheaper that is
      // also correct.
      if (changed) {
        repoHandleRef.current = null;
        setSnapshot(null);
        setInfo(null);
        handleRef.current?.reconnect();
      }
    };
    const stop = watchLaunchTarget(apply);
    return () => {
      disposed = true;
      void stop.then((off) => off());
    };
  }, []);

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
          const target = targetRef.current;
          if (target.path === null) {
            // A window with no repository still holds a live session on a live
            // service. It has nothing to subscribe to, and that is the welcome
            // page rather than a failure.
            repoHandleRef.current = null;
            return { session: opened.session, handles: [] };
          }
          try {
            const repository = await rpcOver<RepoOpenResult>(endpoint, {
              op: 'repo.open',
              args: [{ checkout: target.path }],
              session: opened.session,
            });
            repoHandleRef.current = repository.handle;
            setInfo(repository.info);
            setRepo((current) => ({ ...current, failure: null }));
            return { session: opened.session, handles: [repository.handle] };
          } catch (err) {
            // A repository the service will not serve is not a transport
            // failure: the session stays attached, and the reader gets the
            // refusal — an offer to create the graph, or the reason.
            const refusal = err as Error & { code?: string };
            repoHandleRef.current = null;
            setRepo((current) => ({
              ...current,
              opened: false,
              failure: { code: refusal.code ?? 'ORK_ERROR', message: refusal.message },
            }));
            return { session: opened.session, handles: [] };
          }
        },
        onEvent: (event) => {
          if (event.type === 'session.attached') {
            setStatus('online');
            setError(null);
            // "Heartbeat every 15 seconds and expire a session after 60
            // seconds without authenticated RPC or heartbeat" (specification
            // `01M21RJYQP`, decision 4). The cadence is the service's, off the
            // acknowledgement, so the two cannot drift — and it is kept even
            // though this page also does HTTP constantly, because a window
            // nobody is typing in does not.
            keepAlive(event.session, event.heartbeatMs);
          } else if (event.type === 'repo.snapshot') {
            setInfo(event.info);
            setSnapshot(event.snapshot);
            setRepo((current) => ({ ...current, opened: true, failure: null }));
            setStatus('online');
            setError(null);
          } else if (event.type === 'repo.event') {
            setSnapshot(event.snapshot);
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
  }, [keepAlive]);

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
  const rpcOnUnload = useCallback((op: ClientOp, args: unknown[] = []): boolean => {
    const endpoint = endpointRef.current;
    if (!endpoint) return false;
    const url =
      `http://127.0.0.1:${endpoint.port}/rpc?token=${encodeURIComponent(endpoint.token)}` +
      // sendBeacon cannot set a header, so this page names its build the other
      // way the daemon accepts it.
      `&${BUILD_PARAM}=${encodeURIComponent(appBuildId)}`;
    const payload = JSON.stringify({
      op,
      args,
      ...(sessionRef.current === null ? {} : { session: sessionRef.current }),
      ...(GLOBAL.has(op) || repoHandleRef.current === null
        ? {}
        : { handle: repoHandleRef.current }),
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
  }, []);

  const value = useMemo<OrkConnection>(
    () => ({
      status,
      error,
      info,
      repo,
      build,
      chassisBuild,
      buildMismatch,
      stopped,
      reconnect,
      snapshot,
      rpc: async <T,>(op: ClientOp, args: unknown[] = []): Promise<T> => {
        const endpoint = endpointRef.current;
        if (!endpoint) throw new Error('not connected');
        // Tagged with the connection generation it was sent in. A reply that
        // lands after a reconnect belongs to a session that is gone, and
        // applying it would write one repository's answer into whatever the
        // window is showing now — node IDs are not unique across
        // repositories, so "it looks like ours" is not a check.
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
            ...(GLOBAL.has(op) || repoHandleRef.current === null
              ? {}
              : { handle: repoHandleRef.current }),
          }),
        });
        const body = (await res.json()) as RpcResponse;
        const abandoned = abandonedReply(op, sent, handleRef.current?.generation() ?? sent);
        if (abandoned !== null) throw abandoned;
        if (!body.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
        return body.result as T;
      },
      rpcOnUnload,
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
    }),
    [status, error, info, repo, build, chassisBuild, buildMismatch, stopped, reconnect, snapshot, rpcOnUnload],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
