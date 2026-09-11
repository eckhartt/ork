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
}

/** Payloads waiting to go out, one per key. */
const pending = new Map<string, Pending>();
/**
 * Sends that are out and not yet answered, one per key.
 *
 * Kept beside the queue rather than on its entries, because a key's entry
 * leaves the queue when its send goes out and a newer entry may arrive under
 * the same key while it is away. Anything that asks "is this key stored?" — a
 * flush, a close, the banner — has to see the send that is still out, not only
 * what is waiting behind it: "never report persistence before
 * acknowledgement". And a send that goes out for a key waits on the one
 * already out, whichever entry it came from, so two writes of one key never
 * cross on the wire.
 */
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let failure: string | null = null;

/** The keys that are not yet acknowledged: waiting, out, or both. */
function unacknowledged(): Set<string> {
  return new Set([...pending.keys(), ...inFlight.keys()]);
}

/**
 * A snapshot object, replaced whenever anything changes.
 *
 * `useSyncExternalStore` compares by identity, so the value has to be stable
 * between changes: recomputing it per read would re-render on every frame.
 */
export interface SaveState {
  /** The error the reader is shown, or null when everything landed. */
  error: string | null;
  /** How many keys are not yet acknowledged — waiting to go, or out. */
  pending: number;
}

let snapshot: SaveState = { error: null, pending: 0 };

function publish(): void {
  snapshot = { error: failure, pending: unacknowledged().size };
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
  const entry: Pending = { payload, send, timer: null };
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

/**
 * Send what is waiting under `key`, once whatever is already out for it has
 * been answered.
 *
 * Only one send per key is ever out. A payload queued while one is away waits
 * for it rather than racing it: two writes of one key crossing on the wire
 * could land in either order, and the later value must win. The wait is on
 * the flight in the map and not on anything the entry carries, so it holds
 * for an entry queued *after* the send went out as much as for one queued
 * before — and it holds for a caller with nothing queued at all, which is how
 * a flush waits for a send that is already on its way.
 */
async function run(key: string): Promise<void> {
  const prior = inFlight.get(key);
  if (prior !== undefined) {
    await prior;
    // Whatever is pending *now* is what goes next, which may be the payload
    // this call was made for, a newer one that replaced it, or nothing.
    return run(key);
  }
  const entry = pending.get(key);
  if (entry === undefined) return;
  if (entry.timer != null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  const payload = entry.payload;
  const send = entry.send;
  // Off the queue before the send: a payload queued while this is in flight is
  // a new entry, and putting this one back on failure must not overwrite it.
  pending.delete(key);

  // The bookkeeping is inside the flight, not after it, so that everything
  // awaiting the flight — a flush, a later send of this key — resumes with the
  // answer already recorded. The send is reached through a resolved promise so
  // that a `send` which throws synchronously is a failed flight like any other.
  const flight: Promise<void> = Promise.resolve()
    .then(() => send(payload))
    .then(
      () => {
        if (inFlight.get(key) === flight) inFlight.delete(key);
        // Nothing left waiting or out, anywhere: the reader's arrangement is
        // stored, and the error goes with it.
        if (failure !== null && pending.size === 0 && inFlight.size === 0) failure = null;
        publish();
      },
      (err: unknown) => {
        if (inFlight.get(key) === flight) inFlight.delete(key);
        // Put it back, unless something newer took the key — the newer
        // payload is the state as it is now, and that is what a Retry should
        // send.
        if (!pending.has(key)) pending.set(key, { payload, send, timer: null });
        failure = messageOf(err);
        publish();
      },
    );
  inFlight.set(key, flight);
  publish();
  await flight;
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
 *
 * A send that is already out counts as waiting: the flush resolves when it
 * has been answered, not when it was started. A quit that returned while a
 * write was still on the wire would be reporting persistence before
 * acknowledgement.
 */
export async function flushSaves(keys?: readonly string[]): Promise<void> {
  const open = unacknowledged();
  const targets = keys === undefined ? [...open] : keys.filter((key) => open.has(key));
  await Promise.all(targets.map((key) => run(key)));
}

/** Every save still waiting goes out again. The reader asked. */
export async function retrySaves(): Promise<void> {
  failure = null;
  publish();
  await flushSaves();
}

/**
 * Whether anything under these keys is not yet acknowledged — a close's
 * question. A send that is out and unanswered is a yes.
 */
export function hasPending(keys?: readonly string[]): boolean {
  const open = unacknowledged();
  if (keys === undefined) return open.size > 0;
  return keys.some((key) => open.has(key));
}

/**
 * Drop every pending payload — the arrangement half of Quit and discard.
 *
 * "Discard applies to remaining in-memory state only and does not undo
 * acknowledged graph/SQLite writes" (specification `01M21RJYQP`, decision 7),
 * and that is exactly the reach of this: the queue is in-memory by
 * construction, a payload that was acknowledged left it at the acknowledgement,
 * and nothing here can reach the daemon at all. A send already in flight is not
 * cancelled either — it may land, and a landed write is one the reader keeps.
 */
export function discardPendingSaves(): void {
  for (const entry of pending.values()) if (entry.timer != null) clearTimeout(entry.timer);
  pending.clear();
  failure = null;
  publish();
}

/** Forget everything. Tests only: a module-scope queue outlives a test file. */
export function resetSaves(): void {
  for (const entry of pending.values()) if (entry.timer != null) clearTimeout(entry.timer);
  pending.clear();
  // A flight left over from another test settles into a map that no longer
  // holds it, and does nothing.
  inFlight.clear();
  failure = null;
  publish();
}
