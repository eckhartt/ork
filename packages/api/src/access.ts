import type { GraphSummary } from '@ork/core/remote';
import type { ManagedStateService } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import { ORK_SCOPE_DENIED, tierSatisfies, type AccessNeed, type KeyStore, type Principal } from './credentials.js';
import { AuthorizationGate, suspendedError } from './gate.js';
import { isOAuthPrincipal, type OAuthStore } from './oauth.js';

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
 * The registered graphs discovery shows, and their admission. Backed by the
 * durable registration and access records (`registry.ts`); callers never see
 * the difference.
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

interface DirectoryRow {
  graph_id: string;
  registered: number;
  display_owner: string | null;
  display_name: string | null;
  lifecycle: string | null;
  access_state: string | null;
}

/**
 * Registered graphs — and development enrollments made without a
 * registration — with their durable lifecycle and access state and their
 * runtime state.
 *
 * A registered graph is shown by its validated provider display name
 * (`owner/name`), never by a mutable name used as identity: the graph ID
 * stays the address. Content is available only when the registration is
 * active, access is connected and the store is ready; otherwise the graph is
 * listed with a safe reason, in this order: `suspended`, `needs-recovery`,
 * `staging` (staging or verified, not yet active), then the runtime's
 * `needs-recovery` / `held-by-survivors`. A development enrollment (the
 * managed-state primitive, no repository) keeps its graph ID as display name;
 * its suspension is durable too.
 *
 * Suspension is read from `graph_access` — written only inside the
 * authorization gate's protected transaction — so it survives restart and is
 * reopened only by an explicit reconnect.
 */
export class RegisteredGraphDirectory implements GraphDirectory {
  constructor(private readonly service: ManagedStateService) {}

  private rows(graphId?: string): DirectoryRow[] {
    return this.service.metadata.read((db) =>
      db
        .query<DirectoryRow, [string | null, string | null]>(
          `select g.graph_id, (r.graph_id is not null) as registered, r.display_owner, r.display_name, r.lifecycle, a.access_state
           from (select graph_id from graph_enrollment union select graph_id from graph_registration) g
           left join graph_registration r on r.graph_id = g.graph_id
           left join graph_access a on a.graph_id = g.graph_id
           where ? is null or g.graph_id = ?
           order by g.graph_id`,
        )
        .all(graphId ?? null, graphId ?? null),
    );
  }

  private judge(row: DirectoryRow): { summary: GraphSummary; availability: GraphAvailability } {
    const displayName = row.registered ? `${row.display_owner}/${row.display_name}` : row.graph_id;
    const runtime = this.service.diagnosis().graphs[row.graph_id];
    let reason: string | undefined;
    if (row.access_state === 'suspended') reason = 'suspended';
    else if (row.registered && row.lifecycle === 'needs-recovery') reason = 'needs-recovery';
    else if (row.registered && row.lifecycle !== 'active') reason = 'staging';
    else if (runtime === undefined) reason = 'needs-recovery';
    else if (runtime.state !== 'ready') reason = SAFE_REASON[runtime.state] ?? 'unavailable';
    return reason === undefined
      ? { summary: { graphId: row.graph_id, displayName, availability: 'available' }, availability: { available: true } }
      : {
          summary: { graphId: row.graph_id, displayName, availability: 'unavailable', reason },
          availability: { available: false, reason },
        };
  }

  list(): GraphSummary[] {
    return this.rows().map((row) => this.judge(row).summary);
  }

  availability(graphId: string): GraphAvailability | null {
    const [row] = this.rows(graphId);
    return row === undefined ? null : this.judge(row).availability;
  }
}

/** The name this directory had before registration: kept so callers need not change. */
export const EnrolledGraphDirectory = RegisteredGraphDirectory;
export type EnrolledGraphDirectory = RegisteredGraphDirectory;

export class Authorizer {
  private oauth: OAuthStore | null = null;

  constructor(
    private readonly keys: KeyStore,
    private readonly directory: GraphDirectory,
    readonly gate: AuthorizationGate,
  ) {}

  /**
   * Attach the OAuth connector's store, so principals its carrier admitted
   * are rechecked — carrier and grant — wherever a named key's credential
   * would be. Without it, an OAuth principal never passes a recheck.
   */
  attachOAuth(oauth: OAuthStore): void {
    this.oauth = oauth;
  }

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
    if (isOAuthPrincipal(principal)) {
      // The carrier (its access token) and the Ork grant, as they stand now.
      if (this.oauth === null) throw new OrkError('the request is not authenticated', 'ORK_UNAUTHENTICATED');
      this.oauth.recheck(principal);
    } else this.keys.recheck(principal);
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
