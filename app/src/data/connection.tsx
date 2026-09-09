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
import type {
  BuildManifest,
  ClientOp,
  GraphSnapshot,
  OrkInfo,
  RpcResponse,
  ServerEvent,
} from '@ork/core/types';
import { appBuildId } from './buildManifest';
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

async function discoverEndpoint(): Promise<Endpoint> {
  const params = new URLSearchParams(window.location.search);
  const fromParams = params.get('port');
  if (fromParams) return { port: Number(fromParams), token: params.get('token') ?? '' };

  if ('__TAURI_INTERNALS__' in window) {
    const { invoke } = await import('@tauri-apps/api/core');
    const endpoint = await invoke<Endpoint | null>('daemon_endpoint');
    if (endpoint) return endpoint;
    throw new Error('chassis is up but the daemon gave it no endpoint');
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
 * What this connection attaches with, when the service it is talking to has a
 * session surface: the logical session, and the repository handles to
 * subscribe on the stream once it is acknowledged.
 *
 * Null means the per-repository daemon the chassis still spawns, which says
 * `hello` with its one graph and knows nothing about sessions. That path goes
 * away when the chassis joins the shared daemon (`01M21W8639`); until then
 * both are live and the difference is exactly this hook answering or not.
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

const RETRY_AFTER_CLOSE = 1500;
const RETRY_AFTER_DISCOVERY = 2500;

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
  const again = async (after: number) => {
    const reason = (await hooks.suppressed?.()) ?? null;
    if (disposed) return;
    if (reason !== null) {
      halted = true;
      hooks.onSuppressed?.(reason);
      return;
    }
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
        void again(RETRY_AFTER_CLOSE);
      };
      socket.onerror = () => socket.close();
    } catch (err) {
      if (!current()) return;
      hooks.onOffline((err as Error).message);
      void again(RETRY_AFTER_DISCOVERY);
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

export interface OrkConnection {
  status: ConnectionStatus;
  error: string | null;
  info: OrkInfo | null;
  /** The daemon's manifest, from the `hello` frame. Null until it arrives. */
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

export function OrkProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<OrkInfo | null>(null);
  const [build, setBuild] = useState<BuildManifest | null>(null);
  const [chassisBuild, setChassisBuild] = useState<string | null>(null);
  const [buildMismatch, setBuildMismatch] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
  const endpointRef = useRef<Endpoint | null>(null);
  const listenersRef = useRef(new Set<(event: ServerEvent) => void>());
  const handleRef = useRef<ConnectionHandle | null>(null);

  useEffect(() => {
    const handle = openConnection({
        discover: async () => {
          const endpoint = endpointRef.current ?? (await discoverEndpoint());
          endpointRef.current = endpoint;
          setChassisBuild(endpoint.build ?? null);
          return endpoint;
        },
        onEvent: (event) => {
          if (event.type === 'hello') {
            setInfo(event.info);
            // The daemon names itself on every connection, so a relaunch that
            // brought up a different build is reflected without a reload.
            setBuild(event.manifest);
            setBuildMismatch(null);
            setSnapshot(event.snapshot);
            setStatus('online');
            setError(null);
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
          } else if (event.type === 'graph') {
            setSnapshot(event.snapshot);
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
      handle.dispose();
    };
  }, []);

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
    const payload = JSON.stringify({ op, args });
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
          body: JSON.stringify({ op, args }),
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
    [status, error, info, build, chassisBuild, buildMismatch, stopped, reconnect, snapshot, rpcOnUnload],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
