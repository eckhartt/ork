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
import type { ClientOp, GraphSnapshot, OrkInfo, RpcResponse, ServerEvent } from '@ork/core/types';

/**
 * The daemon API is the sole data plane (design decision 15); the webview
 * reaches it over the loopback listener the daemon opens for the UI, found
 * via (in order): URL params (?port&token — browser dev against a manual
 * daemon), the Tauri chassis command, or Vite env.
 */
export interface Endpoint {
  port: number;
  token: string;
}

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

export interface OrkConnection {
  status: ConnectionStatus;
  error: string | null;
  info: OrkInfo | null;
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
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
  const endpointRef = useRef<Endpoint | null>(null);
  const listenersRef = useRef(new Set<(event: ServerEvent) => void>());

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      try {
        const endpoint = endpointRef.current ?? (await discoverEndpoint());
        endpointRef.current = endpoint;
        ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/ws?token=${endpoint.token}`);
        ws.onmessage = (msg) => {
          const event = JSON.parse(msg.data as string) as ServerEvent;
          if (event.type === 'hello') {
            setInfo(event.info);
            setSnapshot(event.snapshot);
            setStatus('online');
            setError(null);
          } else if (event.type === 'graph') {
            setSnapshot(event.snapshot);
          }
          for (const listener of listenersRef.current) listener(event);
        };
        ws.onclose = () => {
          if (disposed) return;
          setStatus('offline');
          retry = setTimeout(connect, 1500);
        };
        ws.onerror = () => ws?.close();
      } catch (err) {
        if (disposed) return;
        setStatus('offline');
        setError((err as Error).message);
        retry = setTimeout(connect, 2500);
      }
    };
    void connect();
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, []);

  // Stable identity on purpose: unload handlers are registered once and must
  // not be torn down and re-added on every broadcast.
  const rpcOnUnload = useCallback((op: ClientOp, args: unknown[] = []): boolean => {
    const endpoint = endpointRef.current;
    if (!endpoint) return false;
    const url = `http://127.0.0.1:${endpoint.port}/rpc?token=${encodeURIComponent(endpoint.token)}`;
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
      snapshot,
      rpc: async <T,>(op: ClientOp, args: unknown[] = []): Promise<T> => {
        const endpoint = endpointRef.current;
        if (!endpoint) throw new Error('not connected');
        const res = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${endpoint.token}`,
          },
          body: JSON.stringify({ op, args }),
        });
        const body = (await res.json()) as RpcResponse;
        if (!body.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
        return body.result as T;
      },
      rpcOnUnload,
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
    }),
    [status, error, info, snapshot, rpcOnUnload],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
