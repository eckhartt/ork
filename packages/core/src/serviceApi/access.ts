import type { GraphSummary } from '../remote/contract.js';
import type { ManagedStateService } from '../managedState/service.js';
import { OrkError } from '../types.js';
import { ORK_SCOPE_DENIED, tierSatisfies, type AccessNeed, type KeyStore, type Principal } from './credentials.js';
import { AuthorizationGate, suspendedError } from './gate.js';

/**
 * Request-time authorization and graph discovery (specification `01M44SZ5ZZ`
 * §2–§3).
 *
 * Every request authenticates its key and checks its tier; every graph
 * request also checks the graph's availability. A data key's scope is every
 * registered graph, current and future — there is no per-graph grant to
 * consult — but it never overrides a graph that is not available (staging,
 * suspended, needs-recovery, held). And no key is administration: there is no
 * need a key can satisfy that reaches the private administrator interface.
 *
 * `recheck` is the same check against current state, for the points the
 * specification requires it again: before a delayed read or receipt is
 * returned, before buffered stream content drains, and — through
 * `finalCheck`, inside the authorization gate — at a write's transition to
 * committing.
 */

/** Where a graph stands for discovery and admission. */
export interface GraphAvailability {
  available: boolean;
  /** A safe reason code when unavailable: `suspended`, `needs-recovery`, `held-by-survivors`, … */
  reason?: string;
}

/**
 * The registered graphs discovery shows. Registration records (display
 * names, lifecycle, access state) are later work; until they exist the
 * enrolled managed graphs are the registered ones, named by graph ID. A
 * registration-backed directory replaces this without changing callers.
 */
export interface GraphDirectory {
  list(): GraphSummary[];
  /** Null when no such graph is registered. */
  availability(graphId: string): GraphAvailability | null;
}

const SAFE_REASON: Record<string, string> = {
  'needs-recovery': 'needs-recovery',
  'held-by-survivors': 'held-by-survivors',
};

/**
 * Enrolled managed graphs, with their runtime state, plus the in-process
 * suspension set the gate maintains until registration supplies a durable
 * access state.
 */
export class EnrolledGraphDirectory implements GraphDirectory {
  private readonly suspended = new Set<string>();

  constructor(private readonly service: ManagedStateService) {}

  /** Mark a graph suspended. Call only inside `AuthorizationGate.suspend`. */
  markSuspended(graphId: string): void {
    if (this.availability(graphId) === null) throw new OrkError(`graph ${graphId} is not registered`, 'ORK_GRAPH_NOT_FOUND');
    this.suspended.add(graphId);
  }

  list(): GraphSummary[] {
    return Object.keys(this.service.diagnosis().graphs)
      .sort()
      .map((graphId) => {
        const a = this.availability(graphId)!;
        return a.available
          ? { graphId, displayName: graphId, availability: 'available' }
          : { graphId, displayName: graphId, availability: 'unavailable', reason: a.reason! };
      });
  }

  availability(graphId: string): GraphAvailability | null {
    const state = this.service.diagnosis().graphs[graphId];
    if (state === undefined) return null;
    if (this.suspended.has(graphId)) return { available: false, reason: 'suspended' };
    if (state.state !== 'ready') return { available: false, reason: SAFE_REASON[state.state] ?? 'unavailable' };
    return { available: true };
  }
}

export class Authorizer {
  constructor(
    private readonly keys: KeyStore,
    private readonly directory: GraphDirectory,
    readonly gate: AuthorizationGate,
  ) {}

  /** Authenticate a bearer token. Throws `ORK_UNAUTHENTICATED`. */
  authenticate(token: unknown): Principal {
    return this.keys.authenticate(token);
  }

  /** The principal's tier must satisfy the need. Throws `ORK_SCOPE_DENIED`. */
  requireTier(principal: Principal, need: AccessNeed): void {
    if (!tierSatisfies(principal.tier, need)) {
      throw new OrkError(`a ${principal.tier} key cannot ${need}`, ORK_SCOPE_DENIED);
    }
  }

  /** The graph must be registered and available. */
  requireGraph(graphId: string): void {
    const a = this.directory.availability(graphId);
    if (a === null) throw new OrkError(`no graph ${graphId}`, 'ORK_GRAPH_NOT_FOUND');
    if (!a.available) {
      if (a.reason === 'suspended') throw suspendedError(graphId);
      throw new OrkError(`graph ${graphId} is unavailable`, 'ORK_UNAVAILABLE');
    }
  }

  /** Request time and every later recheck: credential still valid at its tier, need met, graph available. */
  recheck(principal: Principal, need: AccessNeed, graphId?: string): void {
    this.keys.recheck(principal);
    this.requireTier(principal, need);
    if (graphId !== undefined) this.requireGraph(graphId);
  }

  /**
   * The future write lane's final check: recheck the write's credential and
   * graph inside the gate, then run its transition to committing. A
   * revocation or suspension that entered the gate first refuses it here.
   */
  finalCheck<T>(principal: Principal, graphId: string, label: string, transition: () => T | Promise<T>): Promise<T> {
    return this.gate.commitTransition(label, () => this.recheck(principal, 'write', graphId), transition);
  }
}
