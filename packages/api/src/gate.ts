import { OrkError } from '@ork/core/types';

/**
 * The final authorization gate (specification `01M44SZ5ZZ` §3: "A short
 * authorization gate serializes the final check and transition to
 * `committing` against credential revocation and repository suspension").
 *
 * One FIFO critical section per service. Three kinds of work enter it:
 *
 * - a **commit transition** — a queued write's final recheck of its
 *   credential, tier and graph availability, then the caller's transition,
 *   which durably records the checked credential and begins the commit phase
 *   (the write lane and journal are later work; this is the seam they call);
 * - a **revocation** — a credential revoked or rotated away;
 * - a **suspension** — a graph's access suspended.
 *
 * Because all three are serialized, every commit transition is linearized
 * against every revocation and suspension: if the revocation entered first,
 * the transition's recheck sees it and the write is rejected with no graph
 * effect; if the transition entered first, the write crossed the cutoff and
 * may finish (and must be audited), while the revocation waits for the gate.
 * An operation merely reserved or queued has not crossed the cutoff — it has
 * not entered the gate.
 *
 * After a revocation or suspension is applied, and before the gate is
 * released, the gate tells its access-loss listeners: the seam a stream
 * registry uses to purge queued frames and close affected subscriptions, so a
 * transition or delivery that enters after it never sees the old access.
 *
 * **Test control is explicit.** `GateHooks` are awaited at named points
 * (`queued`, `entered`, `checked`, `transitioned`), and `GateControl` turns
 * them into holds a test releases by hand, so a race is staged by order — the
 * revocation completes while the write is held before the gate, or the write
 * is held after its transition while the revocation queues — never by
 * sleeping.
 */

export type GateKind = 'commit' | 'revoke' | 'suspend';

/** Where a piece of gate work is. `checked` and `transitioned` occur only for commits. */
export type GatePoint = 'queued' | 'entered' | 'checked' | 'transitioned';

export interface GateEvent {
  kind: GateKind;
  label: string;
  point: GatePoint;
}

export interface GateHooks {
  /** Awaited at each point. A commit's `entered`, `checked` and `transitioned` holds keep the gate. */
  at?: (event: GateEvent) => void | Promise<void>;
}

export type AccessLoss =
  | { kind: 'credentials-revoked'; credentialIds: string[] }
  | { kind: 'graph-suspended'; graphId: string };

export type AccessLossListener = (loss: AccessLoss) => void;

export class AuthorizationGate {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<AccessLossListener>();

  constructor(private readonly hooks: GateHooks = {}) {}

  private async at(kind: GateKind, label: string, point: GatePoint): Promise<void> {
    await this.hooks.at?.({ kind, label, point });
  }

  /** Run `fn` alone in the gate, after everything that entered before it. */
  private async exclusive<T>(kind: GateKind, label: string, fn: () => Promise<T>): Promise<T> {
    await this.at(kind, label, 'queued');
    const previous = this.tail;
    let leave!: () => void;
    const mine = new Promise<void>((resolve) => {
      leave = resolve;
    });
    this.tail = previous.then(() => mine);
    await previous.catch(() => undefined);
    try {
      await this.at(kind, label, 'entered');
      return await fn();
    } finally {
      leave();
    }
  }

  /**
   * The final check and the transition to committing, as one step in the
   * gate. `recheck` throws to refuse (a revoked or narrowed credential, a
   * suspended or unavailable graph); `transition` durably records the checked
   * identity and begins the commit phase. Neither may wait on the gate.
   */
  commitTransition<T>(
    label: string,
    recheck: () => void,
    transition: () => T | Promise<T>,
  ): Promise<T> {
    return this.exclusive('commit', label, async () => {
      recheck();
      await this.at('commit', label, 'checked');
      const result = await transition();
      await this.at('commit', label, 'transitioned');
      return result;
    });
  }

  /**
   * Revoke in the gate: `apply` makes the durable revocation and returns
   * which credentials lost access; the listeners hear it before the gate is
   * released.
   */
  revoke<T>(label: string, apply: () => T, revoked: (result: T) => string[]): Promise<T> {
    return this.exclusive('revoke', label, async () => {
      const result = apply();
      this.emit({ kind: 'credentials-revoked', credentialIds: revoked(result) });
      return result;
    });
  }

  /** Suspend a graph in the gate: `apply` makes the suspension durable; listeners hear it before release. */
  suspend<T>(graphId: string, apply: () => T): Promise<T> {
    return this.exclusive('suspend', graphId, async () => {
      const result = apply();
      this.emit({ kind: 'graph-suspended', graphId });
      return result;
    });
  }

  /** Listen for lost access. Returns the unsubscribe. */
  onAccessLost(listener: AccessLossListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(loss: AccessLoss): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(loss);
      } catch {
        // A listener's failure never undoes or hides the revocation.
      }
    }
  }
}

/** A hold at one gate point, released by hand. */
export interface Hold {
  /** Resolves when the matching work reaches the point. */
  readonly reached: Promise<GateEvent>;
  release(): void;
}

/**
 * Deterministic before/after control for tests and fault drills: `hold`
 * registers a one-shot stop at a point for work of a kind (and optionally a
 * label); the hooks wait there until `release`. `log` records every point in
 * the order reached.
 */
export class GateControl {
  readonly log: GateEvent[] = [];
  private readonly holds: Array<{
    match: (e: GateEvent) => boolean;
    reached: (e: GateEvent) => void;
    released: Promise<void>;
  }> = [];

  readonly hooks: GateHooks = {
    at: async (event) => {
      this.log.push(event);
      const index = this.holds.findIndex((h) => h.match(event));
      if (index < 0) return;
      const [hold] = this.holds.splice(index, 1);
      hold!.reached(event);
      await hold!.released;
    },
  };

  hold(kind: GateKind, point: GatePoint, label?: string): Hold {
    let reached!: (e: GateEvent) => void;
    let release!: () => void;
    const reachedP = new Promise<GateEvent>((r) => {
      reached = r;
    });
    const released = new Promise<void>((r) => {
      release = r;
    });
    this.holds.push({
      match: (e) => e.kind === kind && e.point === point && (label === undefined || e.label === label),
      reached,
      released,
    });
    return { reached: reachedP, release };
  }
}

/** The refusal a suspended graph's request receives. */
export const ORK_GRAPH_SUSPENDED = 'ORK_GRAPH_SUSPENDED';

export function suspendedError(graphId: string): OrkError {
  return new OrkError(`graph ${graphId} is suspended`, ORK_GRAPH_SUSPENDED);
}
