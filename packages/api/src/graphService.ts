import type { Graph, OrkNode } from '@ork/core';
import type { ManagedStateService } from '@ork/core/managed-state';
import {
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
import { GraphAuthority, GraphRefusal, nodeView, type AuthorityFaults, type WriteName } from './authority.js';
import type { Principal } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import type { PublicationStatus } from './publication.js';

/**
 * GraphService — typed operation dispatch over the registered graphs,
 * shared by every adapter (specification `01M44SZ5ZZ` §1, §4).
 *
 * It serves exactly `SERVED_OPERATIONS`: the service reads, receipt lookup,
 * `resolve` and `body` from a graph's immutable committed snapshot, the two
 * writes `create` and conditional `setBody`, and the metadata-only `sync`
 * catch-up request, through that graph's `GraphAuthority`. A `sync` answer
 * carries the accepted revision and the target it scheduled from its
 * receipt, and the publisher's current status beside them — publication is
 * never implied by acceptance. Every other catalogue operation answers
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
  'resolve',
  'body',
  'create',
  'setBody',
  'sync',
] as const satisfies readonly OperationName[];

const SERVED_WRITES: ReadonlySet<string> = new Set<WriteName>(['create', 'setBody', 'sync']);
const SERVED_READS: ReadonlySet<string> = new Set(['resolve', 'body']);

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
}

/** `store.resolve`'s rule over a snapshot: exact ID, then unique ID prefix, then unique slug fragment. */
function resolveIn(graph: Graph, ref: string): OrkNode {
  if (graph.has(ref)) return graph.get(ref)!;
  const needle = ref.toUpperCase();
  let matches = graph.all().filter((n) => n.fm.id.startsWith(needle));
  if (matches.length === 0) {
    const fragment = ref.toLowerCase();
    matches = graph.all().filter((n) => slugOf(n.file).includes(fragment));
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new GraphRefusal('no node matches that ref', 'ORK_NOT_FOUND');
  throw new GraphRefusal('that ref is ambiguous', 'ORK_AMBIGUOUS', { matches: matches.slice(0, 5).map((n) => n.fm.id) });
}

/** The slug of a node file name, `nodes/<ULID>-<slug>.md`, lowercased; empty when it has none. */
function slugOf(file: string): string {
  return (/^nodes\/[0-9A-Z]{26}-(.+)\.md$/.exec(file)?.[1] ?? '').toLowerCase();
}

export class GraphService {
  private readonly authorities = new Map<string, GraphAuthority>();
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
      const publication = this.options.publication;
      authority = new GraphAuthority({
        graphId,
        ...this.options,
        ...(publication === undefined ? {} : { onFinalized: (id: string, how: 'commit' | 'sync') => publication.wake(id, how) }),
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
      const result = name === 'sync' ? { ...answer.result, publication: this.publicationStatus(graphId) } : answer.result;
      return { result, graphId, generation: answer.generation, revision: answer.revision, receipt: answer.receipt };
    }
    // Reads: one immutable snapshot, labelled with the generation and the revision it is.
    const snapshot = await authority.snapshot();
    const generation = authority.generation();
    if (args.expectGeneration !== undefined && args.expectGeneration !== generation) {
      throw new GraphRefusal('the authority generation has moved; refresh', 'ORK_STALE_GENERATION', { currentGeneration: generation });
    }
    let result: unknown;
    if (name === 'resolve') {
      result = { node: nodeView(resolveIn(snapshot.graph, args.ref as string)) };
    } else {
      const node = snapshot.graph.get(args.nodeId as string);
      if (node === undefined) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND');
      const view = nodeView(node);
      result = { nodeId: node.fm.id, body: canonicalBody(node.body), bodyVersion: bodyVersion(node.body), versions: view.versions };
    }
    return { result, graphId, generation, revision: snapshot.revision };
  }

  /** The publisher's status now, or what is known without one: the obligation is durable, publication unknown. */
  private publicationStatus(graphId: string): PublicationStatus | { state: 'unavailable' } {
    try {
      return this.options.publication?.status(graphId) ?? { state: 'unavailable' };
    } catch {
      return { state: 'unavailable' };
    }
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
