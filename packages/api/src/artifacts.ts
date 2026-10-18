import {
  committedTypeAddition,
  parseConfig,
  type DeclaredStatuses,
  type OrkStore,
  type ServerArtifactResult,
  type ServerMutationOptions,
  type ServerMutationOutcome,
} from '@ork/core';
import type { GraphRecoveryView, RecoveryCommit } from '@ork/core/managed-state';
import { CANVAS_ID_RE, configVersionOf, isLayoutDocument, layoutVersionOf } from '@ork/core/remote';
import { GraphRefusal, type CommittedSnapshot } from './authority.js';

/**
 * Taxonomy additions and graph-owned layout writes over the shared operation
 * layer (ticket `01M44WR8TY`; specification `01M44SZ5ZZ` §4–§6).
 *
 * Two graph artifacts, each compared as a whole:
 *
 * | Operation | Artifact | Lane precondition | Refusal |
 * | --- | --- | --- | --- |
 * | `addTypes` | `config.yml` | the complete configuration version | `ORK_OBJECT_CONFLICT` |
 * | `adoptSeedTypes` | `config.yml` | the complete configuration version | `ORK_OBJECT_CONFLICT` |
 * | `writeLayout` | `layout/<canvasId>.json` | that one canvas's layout version | `ORK_OBJECT_CONFLICT` |
 *
 * The versions are the very tokens the reads expose — `info`'s
 * `configVersion` and `readLayout`'s `version` — computed by the same shared
 * functions, so a client names what it read. Each is checked in the lane,
 * again at the committing transition, and a third time by the store's server
 * seam inside its own queue, where the whole compare-validate-commit is one
 * step.
 *
 * **Taxonomy.** `addTypes` adds the named types — a seed type's own block
 * verbatim, any other name the fixed scaffold, exactly as `ork config
 * add-type` does, or a new non-seed type with the statuses `statuses`
 * declares for it — and `adoptSeedTypes` every seed type the configuration
 * lacks. Names already declared are no-ops: when nothing is missing, the
 * answer is a durable committed receipt with `changed: false` and no commit.
 * The resulting configuration must parse and must leave every existing type
 * rule — status names, freeze and app-authored rules included — and the edge
 * types exactly as they were: an addition can never thaw a frozen decision or
 * make an app-authored record editable. There is no configuration replacement:
 * a client names types, never text.
 *
 * **Layout.** The legacy graph-owned layout document of one canvas, a JSON
 * object, written as the local store always wrote it. The canvas ID is the
 * read grammar and names exactly one file under `layout/`; a canvas whose
 * name differs from another only by case, a symlink or anything that is not a
 * regular file refuses, so no write reaches another canvas or any other path.
 * Ordinary device view state — tabs, camera, preferences — is not this: it is
 * ClientPersistence on the device and never a graph write.
 *
 * The durable result descriptor is the same whether the answer is live, an
 * identical retry or reconstructed by restart reconciliation from the
 * committed bytes: `{ canvasId, version }` or `{ added, configVersion }`.
 */

export const ARTIFACT_WRITES = ['writeLayout', 'addTypes', 'adoptSeedTypes'] as const;
export type ArtifactWriteName = (typeof ARTIFACT_WRITES)[number];

export function isArtifactWrite(name: string): name is ArtifactWriteName {
  return (ARTIFACT_WRITES as readonly string[]).includes(name);
}

/** The committed file a taxonomy write changes; a layout write changes `layout/<canvasId>.json`. */
const CONFIG_FILE = 'config.yml';

/** What the lane read of the addressed artifact, for the recheck at the committing transition. */
export interface ArtifactObservation {
  layoutVersion?: string;
}

/** Read the addressed layout's current version in the lane, where the worktree holds exactly the accepted head. */
export async function observeArtifactWrite(store: OrkStore, operation: ArtifactWriteName, args: Record<string, unknown>): Promise<ArtifactObservation> {
  if (operation !== 'writeLayout') return {};
  return { layoutVersion: await store.layoutVersion(args.canvasId as string) };
}

/**
 * The operation's own preconditions against the lane-current snapshot and
 * what the lane observed. Run in the lane and again inside the authorization
 * gate; a refusal here is a rejected receipt with nothing written.
 */
export function checkArtifactWrite(
  operation: ArtifactWriteName,
  args: Record<string, unknown>,
  snapshot: CommittedSnapshot,
  observed: ArtifactObservation,
): void {
  if (operation === 'writeLayout') {
    const canvasId = args.canvasId as string;
    if (!CANVAS_ID_RE.test(canvasId)) throw new GraphRefusal(`bad canvas id '${canvasId}'`, 'ORK_VALIDATION', { field: 'canvasId' });
    if (!isLayoutDocument(args.layout)) {
      throw new GraphRefusal('a layout document is a JSON object', 'ORK_VALIDATION', { field: 'layout', reason: 'not a layout document' });
    }
    if (observed.layoutVersion === undefined) throw new GraphRefusal('the layout was not observed in the lane', 'ORK_UNAVAILABLE');
    if (observed.layoutVersion !== args.expectVersion) {
      throw new GraphRefusal(`the layout of canvas ${canvasId} is not the version expected`, 'ORK_OBJECT_CONFLICT', {
        canvasId,
        currentVersion: observed.layoutVersion,
      });
    }
    return;
  }
  const config = snapshot.graph.taxonomy;
  if (config === undefined) throw new GraphRefusal('this graph has no readable configuration', 'ORK_UNAVAILABLE');
  const current = configVersionOf(config);
  if (current !== args.expectConfigVersion) {
    throw new GraphRefusal('the configuration is not the version expected', 'ORK_OBJECT_CONFLICT', { currentConfigVersion: current });
  }
}

/** Exactly one mutation, through the store's server seam. */
export function mutateArtifactWrite(
  store: OrkStore,
  operation: ArtifactWriteName,
  args: Record<string, unknown>,
  identity: ServerMutationOptions,
): Promise<ServerMutationOutcome<ServerArtifactResult>> {
  switch (operation) {
    case 'writeLayout':
      return store.serverWriteLayout(args.canvasId as string, args.layout, args.expectVersion as string, identity);
    case 'addTypes':
      return store.serverAddTypes(args.names as string[], args.expectConfigVersion as string, identity, (args.statuses as DeclaredStatuses | undefined) ?? {});
    case 'adoptSeedTypes':
      return store.serverAdoptSeedTypes(args.expectConfigVersion as string, identity);
  }
}

/** The durable result descriptor: the artifact's identity and new version, never its content. */
export function describeArtifactWrite(operation: ArtifactWriteName, result: ServerArtifactResult): Record<string, unknown> {
  if (operation === 'writeLayout') {
    const layout = result as { canvasId: string; version: string };
    return { canvasId: layout.canvasId, version: layout.version };
  }
  const types = result as { added: string[]; configVersion: string };
  return { added: [...types.added], configVersion: types.configVersion };
}

// ── restart reconciliation ──────────────────────────────────────────────

/** Why a marker commit is not this artifact operation's commit, beyond the shared identity checks, or null. */
export function artifactMarkerMismatch(operation: ArtifactWriteName, commit: RecoveryCommit): string | null {
  const m = commit.marker!;
  if (m.reservedIds.length !== 0) return 'reserved IDs on an artifact write';
  if (m.affectedIds.length !== 0) return 'affected nodes on an artifact write';
  const file = commit.files[0]!;
  if (operation === 'writeLayout') {
    const match = /^layout\/(.+)\.json$/.exec(file);
    if (match === null || !CANVAS_ID_RE.test(match[1]!)) return `the commit's file ${file} is not a canvas layout`;
    return null;
  }
  if (file !== CONFIG_FILE) return `the commit's file ${file} is not the configuration`;
  return null;
}

/**
 * A recovered artifact commit's result descriptor, read back from the
 * committed bytes and, for a taxonomy addition, the subject the same commit
 * carries beside its marker — so it is exactly what the live answer recorded. Null when it cannot be read back
 * reliably; the operation is then held.
 */
export async function recoverArtifactResult(view: GraphRecoveryView, operation: ArtifactWriteName, commit: RecoveryCommit): Promise<Record<string, unknown> | null> {
  const file = commit.files[0]!;
  const content = await view.committedFile(commit.revision, file);
  if (content === null) return null;
  try {
    if (operation === 'writeLayout') {
      const canvasId = /^layout\/(.+)\.json$/.exec(file)![1]!;
      if (!isLayoutDocument(JSON.parse(content))) return null;
      return { canvasId, version: layoutVersionOf(content) };
    }
    // The parent's configuration is not in the worktree; the commit's own subject names the additions,
    // and they must be exactly the types the committed configuration ends with.
    const added = committedTypeAddition(commit.subject, content);
    if (added === null) return null;
    return { added, configVersion: configVersionOf(parseConfig(content)) };
  } catch {
    return null;
  }
}
