import type { ManagedStateService } from '@ork/core/managed-state';
import {
  DEFAULT_LIMITS,
  OPERATIONS,
  canonicalBody,
  bodyVersion,
  requestDigest,
  validateArgs,
  type OperationName,
  type OperationSpec,
  type Receipt,
} from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import type { Authorizer } from './access.js';
import {
  GraphAuthority,
  GraphRefusal,
  nodeView,
  type AuthorityFaults,
  type CommittedSnapshot,
  type GraphEventListener,
  type SubscriptionBoundary,
  type WriteName,
} from './authority.js';
import type { Principal } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import type { PublicationStatus } from './publication.js';
import type { RecoveryStatus } from './checkpoint.js';
import { GraphReads, resolveRef, type CatalogueRead } from './reads.js';
import { CLAIM_WRITES, claimInfoOf } from './claims.js';
import { ARTIFACT_WRITES } from './artifacts.js';
import { STRUCTURAL_WRITES } from './structural.js';

/**
 * GraphService — typed operation dispatch over the registered graphs,
 * shared by every adapter (specification `01M44SZ5ZZ` §1, §4).
 *
 * It serves exactly `SERVED_OPERATIONS`: the service reads, receipt lookup,
 * the graph read catalogue from a graph's immutable committed snapshot —
 * `info`, `snapshot`, `resolve`, `body`, `search`, `list`, `frontier`, `backlinks`,
 * `export`, `nodeHistory`, `activityLog`, `readPrompt`, `readLayout` and
 * `readAsset` (`reads.ts`) — the two writes `create` and conditional
 * `setBody`, and the metadata-only `sync` catch-up request, through that
 * graph's `GraphAuthority`; and claim coordination and close-outs
 * (`claims.ts`): `claimInfo` from the same snapshot, `claim`, conditional
 * `release`, `forceRelease` of the inspected claim and the sanctioned
 * `closeout` session record, as writes through the same lane; and the
 * structural edits through the same lane, comparing only their replaced fields; and the
 * taxonomy and graph-owned layout writes (`artifacts.ts`): `addTypes` and
 * `adoptSeedTypes` against the complete configuration version, and
 * `writeLayout` against one canvas's layout version. `context` is
 * deferred beyond v1 by owner ruling (ticket `01M44WR3DT`): it has no
 * definition and is neither advertised nor dispatched. A `sync` answer
 * carries the accepted revision and the target it scheduled from its
 * receipt, and the publisher's current status beside them — publication is
 * never implied by acceptance. `publicationStatus` (owner ruling D3, ticket
 * `01M44WRMWZ`) is the read-tier view of that same status, for any currently
 * authorized reader: it records nothing, requests no catch-up and wakes no
 * worker, and its recovery half is `readerRecoveryView` — health only. Every other catalogue operation answers
 * `ORK_CAPABILITY_UNSUPPORTED` without dispatch. Arguments are validated
 * strictly by the shared RemoteContract before anything is reserved; a
 * missing generation, operation ID or body version refuses there, with no
 * reservation and no graph effect.
 *
 * The caller (an adapter) has authenticated the principal, checked the
 * operation's tier and the graph's availability; it rechecks them again
 * before delivering what this returns.
 */

/** What this build serves, and nothing more. Capabilities advertise exactly this list. */
export const SERVED_OPERATIONS = [
  'capabilities',
  'listGraphs',
  'operationStatus',
  'info',
  'snapshot',
  'resolve',
  'body',
  'search',
  'list',
  'frontier',
  'backlinks',
  'export',
  'nodeHistory',
  'activityLog',
  'readPrompt',
  'readLayout',
  'readAsset',
  'create',
  'setBody',
  'sync',
  'claimInfo',
  'publicationStatus',
  ...CLAIM_WRITES,
  ...ARTIFACT_WRITES,
  'setTitle',
  'setStatus',
  'setParent',
  'retype',
  'addEdge',
  'removeEdge',
  'setBindings',
  'setMeta',
  'archive',
  'restore',
] as const satisfies readonly OperationName[];

const SERVED_WRITES: ReadonlySet<string> = new Set<WriteName>(['create', 'setBody', 'sync', ...CLAIM_WRITES, ...ARTIFACT_WRITES, ...STRUCTURAL_WRITES]);
const CATALOGUE: ReadonlySet<string> = new Set<CatalogueRead>([
  'info',
  'snapshot',
  'search',
  'list',
  'frontier',
  'backlinks',
  'export',
  'nodeHistory',
  'activityLog',
  'readPrompt',
  'readLayout',
  'readAsset',
]);
const SERVED_READS: ReadonlySet<string> = new Set(['resolve', 'body', 'claimInfo', 'publicationStatus', ...CATALOGUE]);

/** A graph-scoped answer: the result and the committed revision it describes. */
export interface GraphAnswer {
  result: unknown;
  graphId: string;
  generation?: string;
  revision?: string;
  receipt?: Receipt;
}

export interface GraphServiceOptions {
  managed: ManagedStateService;
  authorizer: Authorizer;
  gate: AuthorizationGate;
  faults?: AuthorityFaults;
  /** Publication wakes and status. Absent: `sync` still records its durable obligation; status reports none. */
  publication?: {
    wake(graphId: string, how: 'commit' | 'sync'): void;
    status(graphId: string): PublicationStatus;
  };
  /** Recovery checkpoint wakes and status (`checkpoint.ts`). Absent: obligations are still durable; status reports none. */
  recovery?: {
    wake(graphId: string, how: 'commit' | 'sync'): void;
    status(graphId: string): RecoveryStatus;
  };
}

/**
 * Recovery status as a read-tier principal may see it (spec §11: recovery
 * metadata is always private; readers may inspect *safe* status). Kept:
 * state, whether it is up to date, the failure count and safe reason, retry
 * and attempt times, and the last recoverable checkpoint's sequence, graph
 * revision and time. Dropped: the private recovery repository's ID and ref,
 * checkpoint IDs, manifest commits, the in-flight checkpoint and the
 * internal sequence counters. `sync` (a write) keeps the full status.
 */
export function readerRecoveryView(status: RecoveryStatus | { state: 'unavailable' }): Record<string, unknown> {
  if (!('upToDate' in status)) return { state: status.state };
  const view: Record<string, unknown> = { state: status.state, upToDate: status.upToDate, failures: status.failures };
  if (status.reason !== undefined) view.reason = status.reason;
  if (status.retryAt !== undefined) view.retryAt = status.retryAt;
  if (status.lastAttemptAt !== undefined) view.lastAttemptAt = status.lastAttemptAt;
  if (status.lastRecoverable !== undefined) {
    const { sequence, revision, at } = status.lastRecoverable;
    view.lastRecoverable = { sequence, revision, at };
  }
  return view;
}

export class GraphService {
  private readonly authorities = new Map<string, GraphAuthority>();
  private readonly reads = new GraphReads();
  private closed = false;

  constructor(private readonly options: GraphServiceOptions) {}

  /** Does this service serve the catalogue operation? */
  serves(name: string): boolean {
    return (SERVED_OPERATIONS as readonly string[]).includes(name);
  }

  /** The graph's authority, created on first use. The caller has checked availability. */
  authority(graphId: string): GraphAuthority {
    let authority = this.authorities.get(graphId);
    if (authority === undefined) {
      if (this.closed) throw new OrkError('the service is stopping', 'ORK_UNAVAILABLE');
      const { publication, recovery } = this.options;
      authority = new GraphAuthority({
        graphId,
        ...this.options,
        ...(publication === undefined && recovery === undefined
          ? {}
          : {
              onFinalized: (id: string, how: 'commit' | 'sync') => {
                // Each wake is an optimization; one failing never stops the other.
                try {
                  publication?.wake(id, how);
                } finally {
                  recovery?.wake(id, how);
                }
              },
            }),
      });
      this.authorities.set(graphId, authority);
    }
    return authority;
  }

  /** Invoke a served graph operation with its raw JSON arguments. */
  async invoke(principal: Principal, graphId: string, name: OperationName, input: unknown): Promise<GraphAnswer> {
    const spec: OperationSpec = OPERATIONS[name];
    if (spec.scope !== 'graph' || !(SERVED_READS.has(name) || SERVED_WRITES.has(name))) {
      throw new GraphRefusal('this service does not serve that operation', 'ORK_CAPABILITY_UNSUPPORTED');
    }
    const args = validateArgs(name, input);
    const authority = this.authority(graphId);
    if (SERVED_WRITES.has(name)) {
      const digest = requestDigest(graphId, name, input);
      const answer = await authority.write({ principal, operation: name as WriteName, args, digest });
      const result =
        name === 'sync' ? { ...answer.result, publication: this.publicationStatus(graphId), recovery: this.recoveryStatus(graphId) } : answer.result;
      return { result, graphId, generation: answer.generation, revision: answer.revision, receipt: answer.receipt };
    }
    // Reads: one immutable snapshot, labelled with the generation and the revision it is.
    const snapshot = await authority.snapshot();
    const generation = authority.generation();
    if (args.expectGeneration !== undefined && args.expectGeneration !== generation) {
      throw new GraphRefusal('the authority generation has moved; refresh', 'ORK_STALE_GENERATION', { currentGeneration: generation });
    }
    if (CATALOGUE.has(name)) {
      const answer = await this.reads.answer(name as CatalogueRead, args, {
        graphId,
        snapshot,
        generation,
        graph: this.options.managed.graph(graphId),
        artifactBytes: DEFAULT_LIMITS.assetResponseBytes,
      });
      return { result: answer.result, graphId, generation, revision: answer.revision };
    }
    let result: unknown;
    if (name === 'resolve') {
      result = { node: nodeView(snapshot.graph.get(resolveRef(snapshot, args.ref as string))!) };
    } else if (name === 'claimInfo') {
      result = claimInfoOf(snapshot, args.nodeId as string);
    } else if (name === 'publicationStatus') {
      // Status only — no journal entry, receipt, audit, wake or obligation.
      // Accepted, published and recoverable stay three separate facts. The
      // publication half is about the graph's own repository; the recovery
      // half is projected for readers: its health, never the private
      // recovery repository's identity, ref, checkpoint IDs or commits.
      result = {
        acceptedRevision: snapshot.revision,
        publication: this.publicationStatus(graphId),
        recovery: readerRecoveryView(this.recoveryStatus(graphId)),
      };
    } else {
      const node = snapshot.graph.get(args.nodeId as string);
      if (node === undefined) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND');
      const view = nodeView(node);
      result = { nodeId: node.fm.id, body: canonicalBody(node.body), bodyVersion: bodyVersion(node.body), versions: view.versions };
    }
    return { result, graphId, generation, revision: snapshot.revision };
  }

  /**
   * The stream boundary for a graph (`streams.ts`): the listener installed
   * and the committed snapshot, generation and sequence captured in one lane
   * step. The caller has checked access.
   */
  subscribe(graphId: string, listener: GraphEventListener): Promise<SubscriptionBoundary> {
    return this.authority(graphId).subscribe(listener);
  }

  /** A captured committed snapshot as the served complete `snapshot` read answers it. */
  async renderSnapshot(graphId: string, snapshot: CommittedSnapshot, generation: string): Promise<unknown> {
    const answer = await this.reads.answer('snapshot', {}, {
      graphId,
      snapshot,
      generation,
      graph: this.options.managed.graph(graphId),
      artifactBytes: DEFAULT_LIMITS.assetResponseBytes,
    });
    return answer.result;
  }

  /** The publisher's status now, or what is known without one: the obligation is durable, publication unknown. */
  private publicationStatus(graphId: string): PublicationStatus | { state: 'unavailable' } {
    try {
      return this.options.publication?.status(graphId) ?? { state: 'unavailable' };
    } catch {
      return { state: 'unavailable' };
    }
  }

  /** Recovery checkpoint status now, or unavailable: accepted, published and recoverable are reported separately. */
  private recoveryStatus(graphId: string): RecoveryStatus | { state: 'unavailable' } {
    try {
      return this.options.recovery?.status(graphId) ?? { state: 'unavailable' };
    } catch {
      return { state: 'unavailable' };
    }
  }

  /**
   * The recovery checkpoint barrier's lanes: hold each named graph's write
   * lane once its queued work has settled. A lane not held within `waitMs`
   * is left out of this barrier and released as soon as it is reached.
   */
  async hold(graphIds: readonly string[], waitMs: number): Promise<{ held: string[]; release(): void }> {
    const releases: Array<() => void> = [];
    let open = true;
    const held: string[] = [];
    const waits = graphIds.map(async (graphId) => {
      let authority: GraphAuthority;
      try {
        authority = this.authority(graphId);
      } catch {
        return;
      }
      const release = await authority.hold();
      if (!open) {
        release();
        return;
      }
      releases.push(release);
      held.push(graphId);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(waits), new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
    open = false;
    return {
      held: [...held].sort(),
      release: () => {
        for (const r of releases.splice(0)) r();
      },
    };
  }

  /** Why a graph's writes are closed for reconciliation (not merely stopping), or null. */
  writeAdmission(graphId: string): string | null {
    return this.authorities.get(graphId)?.writeAdmission ?? null;
  }

  /** `operationStatus`: the receipt, to any currently authorized reader of the graph. Never a resubmission. */
  receipt(graphId: string, operationId: string): GraphAnswer {
    const receipt = this.authority(graphId).receipt(operationId);
    return { result: { receipt }, graphId };
  }

  /** Stop admitting writes; every lane settles. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.authorities.values()].map((a) => a.close()));
  }
}
