import {
  OrkStore,
  toSnapshot,
  type CreateNodeInput,
  type EdgeSpec,
  type GraphSnapshot,
  type NodeSnapshot,
  type NodeStatus,
  type OrkConfig,
  type SyncResult,
} from '@ork/core';

/**
 * The client seam. In build step 2 the CLI embeds the library and IS the
 * single writer (DirectClient). Step 3 adds a SocketClient over the daemon
 * API and the CLI flips to a thin client without command code changing.
 */
export interface OrkInfo {
  repoRoot: string;
  dataDir: string;
  branch: string;
  config: OrkConfig;
}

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
  setBody(id: string, body: string): Promise<NodeSnapshot>;
  archive(id: string): Promise<NodeSnapshot>;
  readLayout(canvasId: string): Promise<unknown | null>;
  writeLayout(canvasId: string, data: unknown): Promise<boolean>;
  readPrompt(name: string): Promise<string>;
  sync(): Promise<SyncResult>;
  nodeHistory(id: string): Promise<string>;
  close(): Promise<void>;
}

export class DirectClient implements OrkClient {
  constructor(private store: OrkStore) {}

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
    return toSnapshot(await this.store.load(true));
  }

  private async view(id: string): Promise<NodeSnapshot> {
    const snap = toSnapshot(await this.store.load(true));
    const node = snap.nodes.find((n) => n.fm.id === id);
    if (!node) throw new Error(`node ${id} vanished after write`);
    return node;
  }

  async resolve(ref: string): Promise<NodeSnapshot> {
    const node = await this.store.resolve(ref);
    return this.view(node.fm.id);
  }

  async create(input: CreateNodeInput): Promise<NodeSnapshot> {
    const node = await this.store.createNode(input);
    return this.view(node.fm.id);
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

  async setBody(id: string, body: string): Promise<NodeSnapshot> {
    return this.view((await this.store.setBody(id, body)).fm.id);
  }

  async archive(id: string): Promise<NodeSnapshot> {
    return this.view((await this.store.archive(id)).fm.id);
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

  sync(): Promise<SyncResult> {
    return this.store.sync();
  }

  nodeHistory(id: string): Promise<string> {
    return this.store.nodeHistory(id);
  }

  async close(): Promise<void> {
    await this.store.idle();
  }
}

/**
 * Pick the transport. ORK_SOCKET (exported into worker sessions) or a live
 * daemon socket means thin client; otherwise embed the library directly.
 * The socket transport lands with the daemon in build step 3.
 */
export async function openClient(cwd: string): Promise<OrkClient> {
  const socketPath = process.env.ORK_SOCKET;
  if (socketPath) {
    const { SocketClient } = await import('./socket-client.js').catch(() => ({ SocketClient: null as never }));
    if (SocketClient) {
      const socket = await SocketClient.connect(socketPath).catch(() => null);
      if (socket) return socket;
    }
  }
  return DirectClient.open(cwd);
}
