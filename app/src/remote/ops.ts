import {
  bindingKeyVersion,
  edgeMembershipVersion,
  metaKeyVersion,
  type NodeVersions,
  type OperationName,
  type Receipt,
} from '@ork/core/remote';
import type {
  ActivityCommit,
  ClaimInfoResult,
  ClaimResult,
  ClientOp,
  EdgeSpec,
  GraphSnapshot,
  NodeFrontmatter,
  NodeSnapshot,
  OrkConfig,
  OrkInfo,
  ReleaseResult,
} from '@ork/core/types';
import { RemoteGraphError, type RemoteGraphBridge, type RemoteGraphRef, type WriteAnswer } from './bridge.js';

/**
 * The desktop's existing graph vocabulary over the shared operations
 * (`01M44WRMWZ`; specification `01M44SZ5ZZ` §4, §5 and §8).
 *
 * Panels and the canvas call `rpc(op, args)` with the `OrkClient` names and
 * positional arguments they always have. For a migrated graph this module
 * turns each call into the contract operation it is, with:
 *
 * - **the versions the reader saw.** A field write names the version token of
 *   the node in the snapshot on screen — the precondition is what the reader
 *   decided against, not something fetched at send time. A refused write is
 *   reported, never repaired by rereading and retrying;
 * - **the generation on screen**, as `expectGeneration`;
 * - **a fresh operation ID** for every new request, which the CLI bridge
 *   records durably before sending. A lost answer is `unknown` under that ID
 *   and is settled by its receipt — never resent under a new one.
 *
 * Body saves are not here: they go through the durable draft saver
 * (`remote/drafts.ts`). Operations this window does not use for a migrated
 * graph — the graph-owned layout artifact among them, since views are device
 * state — refuse explicitly; nothing falls back to a local writer.
 */

/** What a call needs to know about the graph it is for. */
export interface OpsContext {
  ref: RemoteGraphRef;
  bridge: RemoteGraphBridge;
  /** The authority generation of the snapshot on screen, or null before one arrives. */
  generation(): string | null;
  /** The snapshot on screen, or null. Nodes carry their version tokens. */
  snapshot(): GraphSnapshot | null;
  /** The checkout this graph is associated with on this device, if any. */
  checkout: string | null;
  newOperationId(): string;
  /** Told about every write: sent, then its definite or uncertain outcome. */
  onWrite?(event: WriteEvent): void;
}

export type WriteEvent =
  | { kind: 'sent'; operationId: string; operation: OperationName; graphId: string }
  | { kind: 'committed'; operationId: string; operation: OperationName; graphId: string; receipt: Receipt; result: Record<string, unknown> }
  | { kind: 'failed'; operationId: string; operation: OperationName; graphId: string; error: RemoteGraphError };

type VersionedNode = NodeSnapshot & { versions?: NodeVersions };

/** What the canvas's create sends: `OrkClient.create`'s input, as the webview can name it. */
interface CreateNodeInput {
  type: string;
  title: string;
  body?: string;
  status?: string;
  parent?: string;
  edges?: EdgeSpec[];
  bindings?: Record<string, number | string>;
  meta?: Record<string, unknown>;
}

const refuse = (message: string, code = 'ORK_CAPABILITY_UNSUPPORTED'): never => {
  throw new RemoteGraphError(message, code, { outcome: 'refused' });
};

/** The shown node, with its versions. A node the reader cannot see is not written against blind. */
function shown(ctx: OpsContext, id: string): VersionedNode {
  const node = ctx.snapshot()?.nodes.find((n) => n.fm.id === id) as VersionedNode | undefined;
  if (node === undefined) {
    return refuse(`node ${id} is not in the graph on screen; nothing was sent`, 'ORK_NOT_FOUND');
  }
  if (node.versions === undefined) {
    return refuse(`node ${id} arrived without its version tokens; nothing was sent`, 'ORK_PRECONDITION_REQUIRED');
  }
  return node;
}

function generationOf(ctx: OpsContext): string {
  const generation = ctx.generation();
  if (generation === null) {
    return refuse('this graph has not loaded from the service yet; nothing was sent', 'ORK_UNAVAILABLE');
  }
  return generation;
}

/** A node as a write answered it, put back in the snapshot shape the panels hold. */
export function asNodeSnapshot(answered: unknown, onScreen: NodeSnapshot | undefined): NodeSnapshot {
  const node = answered as { fm: NodeFrontmatter; body: string; bodyVersion: string; versions?: NodeVersions };
  return {
    fm: node.fm,
    body: node.body,
    bodyVersion: node.bodyVersion,
    file: onScreen?.file ?? '',
    // Graph-derived facts (blocked, superseded, recency) come with the next
    // snapshot; until then the ones on screen stand, never invented ones.
    derived: onScreen?.derived ?? {
      category: undefined,
      archived: node.fm.archived === true,
      blocked: false,
      blockers: [],
      superseded: false,
      supersededBy: [],
      lastActivity: null,
    },
    ...(node.versions === undefined ? {} : { versions: node.versions }),
  } as NodeSnapshot;
}

async function write(
  ctx: OpsContext,
  operation: OperationName,
  args: Record<string, unknown>,
): Promise<WriteAnswer> {
  const operationId = ctx.newOperationId();
  const stamped = { operationId, expectGeneration: generationOf(ctx), ...args };
  const graphId = ctx.ref.graphId;
  ctx.onWrite?.({ kind: 'sent', operationId, operation, graphId });
  try {
    const answer = await ctx.bridge.write(ctx.ref, operation, stamped);
    ctx.onWrite?.({ kind: 'committed', operationId, operation, graphId, receipt: answer.receipt, result: answer.result });
    return answer;
  } catch (err) {
    const error = err as RemoteGraphError;
    ctx.onWrite?.({ kind: 'failed', operationId, operation, graphId, error });
    throw error;
  }
}

async function nodeWrite(ctx: OpsContext, operation: OperationName, id: string, args: Record<string, unknown>): Promise<NodeSnapshot> {
  const answer = await write(ctx, operation, { nodeId: id, ...args });
  const onScreen = ctx.snapshot()?.nodes.find((n) => n.fm.id === id);
  return asNodeSnapshot(answer.result.node, onScreen);
}

const edgeArgs = (node: VersionedNode, edge: EdgeSpec) => ({
  edgeType: edge.type,
  to: edge.to,
  expectVersion: edgeMembershipVersion(node.fm, edge.type, edge.to),
});

/** `info` as the panels hold it: no server paths, the associated checkout where there is one. */
export function remoteInfo(config: OrkConfig, checkout: string | null): OrkInfo {
  return { repoRoot: checkout ?? '', dataDir: '', branch: 'orchestrator', config };
}

/** One `OrkClient` call against a migrated graph. */
export async function remoteCall(ctx: OpsContext, op: ClientOp, args: unknown[]): Promise<unknown> {
  const { bridge, ref } = ctx;
  const id = args[0] as string;
  switch (op) {
    case 'info': {
      const answer = await bridge.read<{ config: OrkConfig }>(ref, 'info');
      return remoteInfo(answer.result.config, ctx.checkout);
    }
    case 'snapshot':
      return (await bridge.read<GraphSnapshot>(ref, 'snapshot')).result;
    case 'resolve': {
      const answer = await bridge.read<{ node: unknown }>(ref, 'resolve', { ref: id });
      const node = answer.result.node as { fm: NodeFrontmatter };
      return asNodeSnapshot(node, ctx.snapshot()?.nodes.find((n) => n.fm.id === node.fm.id));
    }
    case 'create': {
      const input = args[0] as CreateNodeInput;
      const answer = await write(ctx, 'create', {
        type: input.type,
        title: input.title,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.parent === undefined ? {} : { parent: input.parent }),
        ...(input.edges === undefined ? {} : { edges: input.edges }),
        ...(input.bindings === undefined ? {} : { bindings: input.bindings }),
        ...(input.meta === undefined ? {} : { meta: input.meta }),
      });
      return asNodeSnapshot(answer.result.node, undefined);
    }
    case 'setStatus':
      return nodeWrite(ctx, 'setStatus', id, { status: args[1], expectVersion: shown(ctx, id).versions!.statusType });
    case 'setTitle':
      return nodeWrite(ctx, 'setTitle', id, { title: args[1], expectVersion: shown(ctx, id).versions!.title });
    case 'setParent':
      return nodeWrite(ctx, 'setParent', id, { parent: (args[1] as string | null) ?? null, expectVersion: shown(ctx, id).versions!.parent });
    case 'retype': {
      const v = shown(ctx, id).versions!;
      return nodeWrite(ctx, 'retype', id, { type: args[1], expectVersion: v.statusType, expectFrontmatterVersion: v.frontmatter });
    }
    case 'addEdge':
      return nodeWrite(ctx, 'addEdge', id, edgeArgs(shown(ctx, id), args[1] as EdgeSpec));
    case 'removeEdge':
      return nodeWrite(ctx, 'removeEdge', id, edgeArgs(shown(ctx, id), args[1] as EdgeSpec));
    case 'setBindings': {
      const node = shown(ctx, id);
      const patch = args[1] as Record<string, number | string | null>;
      const expectVersions = Object.fromEntries(Object.keys(patch).map((key) => [key, bindingKeyVersion(node.fm, key)]));
      return nodeWrite(ctx, 'setBindings', id, { patch, expectVersions });
    }
    case 'setMeta': {
      const node = shown(ctx, id);
      const patch = args[1] as Record<string, unknown>;
      const expectVersions = Object.fromEntries(Object.keys(patch).map((key) => [key, metaKeyVersion(node.fm, key)]));
      return nodeWrite(ctx, 'setMeta', id, { patch, expectVersions });
    }
    case 'archive':
    case 'restore':
      return nodeWrite(ctx, op, id, { expectVersion: shown(ctx, id).versions!.archived });
    case 'setBody':
      // Text goes through the durable draft saver, so it is on this device before it is on the wire.
      return refuse('a body save goes through the draft saver; nothing was sent', 'ORK_BAD_REQUEST');
    case 'claim': {
      const answer = await write(ctx, 'claim', { nodeId: id, owner: args[1] });
      const result: ClaimResult = {
        node: asNodeSnapshot(answer.result.node, ctx.snapshot()?.nodes.find((n) => n.fm.id === id)),
        owner: answer.result.owner as string,
        token: answer.result.token as string,
      };
      return result;
    }
    case 'claimInfo': {
      const answer = await bridge.read<{ claim: { owner: string; token: string | null } | null; node: unknown }>(ref, 'claimInfo', { nodeId: id });
      const result: ClaimInfoResult = {
        node: asNodeSnapshot(answer.result.node, ctx.snapshot()?.nodes.find((n) => n.fm.id === id)),
        owner: answer.result.claim?.owner ?? null,
        token: answer.result.claim?.token ?? null,
      };
      return result;
    }
    case 'release': {
      const answer = await write(ctx, 'release', { nodeId: id, token: args[1] });
      const result: ReleaseResult = {
        node: asNodeSnapshot(answer.result.node, ctx.snapshot()?.nodes.find((n) => n.fm.id === id)),
        owner: (answer.result.owner as string | undefined) ?? null,
        forced: false,
      };
      return result;
    }
    case 'forceRelease': {
      // The claim the reader is breaking is the one shown on screen: its version is what is named.
      const answer = await write(ctx, 'forceRelease', { nodeId: id, expectClaimVersion: shown(ctx, id).versions!.claim });
      const result: ReleaseResult = {
        node: asNodeSnapshot(answer.result.node, ctx.snapshot()?.nodes.find((n) => n.fm.id === id)),
        owner: (answer.result.owner as string | undefined) ?? null,
        forced: true,
      };
      return result;
    }
    case 'readPrompt':
      return (await bridge.read<{ body: string }>(ref, 'readPrompt', { name: id })).result.body;
    case 'addTypes':
    case 'adoptSeedTypes': {
      const info = await bridge.read<{ configVersion: string }>(ref, 'info');
      const answer = await write(ctx, op, {
        ...(op === 'addTypes' ? { names: args[0] } : {}),
        expectConfigVersion: info.result.configVersion,
      });
      const added = (answer.result.added as string[] | undefined) ?? [];
      const asked = op === 'addTypes' ? (args[0] as string[]) : [];
      return {
        added: added.map((name) => ({ name })),
        present: asked.filter((name) => !added.includes(name)),
        commit: answer.receipt.changed ? (answer.receipt.revision ?? null) : null,
      };
    }
    case 'sync':
      // A durable publication catch-up request: never a pull, rebase or push.
      return (await write(ctx, 'sync', {})).result;
    case 'nodeHistory': {
      const answer = await bridge.read<{ commits: ActivityCommit[] }>(ref, 'nodeHistory', { nodeId: id });
      return answer.result.commits.map((c) => `${c.hash.slice(0, 7)} ${c.timestamp} ${c.subject}`).join('\n');
    }
    case 'activityLog': {
      const limit = Math.max(1, Math.min(500, Number(args[0] ?? 50)));
      return (await bridge.read<{ commits: ActivityCommit[] }>(ref, 'activityLog', { limit })).result.commits;
    }
  }
  return refuse(`'${String(op)}' is not available for a migrated graph; nothing was sent and no local service was started`);
}
