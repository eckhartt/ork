import { OrkStore, type AddTypesResult, type CreateNodeInput, type SyncResult } from './store.js';
import type { DeclaredStatuses } from './taxonomy.js';
import { toSnapshot, type GraphSnapshot, type NodeSnapshot } from './snapshot.js';
import type {
  ActivityCommit,
  ClaimInfoResult,
  ClaimResult,
  OrkInfo,
  ReleaseResult,
} from './protocol.js';
import type { EdgeSpec, NodeStatus } from './types.js';

/**
 * The client seam. In build step 2 the CLI embeds the library and IS the
 * single writer (DirectClient). Step 3 wraps the same interface in the
 * daemon's RPC surface and adds a socket transport, so every consumer —
 * CLI, daemon, canvas UI — speaks one vocabulary.
 *
 * That vocabulary — `OrkInfo` and the `CLIENT_OPS` list — lives in
 * `protocol.ts` instead of here, where a browser client can reach it without
 * dragging the store in behind it.
 */
export interface OrkClient {
  info(): Promise<OrkInfo>;
  snapshot(): Promise<GraphSnapshot>;
  resolve(ref: string): Promise<NodeSnapshot>;
  create(input: CreateNodeInput): Promise<NodeSnapshot>;
  setStatus(id: string, status: NodeStatus): Promise<NodeSnapshot>;
  setTitle(id: string, title: string): Promise<NodeSnapshot>;
  setParent(id: string, parent: string | null): Promise<NodeSnapshot>;
  retype(id: string, type: string): Promise<NodeSnapshot>;
  addEdge(id: string, edge: EdgeSpec): Promise<NodeSnapshot>;
  removeEdge(id: string, edge: EdgeSpec): Promise<NodeSnapshot>;
  setBindings(id: string, patch: Record<string, number | string | null>): Promise<NodeSnapshot>;
  setMeta(id: string, patch: Record<string, unknown>): Promise<NodeSnapshot>;
  /**
   * Replace the body, naming the version it replaces (`01M21W85DD`).
   *
   * `expectBodyVersion` is required, not optional: a save that names none is
   * refused with `ORK_PRECONDITION_REQUIRED`, and one that names a version the
   * node has moved past is refused with `ORK_BODY_CONFLICT` carrying the
   * current body and version. The reply's `bodyVersion` is what the next save
   * from the same caller must expect.
   */
  setBody(id: string, body: string, expectBodyVersion: string): Promise<NodeSnapshot>;
  /** Take the claim, or fail with ORK_CLAIM_CONFLICT naming who holds it. */
  claim(id: string, owner: string): Promise<ClaimResult>;
  /** Read the claim: the recovery path after an acquisition whose reply was lost. */
  claimInfo(id: string): Promise<ClaimInfoResult>;
  /** Give the claim back, naming its token. */
  release(id: string, token: string): Promise<ReleaseResult>;
  /** Break the claim without its token. Explicit, and separately named. */
  forceRelease(id: string): Promise<ReleaseResult>;
  archive(id: string): Promise<NodeSnapshot>;
  restore(id: string): Promise<NodeSnapshot>;
  readLayout(canvasId: string): Promise<unknown | null>;
  writeLayout(canvasId: string, data: unknown): Promise<boolean>;
  readPrompt(name: string): Promise<string>;
  /**
   * Add node types to the data branch's taxonomy — one commit, any count. A
   * new non-seed type named in `statuses` gets exactly those, in order.
   */
  addTypes(names: readonly string[], statuses?: DeclaredStatuses): Promise<AddTypesResult>;
  /** Adopt every seed type this branch is missing, in one commit. */
  adoptSeedTypes(): Promise<AddTypesResult>;
  sync(): Promise<SyncResult>;
  nodeHistory(id: string): Promise<string>;
  activityLog(count: number): Promise<ActivityCommit[]>;
  close(): Promise<void>;
}

export class DirectClient implements OrkClient {
  constructor(readonly store: OrkStore) {}

  static async open(cwd: string): Promise<DirectClient> {
    return new DirectClient(await OrkStore.open(cwd));
  }

  async info(): Promise<OrkInfo> {
    return {
      repoRoot: this.store.repoRoot,
      dataDir: this.store.dataDir,
      branch: this.store.branch,
      config: this.store.config,
    };
  }

  async snapshot(): Promise<GraphSnapshot> {
    // The graph is re-read from disk every time and the recency map is not:
    // the map is a fact about the branch's commits, and the store drops it the
    // moment a commit it did not make could have landed. Forcing it here would
    // put a full `git log` on the path of every read.
    const [graph, activity] = await Promise.all([this.store.load(true), this.store.lastActivity()]);
    return toSnapshot(graph, activity);
  }

  private async view(id: string): Promise<NodeSnapshot> {
    const snap = await this.snapshot();
    const node = snap.nodes.find((n) => n.fm.id === id);
    if (!node) throw new Error(`node ${id} vanished after write`);
    return node;
  }

  async resolve(ref: string): Promise<NodeSnapshot> {
    const node = await this.store.resolve(ref);
    return this.view(node.fm.id);
  }

  async create(input: CreateNodeInput): Promise<NodeSnapshot> {
    return this.view((await this.store.createNode(input)).fm.id);
  }

  async setStatus(id: string, status: NodeStatus): Promise<NodeSnapshot> {
    return this.view((await this.store.setStatus(id, status)).fm.id);
  }

  async setTitle(id: string, title: string): Promise<NodeSnapshot> {
    return this.view((await this.store.setTitle(id, title)).fm.id);
  }

  async setParent(id: string, parent: string | null): Promise<NodeSnapshot> {
    return this.view((await this.store.setParent(id, parent)).fm.id);
  }

  async retype(id: string, type: string): Promise<NodeSnapshot> {
    return this.view((await this.store.retype(id, type)).fm.id);
  }

  async addEdge(id: string, edge: EdgeSpec): Promise<NodeSnapshot> {
    return this.view((await this.store.addEdge(id, edge)).fm.id);
  }

  async removeEdge(id: string, edge: EdgeSpec): Promise<NodeSnapshot> {
    return this.view((await this.store.removeEdge(id, edge)).fm.id);
  }

  async setBindings(
    id: string,
    patch: Record<string, number | string | null>,
  ): Promise<NodeSnapshot> {
    return this.view((await this.store.setBindings(id, patch)).fm.id);
  }

  async setMeta(id: string, patch: Record<string, unknown>): Promise<NodeSnapshot> {
    return this.view((await this.store.setMeta(id, patch)).fm.id);
  }

  async setBody(id: string, body: string, expectBodyVersion: string): Promise<NodeSnapshot> {
    return this.view((await this.store.setBody(id, body, expectBodyVersion)).fm.id);
  }

  async claim(id: string, owner: string): Promise<ClaimResult> {
    const held = await this.store.acquireClaim(id, owner);
    return { node: await this.view(held.node.fm.id), owner: held.owner, token: held.token };
  }

  async claimInfo(id: string): Promise<ClaimInfoResult> {
    const read = await this.store.readClaim(id);
    return { node: await this.view(read.node.fm.id), owner: read.owner, token: read.token };
  }

  async release(id: string, token: string): Promise<ReleaseResult> {
    const given = await this.store.releaseClaim(id, token);
    return { node: await this.view(given.node.fm.id), owner: given.owner, forced: given.forced };
  }

  async forceRelease(id: string): Promise<ReleaseResult> {
    const broken = await this.store.forceReleaseClaim(id);
    return { node: await this.view(broken.node.fm.id), owner: broken.owner, forced: broken.forced };
  }

  async archive(id: string): Promise<NodeSnapshot> {
    return this.view((await this.store.archive(id)).fm.id);
  }

  async restore(id: string): Promise<NodeSnapshot> {
    return this.view((await this.store.restore(id)).fm.id);
  }

  readLayout(canvasId: string): Promise<unknown | null> {
    return this.store.readLayout(canvasId);
  }

  writeLayout(canvasId: string, data: unknown): Promise<boolean> {
    return this.store.writeLayout(canvasId, data);
  }

  readPrompt(name: string): Promise<string> {
    return this.store.readPrompt(name);
  }

  addTypes(names: readonly string[], statuses?: DeclaredStatuses): Promise<AddTypesResult> {
    return this.store.addTypes(names, statuses);
  }

  adoptSeedTypes(): Promise<AddTypesResult> {
    return this.store.adoptSeedTypes();
  }

  sync(): Promise<SyncResult> {
    return this.store.sync();
  }

  nodeHistory(id: string): Promise<string> {
    return this.store.nodeHistory(id);
  }

  activityLog(count: number): Promise<ActivityCommit[]> {
    return this.store.activityLog(count);
  }

  async close(): Promise<void> {
    await this.store.idle();
  }
}
