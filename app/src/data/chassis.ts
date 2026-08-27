/**
 * The two things every page needs from the chassis before it can talk to it at
 * all: whether there is one, and how to hear an event meant for THIS window.
 *
 * Both were open-coded per caller while the app was one window. With a
 * workspace per window (decision `01M11DYFC3`) the second one stopped being a
 * detail: a listener registered the ordinary way hears every window's events,
 * because a Tauri listener with the default `Any` target matches whatever the
 * emitter aimed at. So window A's flush ask would land on window B, and B
 * would save and report for an operation it is not part of — the chassis would
 * see the wrong window answer and let the wrong window go.
 */

/** Whether there is a chassis to ask. Browser dev has none. */
export const hasChassis = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** What a listener hands back: the way to stop listening. */
export type Unlisten = () => void;

/**
 * Listen for `event`, but only for the ones addressed to this window.
 *
 * The target is the pair to the chassis's `emit_to(label, …)`: the label makes
 * this listener an `AnyLabel` one, which the filter can then exclude. Without
 * it the listener is `Any`, and `Any` is matched unconditionally — the filter
 * on the emitting side never gets to run.
 *
 * `getCurrentWindow` reads the label out of the webview's own metadata, so
 * this costs no IPC and needs no permission.
 */
export async function listenForThisWindow<T>(
  event: string,
  onEvent: (payload: T) => void,
): Promise<Unlisten> {
  const [{ listen }, { getCurrentWindow }] = await Promise.all([
    import('@tauri-apps/api/event'),
    import('@tauri-apps/api/window'),
  ]);
  return listen<T>(event, (received) => onEvent(received.payload), {
    target: getCurrentWindow().label,
  });
}
