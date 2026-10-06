import { listenForThisWindow, type Unlisten } from '../data/chassis.js';
import { chassisInvoke } from '../launch/open.js';

/**
 * The chassis commands a window uses for migrated graphs (`01M44WRMWZ`), and
 * the one event their stream lines arrive on.
 *
 * Every graph request is one `remote_graph` command: the chassis runs the
 * CLI's `remote-graph bridge`, which looks the key up in the OS credential
 * store and makes the authenticated request. A stream is a long-lived
 * `remote-graph stream` process the chassis holds; its lines come back on
 * `ork:remote-stream`, scoped to this window and tagged with the stream's
 * number. The page never sees a key or a stream ticket — only answers and
 * frames.
 */

export const REMOTE_STREAM_EVENT = 'ork:remote-stream';

export interface RemoteNative {
  /** One bridge request; rejects with the CLI's error object (or the bridge's). */
  request(request: Record<string, unknown>): Promise<unknown>;
  openStream(profileId: string): Promise<number>;
  sendStream(stream: number, frame: unknown): Promise<void>;
  closeStream(stream: number): Promise<void>;
  /** Every stream line for this window, as it arrives. */
  onStreamLine(listener: (stream: number, line: string) => void): Promise<Unlisten>;
}

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export function chassisRemoteNative(invoke: Invoke = chassisInvoke): RemoteNative {
  return {
    request: (request) => invoke('remote_graph', { request }),
    openStream: async (profileId) => Number(await invoke('remote_stream_open', { profileId })),
    sendStream: async (stream, frame) => {
      await invoke('remote_stream_send', { stream, frame });
    },
    closeStream: async (stream) => {
      await invoke('remote_stream_close', { stream });
    },
    onStreamLine: (listener) =>
      listenForThisWindow<{ stream: number; line: string }>(REMOTE_STREAM_EVENT, (payload) =>
        listener(payload.stream, payload.line),
      ),
  };
}
