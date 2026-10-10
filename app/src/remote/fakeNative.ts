import type { RemoteNative } from './native.js';

/**
 * A stand-in chassis for the remote modules' tests: streams are numbers the
 * test speaks for, and bridge requests are answered by a function the test
 * supplies. Nothing imports this at runtime.
 */

export const SERVICE = 'svc_0123456789abcdef';
export const EPOCH = 'e'.repeat(32);
export const CONN = 'c'.repeat(32);
export const GEN = 'gen-one';
export const G1 = '01J00000000000000000000001';
export const G2 = '01J00000000000000000000002';
export const rev = (n: number): string => n.toString(16).padStart(40, '0');

export class FakeNative implements RemoteNative {
  readonly opened: Array<{ stream: number; profileId: string }> = [];
  readonly closed: number[] = [];
  readonly sent: Array<{ stream: number; frame: Record<string, unknown> }> = [];
  readonly requests: Array<Record<string, unknown>> = [];
  private next = 0;
  private listener: ((stream: number, line: string) => void) | null = null;
  /** Make the next `openStream` fail with this. */
  failOpen: { code: string; message: string } | null = null;
  /** Hold `openStream` answers until released, to put lines ahead of them. */
  holdOpen = false;
  private held: Array<() => void> = [];

  constructor(private readonly answer: (request: Record<string, unknown>) => unknown = () => ({})) {}

  async request(request: Record<string, unknown>): Promise<unknown> {
    this.requests.push(request);
    return this.answer(request);
  }

  async openStream(profileId: string): Promise<number> {
    if (this.failOpen !== null) {
      const failure = this.failOpen;
      this.failOpen = null;
      throw failure;
    }
    const stream = (this.next += 1);
    this.opened.push({ stream, profileId });
    if (this.holdOpen) await new Promise<void>((resolve) => this.held.push(resolve));
    return stream;
  }

  releaseOpens(): void {
    for (const resolve of this.held.splice(0)) resolve();
  }

  /** The number the next `openStream` will answer. */
  get upcoming(): number {
    return this.next + 1;
  }

  async sendStream(stream: number, frame: unknown): Promise<void> {
    this.sent.push({ stream, frame: frame as Record<string, unknown> });
  }

  async closeStream(stream: number): Promise<void> {
    this.closed.push(stream);
  }

  async onStreamLine(listener: (stream: number, line: string) => void): Promise<() => void> {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  /** Deliver a raw line, as the chassis would. */
  line(stream: number, line: unknown): void {
    this.listener?.(stream, typeof line === 'string' ? line : JSON.stringify(line));
  }

  frame(stream: number, frame: Record<string, unknown>): void {
    this.line(stream, { kind: 'frame', frame });
  }

  hello(stream: number, connectionId = CONN, epoch = EPOCH): void {
    this.frame(stream, { type: 'hello', serviceId: SERVICE, epoch, connectionId });
  }

  /** The subscribe frames sent on a stream, as `[subscriptionId, graphId]`. */
  subscriptions(stream: number): Array<[string, string]> {
    return this.sent
      .filter((s) => s.stream === stream && s.frame.type === 'subscribe')
      .map((s) => [String(s.frame.subscriptionId), String(s.frame.graphId)]);
  }

  snapshot(stream: number, subscriptionId: string, graphId: string, sequence: number, revision: string, nodes: unknown[] = [], generation = GEN): void {
    this.frame(stream, {
      type: 'snapshot',
      serviceId: SERVICE,
      epoch: EPOCH,
      connectionId: CONN,
      subscriptionId,
      graphId,
      generation,
      sequence,
      revision,
      snapshot: { nodes, problems: [] },
    });
  }

  event(stream: number, subscriptionId: string, graphId: string, sequence: number, previousRevision: string, revision: string, nodes: unknown[] = [], generation = GEN): void {
    this.frame(stream, {
      type: 'event',
      serviceId: SERVICE,
      epoch: EPOCH,
      connectionId: CONN,
      subscriptionId,
      graphId,
      generation,
      sequence,
      previousRevision,
      revision,
      snapshot: { nodes, problems: [] },
    });
  }

  end(stream: number, error?: { code: string; message: string }): void {
    this.line(stream, { kind: 'end', code: 1006, reason: 'gone', ...(error === undefined ? {} : { error }) });
  }
}

/** Timers a test advances by hand. */
export class ManualTimers {
  private queue: Array<{ fn: () => void; ms: number; id: number }> = [];
  private id = 0;
  readonly delays: number[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    this.id += 1;
    this.queue.push({ fn, ms, id: this.id });
    this.delays.push(ms);
    return this.id;
  }
  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((t) => t.id !== handle);
  }
  get pending(): number {
    return this.queue.length;
  }
  runAll(): void {
    const due = this.queue.splice(0);
    for (const t of due) t.fn();
  }
  runDelay(ms: number): void {
    const due = this.queue.filter((t) => t.ms === ms);
    this.queue = this.queue.filter((t) => t.ms !== ms);
    for (const t of due) t.fn();
  }
}

/** Let queued promise continuations run. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
