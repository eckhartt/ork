import { RemoteError, bodyVersion, canonicalBody, type Receipt } from '@ork/core/remote';
import type { DraftTransport } from '@ork/core/client-persistence';

/**
 * A copy of core's `test/draftFixture.ts` for the app's suite, importing the
 * published entries so its `RemoteError` is the one the published
 * `DraftSaver` checks against. Nothing imports this at runtime.
 *
 * A scripted graph service for draft tests, speaking through the same
 * `RemoteError` classifications RemoteClient produces: a definite refusal is
 * `refused`, a durable rejection carries its receipt, and a lost answer is
 * `unknown` under the operation's own ID. Bodies and versions use the
 * contract's own canonicalization, so a version here is the version the real
 * service computes. Deterministic; no network.
 */

export const SERVICE = 'svc_draft_fixture_01';
export const OTHER_SERVICE = 'svc_draft_fixture_02';
export const GRAPH = '01K0000000000000000000000G';
export const GRAPH_2 = '01K0000000000000000000002G';
export const NODE = '01K0000000000000000000000N';
export const GEN = 'gen-draft-fixture-0001';
export const GEN_2 = 'gen-draft-fixture-0002';

export interface Sent {
  operationId: string;
  args: Record<string, unknown>;
}

type Mode = 'online' | 'offline' | 'lose-reply' | 'hang';

export class FakeService implements DraftTransport {
  body_ = 'server text';
  generation = GEN;
  revision = 1;
  mode: Mode = 'online';
  /** Refuse every request with this code (e.g. revoked access), where set. */
  refuseWith: { code: string; outcome: 'refused' | 'rejected' } | null = null;
  frozen = false;
  missing = false;
  receipts = new Map<string, Receipt>();
  sent: Sent[] = [];
  /** Called as a write arrives, before it is applied — a test can inspect the disk there. */
  onWrite: ((sent: Sent) => void) | null = null;
  private hung: Array<() => void> = [];

  constructor(
    readonly serviceId: string = SERVICE,
    readonly graphId: string = GRAPH,
  ) {}

  version(): string {
    return bodyVersion(this.body_);
  }

  /** Someone else edits the node on the service. */
  serverEdit(text: string): void {
    this.body_ = canonicalBody(text);
    this.revision += 1;
  }

  release(): void {
    for (const go of this.hung.splice(0)) go();
  }

  private offline(): RemoteError {
    return new RemoteError('the service could not be read (network); nothing was changed', 'ORK_UNAVAILABLE', {
      outcome: 'refused',
      details: { reason: 'network' },
    });
  }

  private refusal(code: string, outcome: 'refused' | 'rejected', operationId?: string, details: Record<string, unknown> = {}): RemoteError {
    let receipt: Receipt | undefined;
    if (operationId !== undefined && outcome === 'rejected') {
      receipt = { operationId, graphId: this.graphId, generation: this.generation, state: 'rejected', changed: false, affectedIds: [], revision: String(this.revision), errorCode: code };
      this.receipts.set(operationId, receipt);
    }
    return new RemoteError(`refused: ${code}`, code, {
      outcome,
      details,
      graphId: this.graphId,
      generation: this.generation,
      ...(operationId === undefined ? {} : { operationId }),
      ...(receipt === undefined ? {} : { receipt }),
    });
  }

  async body(graphId: string, nodeId: string) {
    if (graphId !== this.graphId) throw this.refusal('ORK_GRAPH_NOT_FOUND', 'refused');
    if (this.mode === 'offline') throw this.offline();
    if (this.refuseWith !== null) throw this.refusal(this.refuseWith.code, 'refused');
    if (this.missing) throw this.refusal('ORK_NOT_FOUND', 'refused');
    return {
      graphId,
      generation: this.generation,
      revision: String(this.revision),
      result: { nodeId, body: canonicalBody(this.body_), bodyVersion: this.version(), versions: {} },
    };
  }

  async write(graphId: string, name: 'setBody', args: Record<string, unknown>) {
    if (name !== 'setBody' || graphId !== this.graphId) throw new Error('unexpected write');
    // RemoteClient negotiates capabilities with a read first: offline refuses before anything is sent.
    if (this.mode === 'offline') throw this.offline();
    const operationId = args.operationId as string;
    const sent = { operationId, args: structuredClone(args) };
    this.onWrite?.(sent);
    this.sent.push(sent);
    const prior = this.receipts.get(operationId);
    const apply = (): { receipt: Receipt } => {
      if (prior !== undefined) {
        if (prior.state !== 'committed') throw this.refusal(prior.errorCode ?? 'ORK_REJECTED', 'rejected', operationId);
        return { receipt: prior };
      }
      if (this.refuseWith !== null) throw this.refusal(this.refuseWith.code, this.refuseWith.outcome, operationId);
      if (args.expectGeneration !== this.generation) {
        throw this.refusal('ORK_STALE_GENERATION', 'rejected', operationId, { currentGeneration: this.generation });
      }
      if (this.missing) throw this.refusal('ORK_NOT_FOUND', 'rejected', operationId);
      if (this.frozen) throw this.refusal('ORK_FROZEN', 'rejected', operationId);
      if (args.expectBodyVersion !== this.version()) {
        throw this.refusal('ORK_BODY_CONFLICT', 'rejected', operationId, {
          nodeId: args.nodeId,
          body: canonicalBody(this.body_),
          bodyVersion: this.version(),
          expectBodyVersion: args.expectBodyVersion,
        });
      }
      const changed = canonicalBody(args.body as string) !== this.body_;
      this.body_ = canonicalBody(args.body as string);
      if (changed) this.revision += 1;
      const receipt: Receipt = { operationId, graphId, generation: this.generation, state: 'committed', changed, affectedIds: [args.nodeId as string], revision: String(this.revision) };
      this.receipts.set(operationId, receipt);
      return { receipt };
    };
    if (this.mode === 'hang') {
      await new Promise<void>((go) => this.hung.push(go));
    }
    let outcome: { receipt: Receipt };
    try {
      outcome = apply();
    } catch (err) {
      if (this.mode === 'lose-reply') throw this.lost(operationId);
      throw err;
    }
    if (this.mode === 'lose-reply') throw this.lost(operationId);
    return { graphId, generation: this.generation, revision: String(this.revision), receipt: outcome.receipt, result: { nodeId: args.nodeId as string, bodyVersion: this.version() } };
  }

  private lost(operationId: string): RemoteError {
    return new RemoteError(`no definite answer came back (network); the outcome of operation ${operationId} is unknown`, 'ORK_UNKNOWN_OUTCOME', {
      outcome: 'unknown',
      operationId,
      details: { reason: 'network' },
    });
  }

  async operationStatus(graphId: string, operationId: string) {
    if (this.mode === 'offline') throw this.offline();
    if (this.refuseWith !== null) throw this.refusal(this.refuseWith.code, 'refused');
    const receipt = this.receipts.get(operationId);
    if (receipt === undefined) throw this.refusal('ORK_OPERATION_NOT_FOUND', 'refused');
    return { graphId, generation: receipt.generation, result: { receipt } };
  }
}
