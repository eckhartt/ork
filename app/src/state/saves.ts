/**
 * The pending-save scheduler: one debounce, one error, one Retry.
 *
 * Every durable write this window makes goes through here, and the rules it
 * enforces are decision 6's, in as many words:
 *
 * > Debounce view snapshots and continuous pane gestures by 300 ms;
 * > checkbox/toggle and open/close/select operations commit without debounce.
 * > Flush pending snapshots on explicit repository close and UI close. Show a
 * > visible state-save error on failed persistence, retain pending state in
 * > memory, and offer Retry. Never report persistence before acknowledgement…
 *
 * The shape that makes those one mechanism rather than four: a **key** names a
 * thing that is saved (the preferences, the open list, one repository's tabs),
 * a key holds at most one pending payload, and a newer payload replaces an
 * older one for the same key rather than queueing behind it. Nobody wants the
 * divider's intermediate positions written; they want where it ended up.
 *
 * A failed send puts its payload back and raises the error. It is *not*
 * retried on a timer: an automatic retry loop against a service that is down
 * spends the reader's battery to tell them nothing, and the specification asks
 * for a visible error and a Retry rather than for optimism. What the failure
 * never does is throw the payload away — the arrangement stays in memory, and
 * Retry sends the state as it is now.
 *
 * No React here. `useSaveState` in `SaveBanner.tsx` is the binding.
 */

/** What a view snapshot and a continuous pane gesture wait for. */
export const SAVE_DEBOUNCE_MS = 300;

/** What a toggle, an open, a close and a select wait for. */
export const IMMEDIATE = 0;

type Send = (payload: unknown) => Promise<unknown>;

interface Pending {
  payload: unknown;
  send: Send;
  timer: ReturnType<typeof setTimeout> | null;
  /** True while its send is in flight, so a flush can wait for it. */
  inFlight: Promise<void> | null;
}

const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
let failure: string | null = null;

/**
 * A snapshot object, replaced whenever anything changes.
 *
 * `useSyncExternalStore` compares by identity, so the value has to be stable
 * between changes: recomputing it per read would re-render on every frame.
 */
export interface SaveState {
  /** The error the reader is shown, or null when everything landed. */
  error: string | null;
  /** How many keys are waiting — what a Retry would send. */
  pending: number;
}

let snapshot: SaveState = { error: null, pending: 0 };

function publish(): void {
  snapshot = { error: failure, pending: pending.size };
  for (const listener of listeners) listener();
}

export function subscribeSaves(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function saveState(): SaveState {
  return snapshot;
}

/** The payload waiting under this key, for a caller that merges into it. */
export function pendingPayload(key: string): unknown {
  return pending.get(key)?.payload;
}

/**
 * Queue a payload under `key`, to go out after `debounceMs`.
 *
 * A second call under the same key before it goes replaces the payload and
 * restarts the wait. That is the debounce and the coalescing at once: a
 * divider dragged across the window is one write, of where it stopped.
 */
export function queueSave(key: string, payload: unknown, send: Send, debounceMs: number): void {
  const existing = pending.get(key);
  if (existing?.timer != null) clearTimeout(existing.timer);
  const entry: Pending = { payload, send, timer: null, inFlight: existing?.inFlight ?? null };
  pending.set(key, entry);
  if (debounceMs <= 0) {
    void run(key);
  } else {
    entry.timer = setTimeout(() => {
      void run(key);
    }, debounceMs);
  }
  publish();
}

async function run(key: string): Promise<void> {
  const entry = pending.get(key);
  if (entry === undefined) return;
  if (entry.timer != null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  // Only one send per key in flight. A newer payload queued while this one is
  // out waits for it rather than racing it: two writes of one key crossing on
  // the wire could land in either order, and the later value must win.
  if (entry.inFlight !== null) {
    await entry.inFlight;
    // Whatever is pending *now* is what goes next, which may be this payload
    // or a newer one that replaced it.
    return run(key);
  }

  const payload = entry.payload;
  const send = entry.send;
  // Off the queue before the send: a payload queued while this is in flight is
  // a new entry, and putting this one back on failure must not overwrite it.
  pending.delete(key);
  publish();

  const flight = (async () => {
    try {
      await send(payload);
      // Nothing left waiting anywhere: the reader's arrangement is stored, and
      // the error goes with it.
      if (failure !== null && pending.size === 0) {
        failure = null;
        publish();
      }
    } catch (err) {
      // Put it back, unless something newer took the key — the newer payload
      // is the state as it is now, and that is what a Retry should send.
      if (!pending.has(key)) {
        pending.set(key, { payload, send, timer: null, inFlight: null });
      }
      failure = messageOf(err);
      publish();
    }
  })();
  entry.inFlight = flight;
  // The entry is off the map, so a caller that re-queued this key while the
  // send was out has its own entry; give that one the flight to wait on.
  const successor = pending.get(key);
  if (successor !== undefined) successor.inFlight = flight;
  await flight;
  const after = pending.get(key);
  if (after?.inFlight === flight) after.inFlight = null;
}

function messageOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message === '' ? 'the arrangement could not be saved' : message;
}

/**
 * Send everything waiting, now, and wait for the answers.
 *
 * What "flush pending snapshots on explicit repository close and UI close"
 * means, and it is deliberately *not* a retry: a flush that failed leaves its
 * payload pending and the error up, which is what keeps a window open with a
 * Retry rather than closing over an arrangement nobody stored.
 *
 * `keys` narrows it to one repository's saves for a repository close.
 */
export async function flushSaves(keys?: readonly string[]): Promise<void> {
  const targets = keys === undefined ? [...pending.keys()] : keys.filter((key) => pending.has(key));
  await Promise.all(targets.map((key) => run(key)));
}

/** Every save still waiting goes out again. The reader asked. */
export async function retrySaves(): Promise<void> {
  failure = null;
  publish();
  await flushSaves();
}

/** Whether anything under these keys is still waiting — a close's question. */
export function hasPending(keys?: readonly string[]): boolean {
  if (keys === undefined) return pending.size > 0;
  return keys.some((key) => pending.has(key));
}

/** Forget everything. Tests only: a module-scope queue outlives a test file. */
export function resetSaves(): void {
  for (const entry of pending.values()) if (entry.timer != null) clearTimeout(entry.timer);
  pending.clear();
  failure = null;
  publish();
}
