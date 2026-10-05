import {
  bodyVersion,
  claimOf,
  type OrkNode,
  type OrkStore,
  type ServerMutationOptions,
  type ServerMutationOutcome,
} from '@ork/core';
import { claimVersion } from '@ork/core/remote';
import { GraphRefusal, nodeView, type CommittedSnapshot } from './authority.js';

/**
 * Claims and close-outs over the shared operation layer (ticket
 * `01M44WR77D`; specification `01M44SZ5ZZ` §4–§6, §12).
 *
 * A **claim** is durable graph coordination data: an owner label and a
 * 256-bit token in the node's metadata, committed like any other graph edit,
 * with no expiry, heartbeat or connection behind it — a disconnect or a
 * service restart leaves it exactly where it was. Its token is graph data a
 * reader of the graph may see (`claimInfo`), never a bearer credential: it
 * authenticates nothing and is unrelated to the key or OAuth carrier the
 * request arrived with.
 *
 * | Operation | Lane precondition | Refusal |
 * | --- | --- | --- |
 * | `claim` | the node is unclaimed — whatever the labels | `ORK_CLAIM_CONFLICT` |
 * | `release` | the token given is the current claim's token | `ORK_CLAIM_TOKEN_MISMATCH` |
 * | `forceRelease` | the claim version is the one the caller inspected | `ORK_OBJECT_CONFLICT` |
 * | `closeout` | the parent exists in this graph | `ORK_NOT_FOUND` |
 *
 * Each is checked in the lane and again at the committing transition, then
 * the store's server seam applies the local claim rules exactly — freeze,
 * app-authored provenance and claim protection included — so a frozen
 * decision refuses a release as it always has. A **close-out** is the
 * sanctioned session record: a reserved node ID, the `session close`
 * summary rules, born closed and never rewritten afterwards; generic create
 * still refuses the type.
 *
 * The answer to a lost reply is the operation's receipt — the same ID
 * retried, or `operationStatus` — and `claimInfo`; never a second
 * acquisition under a new ID, which would conflict with the caller's own
 * claim. A committed acquisition's result descriptor keeps its owner and
 * token, so the identical retry hands back the original token; restart
 * reconciliation reads both back from the committed node.
 *
 * Nothing here runs a process other than the store's own constrained graph
 * Git, and nothing starts an ATC session, a shell or source work.
 */

export const CLAIM_WRITES = ['claim', 'release', 'forceRelease', 'closeout'] as const;
export type ClaimWriteName = (typeof CLAIM_WRITES)[number];

export function isClaimWrite(name: string): name is ClaimWriteName {
  return (CLAIM_WRITES as readonly string[]).includes(name);
}

/** The claim a node carries as `claimInfo` answers it: owner and token, or null; a legacy claim has a null token. */
export function claimInfo(node: OrkNode): Record<string, unknown> {
  const { owner, token } = claimOf(node.fm.meta);
  return {
    nodeId: node.fm.id,
    claim: owner === null ? null : { owner, token },
    claimVersion: claimVersion(node.fm),
    node: nodeView(node),
  };
}

/** `claimInfo` against one immutable committed snapshot. */
export function claimInfoOf(snapshot: CommittedSnapshot, nodeId: string): Record<string, unknown> {
  const node = snapshot.graph.get(nodeId);
  if (node === undefined) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND');
  return claimInfo(node);
}

/**
 * The operation's own preconditions against the lane-current snapshot. Run
 * in the lane and again inside the authorization gate; a refusal here is a
 * rejected receipt with nothing written.
 */
export function checkClaimWrite(operation: ClaimWriteName, args: Record<string, unknown>, snapshot: CommittedSnapshot, reservedNodeId: string | null): void {
  const { graph } = snapshot;
  if (operation === 'closeout') {
    const parentId = args.parentId as string;
    if (!graph.has(parentId)) throw new GraphRefusal(`no node ${parentId}`, 'ORK_NOT_FOUND', { field: 'parentId' });
    if (reservedNodeId === null) throw new GraphRefusal('a close-out has no reserved node ID', 'ORK_UNAVAILABLE');
    return;
  }
  const nodeId = args.nodeId as string;
  const node = graph.get(nodeId);
  if (node === undefined) throw new GraphRefusal(`no node ${nodeId}`, 'ORK_NOT_FOUND');
  const current = claimOf(node.fm.meta);
  if (operation === 'claim') {
    // One winner: an equal label is not proof of the same claimant.
    if (current.owner !== null) throw new GraphRefusal(`${nodeId} is claimed`, 'ORK_CLAIM_CONFLICT', { nodeId, owner: current.owner });
  } else if (operation === 'release') {
    if (current.token === null || current.token !== args.token) {
      throw new GraphRefusal(`that is not the current claim token for ${nodeId}`, 'ORK_CLAIM_TOKEN_MISMATCH', {
        nodeId,
        owner: current.owner,
      });
    }
  } else if (claimVersion(node.fm) !== args.expectClaimVersion) {
    throw new GraphRefusal(`the claim on ${nodeId} is not the one inspected`, 'ORK_OBJECT_CONFLICT', {
      nodeId,
      currentClaimVersion: claimVersion(node.fm),
    });
  }
}

/** Exactly one mutation, through the store's server seam. */
export function mutateClaimWrite(
  store: OrkStore,
  operation: ClaimWriteName,
  args: Record<string, unknown>,
  reservedNodeId: string | null,
  identity: ServerMutationOptions,
): Promise<ServerMutationOutcome<OrkNode>> {
  switch (operation) {
    case 'claim':
      return store.serverAcquireClaim(args.nodeId as string, args.owner as string, identity);
    case 'release':
      return store.serverReleaseClaim(args.nodeId as string, args.token as string, identity);
    case 'forceRelease':
      return store.serverForceReleaseClaim(args.nodeId as string, args.expectClaimVersion as string, identity);
    case 'closeout':
      return store.serverCloseout(
        reservedNodeId!,
        {
          parentId: args.parentId as string,
          markdown: args.markdown as string,
          ...(args.title === undefined ? {} : { title: args.title as string }),
        },
        identity,
      );
  }
}

/**
 * The durable result descriptor: identities and versions, never a body. An
 * acquisition keeps its owner and token — coordination data already in the
 * committed node — so the identical retry of a lost acquisition returns the
 * original token. Reconciliation builds the same descriptor from the
 * committed node, so a recovered outcome answers like a live one.
 */
export function describeClaimWrite(operation: ClaimWriteName, node: OrkNode): Record<string, unknown> {
  const base = { nodeId: node.fm.id, bodyVersion: bodyVersion(node.body) };
  switch (operation) {
    case 'claim': {
      const { owner, token } = claimOf(node.fm.meta);
      return { ...base, owner, token, claimVersion: claimVersion(node.fm) };
    }
    case 'release':
      return { ...base, claimVersion: claimVersion(node.fm), forced: false };
    case 'forceRelease':
      return { ...base, claimVersion: claimVersion(node.fm), forced: true };
    case 'closeout':
      return { ...base, type: node.fm.type, status: node.fm.status, parentId: node.fm.parent ?? null };
  }
}
