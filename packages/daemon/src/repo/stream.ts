import {
  ORK_NOT_ATTACHED,
  ORK_SESSION_INVALID,
  ORK_STREAM_SUPERSEDED,
  type ServerEvent,
} from '@ork/core';
import type { RepositoryContext } from './context.js';

/**
 * The event stream: one attached WebSocket generation of one logical session.
 *
 * A session permits exactly one live generation. Attaching a replacement
 * invalidates the older stream *before it can deliver* anything else
 * (specification `01M21RJYQP`, decision 4), which is why invalidation is a
 * method here rather than a flag the sender checks: the moment it runs, every
 * later `send` on this object is a no-op, whatever else still holds a
 * reference to it.
 *
 * The stream owns its subscriptions because they die with it. "Session expiry
 * removes handles and subscriptions but does not cancel accepted operations":
 * dropping a subscription is unregistering a listener, and there is nothing to
 * cancel.
 */

/** Where a stream's frames go. The WebSocket, or a test's recorder. */
export interface StreamSink {
  send(frame: string): void;
  close(): void;
}

/**
 * One repository subscription on one stream.
 *
 * `sequence` is the last sequence this subscription delivered, so the daemon's
 * own frames are strictly increasing by construction rather than by hope; the
 * client checks the same thing from its side and resubscribes on a gap.
 */
export interface Subscription {
  id: string;
  handle: string;
  registration: string;
  context: RepositoryContext;
  sequence: number;
  /** Detach this subscription from its context. Idempotent. */
  release: () => void;
}

export class EventStream {
  private open = true;
  private readonly subs = new Map<string, Subscription>();
  /**
   * Called once when this stream stops being live, however it stopped.
   *
   * A navigation in flight is waiting on this window's answer, and a window
   * that went away is never going to send one: "a vanished UI or
   * acknowledgement timeout returns unknown delivery rather than claiming
   * navigation" (specification `01M21RJYQP`, decision 8). Without this the
   * caller would wait out the full five seconds to learn something the daemon
   * already knew.
   */
  private readonly closers = new Set<() => void>();

  constructor(
    readonly generation: number,
    readonly session: string,
    /** Did this stream arrive on the loopback UI listener? */
    readonly ui: boolean,
    private readonly sink: StreamSink,
    /** Called once when this stream stops being the session's live one. */
    private readonly onClosed: (stream: EventStream) => void,
  ) {}

  get live(): boolean {
    return this.open;
  }

  /** Send one frame, or drop it because this stream is no longer anybody's. */
  send(event: ServerEvent): boolean {
    if (!this.open) return false;
    this.sink.send(JSON.stringify(event));
    return true;
  }

  /** Run `on` when this stream ends. Answers with the way to take it back. */
  onClose(on: () => void): () => void {
    if (!this.open) {
      on();
      return () => {};
    }
    this.closers.add(on);
    return () => this.closers.delete(on);
  }

  private closed(): void {
    for (const on of [...this.closers]) on();
    this.closers.clear();
  }

  subscribe(subscription: Subscription): void {
    this.subs.set(subscription.id, subscription);
  }

  get(id: string): Subscription | undefined {
    return this.subs.get(id);
  }

  unsubscribe(id: string): boolean {
    const subscription = this.subs.get(id);
    if (subscription === undefined) return false;
    subscription.release();
    this.subs.delete(id);
    return true;
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }

  /** Every subscription on this stream, as a snapshot of the map. */
  get subscriptions(): Subscription[] {
    return [...this.subs.values()];
  }

  /**
   * Refuse something on this stream without ending it — an unknown handle, a
   * subscription command that arrived before the attach.
   */
  refuse(code: string, message: string, subscription: string | null = null): void {
    this.send({
      type: 'stream.invalid',
      code,
      message,
      generation: this.open ? this.generation : null,
      subscription,
    });
  }

  /**
   * End this stream: tell it why, drop its subscriptions, close the socket.
   *
   * The order matters. `open` goes false first, so nothing queued behind this
   * can deliver an event on a stream the client has been told to abandon; the
   * refusal is sent past that gate deliberately, because it is the one frame a
   * superseded stream is still owed.
   */
  invalidate(code: string, message: string): void {
    if (!this.open) return;
    this.send({
      type: 'stream.invalid',
      code,
      message,
      generation: this.generation,
      subscription: null,
    });
    this.open = false;
    for (const subscription of this.subs.values()) subscription.release();
    this.subs.clear();
    this.onClosed(this);
    this.closed();
    try {
      this.sink.close();
    } catch {
      /* a socket that is already gone is exactly what we wanted */
    }
  }

  /** The socket went away on its own: drop the subscriptions, tell nobody. */
  dropped(): void {
    if (!this.open) return;
    this.open = false;
    for (const subscription of this.subs.values()) subscription.release();
    this.subs.clear();
    this.onClosed(this);
    this.closed();
  }
}

/** The refusal a stream gets for attaching with a session that is not one. */
export const STREAM_SESSION_INVALID = {
  code: ORK_SESSION_INVALID,
  message:
    'this attach names no logical session this service issued. open one with session.open over ' +
    'the socket or the authenticated loopback listener, then attach with it',
};

/** The refusal a subscription command gets before the attach exchange. */
export const STREAM_NOT_ATTACHED = {
  code: ORK_NOT_ATTACHED,
  message:
    'this event stream has not attached. send session.attach and wait for its acknowledgement ' +
    'before subscribing — a socket that names no session has nothing to check a handle against',
};

/** What a replaced generation is told, once, before it stops delivering. */
export const STREAM_SUPERSEDED = {
  code: ORK_STREAM_SUPERSEDED,
  message:
    'this session attached a newer event stream, so this one is invalidated and will deliver ' +
    'nothing further. a session has one live stream generation at a time',
};
