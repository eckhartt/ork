import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statfsSync, writeSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { artifactBuild, newUlid, SERVER_MANIFEST_FORMAT } from '@ork/core';
import { canonicalJson } from '@ork/core/remote';
import { contentInventory, gitBlobId, historyInventory, parseTreeListing, readTreeFiles, type HistoryInventory } from '@ork/core/history-import';
import {
  checkPrivateDir,
  initializeRestoredService,
  ledgerOf,
  osActor,
  SERVICE_ID_RE,
  SERVICE_MIGRATIONS,
  startManagedState,
  type ManagedStateService,
  type ServiceFence,
  type TransactionFaults,
} from '@ork/core/managed-state';
import {
  openManagedService,
  restoreRef,
  type CheckpointTarget,
  type ImportRequest,
  type ManagedGitIdentity,
  type ManagedGraph,
  type ManagedService,
  type PublicationCredential,
  type PublicationTransport,
} from '@ork/core/supervised';
import { OrkError } from '@ork/core/types';
import { EXPORT_SCHEMA, checkpointRefs } from './checkpoint.js';
import { recordAudit } from './credentials.js';
import { advanceGraphRecoveryNeeded } from './registry.js';
import type { PublicationCredentialSource } from './publication.js';

/**
 * The ordinary administrator restore procedure: a recovery checkpoint
 * brought back into a fresh service home (specification `01M44SZ5ZZ` §11,
 * §9, §6; rulings `01M42P64PD`, `01M42P6BKR`, `01M42P681E`). Manual,
 * stopped-service maintenance in three explicit steps, each refusing
 * whatever it cannot verify and keeping everything it fetched or built for
 * inspection. It is not rollback software, not an automatic failover, not a
 * reverse handover and not a graph-data restore API: no graph operation,
 * data key or OAuth carrier can reach any of it, and nothing here deletes.
 *
 * 1. **Select** (`selectCheckpoint`) — in a private, empty workspace, never
 *    the target home: for each named private recovery target, read its
 *    recovery branch (or find a named checkpoint on it), fetch that
 *    checkpoint's three immutable refs through the graph's supervised restore
 *    capability, and verify every object, ref and hash the final manifest
 *    names: the manifest and export commits' exact trees, the export's blob
 *    ID, SHA-256 and size, its schema and migration ledger against this
 *    build, its identities against the manifest, the graph revision's
 *    complete history (`fsck --full`), its format-4 server-authority manifest
 *    naming the same service and graph, and the core loader. The verified
 *    export bytes and the selection document — the verified manifest of the
 *    restore — are written to the workspace. Anything missing, unexpected or
 *    incompatible refuses with a reason; nothing outside the workspace is
 *    touched.
 * 2. **Stage** (`stageRestore`) — into two empty private roots: the service
 *    is initialized under its **original** service ID with a new database
 *    incarnation, and the verified exports' non-secret metadata is loaded in
 *    that first transaction: registrations (each held `needs-recovery`,
 *    `restore-staged`, so nothing is served, published or checkpointed),
 *    access and suspension, registration history, import provenance,
 *    terminal receipts and their deduplication tombstones, publication
 *    configuration and the restored checkpoint, principals, credential
 *    records **revoked and without any hash**, and audit. No OAuth state
 *    exists. Then each graph store is fetched again from its recovery target,
 *    proved identical to the selection (commit IDs, history and content
 *    digests, loader problems) and enrolled — a new store ID and a fresh
 *    generation — through `enrollImportedGraph`, after the metadata is
 *    loaded.
 * 3. **Activate** (`activateRestore`) — only with evidence that the former
 *    service can never write again: its fence record (`fenceService`, written
 *    into its own host state after both its locks were free), or the
 *    administrator's explicit declaration that it is permanently gone. A
 *    planned recovery proves from the fence that every graph's accepted
 *    history and included metadata are in the restored checkpoint; a
 *    catastrophic one must accept, explicitly, the loss after the last
 *    checkpoint, which the report states graph by graph. Every start-time
 *    check runs again, each graph gets another fresh generation — never one
 *    a backup named — and its lifecycle becomes active.
 *
 * Afterwards the administrator issues new keys and initializes a fresh
 * OAuth state for new connector consent; clients rebind credentials, refresh
 * snapshots and reconcile drafts and uncertain saves. A receipt the
 * checkpoint holds answers as it did; an operation after it answers
 * `ORK_OPERATION_NOT_FOUND`, which is not proof it never ran, and a request
 * naming the former generation refuses `ORK_STALE_GENERATION` whatever its
 * body.
 */

export const ORK_RESTORE_REFUSED = 'ORK_RESTORE_REFUSED';
const SELECTION_KIND = 'ork-restore-selection';
const SELECTION_FORMAT = 1;
const EXPORT_KIND = 'ork-recovery-export';
const MANIFEST_KIND = 'ork-recovery-manifest';
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_REF = /^refs\/heads\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
const DECIMAL = /^[1-9][0-9]{0,19}$/;
/** The registration lifecycle reason a staged restore holds its graphs under. */
export const RESTORE_STAGED = 'restore-staged';

/** A refusal with a stable reason slug and safe details. */
export class RestoreError extends OrkError {
  constructor(
    message: string,
    readonly reason: string,
    readonly details: Record<string, unknown> = {},
    code = ORK_RESTORE_REFUSED,
  ) {
    super(message, code);
  }
}

function refuse(reason: string, message: string, details: Record<string, unknown> = {}): never {
  throw new RestoreError(message, reason, details);
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const now = (): string => new Date().toISOString();

/** Where the trusted transport reaches GitHub, and the connector's private credentials (never a data key). */
export interface RestoreTransport {
  transport: PublicationTransport;
  credentials: PublicationCredentialSource;
}

/** The managed Git a restore runs every child through. */
export interface RestoreRuntime {
  runner: string;
  git: string;
  identity: ManagedGitIdentity;
}

/** One private recovery target, as the administrator's records name it. */
export interface RecoverySource {
  /** The private recovery repository's stable GitHub repository ID. */
  repositoryId: string;
  /** The App installation the repository is reached through. */
  installationId: string;
  /** The recovery branch, `refs/heads/…`. */
  ref: string;
  /** A checkpoint on that branch; default: its head — the last complete checkpoint. */
  checkpointId?: string;
}

/** One timed step of the procedure. */
export interface TimedStep {
  step: string;
  startedAt: string;
  ms: number;
}

/** What a restore record names about where and with what it ran. Non-secret. */
export interface RestoreProvenance {
  /** The artifact build and the source revision and digest it was built from. */
  build: { id: string; revision: string; digest: string };
  runtime: { bun: string | null; platform: string; arch: string; kernel: string };
  git: string | null;
  filesystem: { path: string; type: string } | null;
}

function provenance(git: string | null, path: string | null): RestoreProvenance {
  const build = artifactBuild();
  let filesystem: RestoreProvenance['filesystem'] = null;
  if (path !== null) {
    try {
      filesystem = { path, type: `0x${statfsSync(path).type.toString(16)}` };
    } catch {
      filesystem = null;
    }
  }
  return {
    build: { id: build.id, revision: build.revision, digest: build.digest },
    runtime: { bun: typeof Bun === 'undefined' ? null : Bun.version, platform: process.platform, arch: process.arch, kernel: release() },
    git,
    filesystem,
  };
}

class Timer {
  readonly steps: TimedStep[] = [];
  async run<T>(step: string, work: () => Promise<T> | T): Promise<T> {
    const startedAt = now();
    const t0 = performance.now();
    try {
      return await work();
    } finally {
      this.steps.push({ step, startedAt, ms: Math.round(performance.now() - t0) });
    }
  }
}

/** A private, canonical, empty directory the procedure may fill. */
function checkEmptyPrivate(path: string, what: string): void {
  if (resolve(path) !== path) refuse('path', `${what} must be a canonical absolute path`);
  checkPrivateDir(path, what);
  if (realpathSync(path) !== path) refuse('path', `${what} must be reached without a symlink`);
  const found = readdirSync(path);
  if (found.length > 0) refuse('not-empty', `${what} ${path} is not empty (${found.slice(0, 5).join(', ')}); a restore never adopts an existing directory`);
}

/** Write a file once: owner-only, exclusive, fsynced with its directory. */
function writeExclusive(path: string, bytes: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const buffer = Buffer.from(bytes, 'utf8');
    let at = 0;
    while (at < buffer.length) at += writeSync(fd, buffer, at, buffer.length - at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dfd = openSync(dir, 'r');
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
}

function readPrivateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function checkSource(source: RecoverySource): RecoverySource {
  if (!DECIMAL.test(source?.repositoryId ?? '')) refuse('source', 'a recovery repository is named by its stable decimal GitHub repository ID');
  if (!DECIMAL.test(source.installationId ?? '')) refuse('source', 'a recovery installation is named by its decimal installation ID');
  if (!BRANCH_REF.test(source.ref ?? '')) refuse('source', 'a recovery ref is a branch ref such as refs/heads/ork-recovery');
  if (source.checkpointId !== undefined && !ULID.test(source.checkpointId)) refuse('source', 'a checkpoint is named by its ULID');
  return source;
}

// ── reading one checkpoint through the supervised restore capability ────

/** The remote side of one graph's recovery target, as this attempt reaches it. */
interface Reach {
  target: CheckpointTarget;
  credential: PublicationCredential;
  private: boolean;
}

async function reach(config: RestoreTransport, source: RecoverySource): Promise<Reach> {
  const access = await config.credentials.access(source.repositoryId, source.installationId);
  if (access.kind === 'degraded') {
    throw new RestoreError(`the recovery repository ${source.repositoryId} cannot be reached now (${access.reason}); nothing was restored — retry when the provider answers`, 'provider-degraded', { provider: access.reason }, 'ORK_UNAVAILABLE');
  }
  if (access.kind === 'not-granted') refuse('recovery-access-not-granted', `the GitHub App does not grant the recovery repository ${source.repositoryId} (${access.reason})`);
  const granted = access as Extract<typeof access, { kind: 'granted' }>;
  return {
    target: { transport: config.transport, repository: config.transport.scheme === 'file' ? `${source.repositoryId}.git` : `${granted.owner}/${granted.name}` },
    credential: granted.credential,
    private: granted.private === true,
  };
}

async function gitOut(graph: ManagedGraph, request: ImportRequest, what: string): Promise<string> {
  const result = await graph.importHistory(request);
  if (result.code !== 0) refuse(`git-${request.kind}`, `${what} failed (exit ${result.code})`);
  return result.stdout;
}

/** `ls-remote` of named recovery refs: their commits, absent ones left out. */
async function inspectRemote(graph: ManagedGraph, reached: Reach, refs: string[]): Promise<Map<string, string>> {
  const result = await graph.checkpoint({ kind: 'inspect', target: reached.target, refs, credential: reached.credential });
  if (result.code !== 0) {
    throw new RestoreError('the recovery repository could not be inspected; nothing was restored', 'remote-unreadable', {}, 'ORK_UNAVAILABLE');
  }
  const found = new Map<string, string>();
  for (const line of result.stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const ref = line.slice(tab + 1);
    if (!refs.includes(ref)) continue;
    if (found.has(ref)) refuse('remote-malformed', `the recovery repository answered ${ref} twice`);
    found.set(ref, line.slice(0, tab));
  }
  return found;
}

async function blob(graph: ManagedGraph, revision: string, name: 'export.json' | 'manifest.json'): Promise<string> {
  const result = await graph.restore({ kind: 'blob', revision, name });
  if (result.code !== 0) refuse('missing-artifact', `${name} is missing from checkpoint commit ${revision.slice(0, 12)}`);
  return result.stdout;
}

async function localRestoreRefs(graph: ManagedGraph, checkpointId: string): Promise<Map<string, string>> {
  const result = await graph.restore({ kind: 'local-refs', checkpointId });
  if (result.code !== 0) refuse('git-local-refs', 'the fetched checkpoint refs could not be listed');
  return new Map(result.stdout.split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
}

/** A tree's entries, path → { mode, type, oid }. */
async function treeEntries(graph: ManagedGraph, revision: string): Promise<Map<string, { mode: string; type: string; oid: string; size: number | null }>> {
  const listing = parseTreeListing(await gitOut(graph, { kind: 'tree', revision }, `listing ${revision.slice(0, 12)}`));
  return new Map(listing.map((e) => [e.path, e]));
}

type Json = Record<string, unknown>;

function asObject(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse('malformed', `${what} is not an object`);
  return value as Json;
}

function parseJson(text: string, what: string): Json {
  try {
    return asObject(JSON.parse(text), what);
  } catch (err) {
    if (err instanceof RestoreError) throw err;
    return refuse('malformed', `${what} is not JSON`);
  }
}

/** The fields of a credential record an export may carry: never a hash or secret. */
const CREDENTIAL_FIELDS = ['actorId', 'credentialId', 'issuedAt', 'replaces', 'revokedAt', 'revokedReason', 'tier'];

/** What one verified export must hold, checked against its manifest and this build. */
/** The sections an export of this schema holds; anything else is not something this build knows how to restore. */
const EXPORT_FIELDS = ['audit', 'checkpointId', 'createdAt', 'credentials', 'graph', 'kind', 'principals', 'schema', 'service'];
const EXPORT_GRAPH_FIELDS = Object.keys({
  access: true,
  checkpoints: true,
  enrollment: true,
  graphId: true,
  import: true,
  operations: true,
  pinned: true,
  publication: true,
  registration: true,
  registrationEvents: true,
});

function onlyKnown(value: Json, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) refuse('unknown-field', `${what} holds ${unknown.join(', ')}, which this build does not restore; it refuses rather than drop it`, { fields: unknown });
}

function checkExport(doc: Json, manifest: Json): void {
  if (doc.kind !== EXPORT_KIND) refuse('malformed', 'export.json is not a recovery export');
  if (doc.schema !== EXPORT_SCHEMA) refuse('incompatible-schema', `the export schema is ${String(doc.schema)}; this build restores schema ${EXPORT_SCHEMA}`, { schema: doc.schema });
  onlyKnown(doc, EXPORT_FIELDS, 'the export');
  if (doc.checkpointId !== manifest.checkpointId) refuse('identity-mismatch', 'the export names another checkpoint than its manifest');
  const service = asObject(doc.service, 'the export service');
  if (service.serviceId !== manifest.serviceId) refuse('identity-mismatch', 'the export names another service than its manifest');
  // Every migration the exporting service had applied must be one this build knows, in this build's order.
  const known = ledgerOf(SERVICE_MIGRATIONS).map((m) => m.name);
  const ledger = Array.isArray(service.migrations) ? (service.migrations as unknown[]) : refuse('malformed', 'the export names no migration ledger');
  const prefix = known.slice(0, ledger.length);
  if (ledger.length === 0 || ledger.some((name, i) => name !== prefix[i])) {
    refuse('incompatible-schema', 'the exporting service\'s metadata schema is not one this build knows (newer or foreign); restore it with a build that does', { ledger });
  }
  const graph = asObject(doc.graph, 'the export graph');
  onlyKnown(graph, EXPORT_GRAPH_FIELDS, 'the export graph');
  if (graph.graphId !== manifest.graphId) refuse('identity-mismatch', 'the export names another graph than its manifest');
  const enrollment = asObject(graph.enrollment, 'the export enrollment');
  const pinned = asObject(graph.pinned, 'the export pin');
  const mgraph = asObject(manifest.graph, 'the manifest graph');
  if (pinned.revision !== mgraph.revision || enrollment.acceptedHead !== mgraph.revision) refuse('identity-mismatch', 'the export pins another revision than its manifest');
  if (pinned.recoveryNeededSequence !== manifest.capturedSequence) refuse('identity-mismatch', 'the export captured another sequence than its manifest');
  if (enrollment.format !== SERVER_MANIFEST_FORMAT || mgraph.format !== SERVER_MANIFEST_FORMAT) {
    refuse('incompatible-format', `the checkpointed graph is format ${String(enrollment.format)}; this build restores format ${SERVER_MANIFEST_FORMAT}`);
  }
  const registration = asObject(graph.registration, 'the export registration');
  if (registration.provider !== 'github' || !DECIMAL.test(String(registration.repositoryId))) refuse('malformed', 'the export registration names no stable GitHub repository');
  for (const c of Array.isArray(doc.credentials) ? (doc.credentials as unknown[]) : refuse('malformed', 'the export names no credential records')) {
    const keys = Object.keys(asObject(c, 'a credential record')).sort();
    if (keys.some((k) => !CREDENTIAL_FIELDS.includes(k))) refuse('export-secret', 'a credential record in the export carries a field that is not restorable history');
  }
  for (const list of ['principals', 'audit'] as const) if (!Array.isArray(doc[list])) refuse('malformed', `the export names no ${list}`);
  for (const list of ['operations', 'registrationEvents'] as const) if (!Array.isArray(graph[list])) refuse('malformed', `the export names no ${list}`);
}

/** The verified facts about one checkpoint, in the selection. */
export interface SelectedGraph {
  graphId: string;
  checkpointId: string;
  checkpointCreatedAt: string;
  capturedSequence: number;
  recovery: { repositoryId: string; installationId: string; ref: string; private: boolean };
  manifestCommit: string;
  manifestSha256: string;
  manifest: Json;
  export: { commit: string; blob: string; sha256: string; bytes: number; file: string };
  graph: {
    revision: string;
    format: number;
    history: HistoryInventory;
    content: { digest: string; artifacts: number; kinds: Record<string, number>; nodes: number; claims: number; problems: number };
    fsck: 'clean';
  };
  /** The generation the former service used: provenance only, never active again. */
  obsoleteGeneration: string;
  /** The workspace probe repository the checkpoint was verified in, kept for inspection. */
  probe: string;
}

export interface Selection {
  kind: typeof SELECTION_KIND;
  format: typeof SELECTION_FORMAT;
  selectionId: string;
  createdAt: string;
  createdBy: string;
  serviceId: string;
  graphs: SelectedGraph[];
  provenance: RestoreProvenance;
  steps: TimedStep[];
}

/** Every content fact the stage must find again: artifacts, kinds, nodes and claims, and loader problems. */
async function contentOf(graph: ManagedGraph, revision: string, authority: { serviceId: string; graphId: string }): Promise<SelectedGraph['graph']['content'] & { problemList: unknown[] }> {
  const store = await graph.store({ serverAuthority: authority });
  if (store.format !== SERVER_MANIFEST_FORMAT) refuse('incompatible-format', `the restored graph opens as format ${store.format}`);
  const format = revision.length === 64 ? 'sha256' : 'sha1';
  const tree = parseTreeListing(await gitOut(graph, { kind: 'tree', revision }, 'the graph tree'));
  const { files, differences } = readTreeFiles(graph.worktree, tree, format);
  if (differences.length > 0) refuse('worktree', `the restored worktree differs from the checkpointed tree: ${differences.slice(0, 5).join(', ')}`);
  const content = contentInventory(files);
  const loaded = await store.load(true);
  const problemList = loaded.problems.map((p) => ({ file: p.file, message: p.message }));
  if (canonicalJson(problemList) !== canonicalJson(content.problems)) refuse('loader', 'the core loader reports other problems than the checkpointed tree holds');
  return {
    digest: sha256(canonicalJson(content)),
    artifacts: content.artifacts.length,
    kinds: content.kinds,
    nodes: content.nodes.length,
    claims: content.nodes.filter((n) => n.claim !== null).length,
    problems: content.problems.length,
    problemList,
  };
}

async function historyOf(graph: ManagedGraph, revision: string): Promise<HistoryInventory> {
  return historyInventory({
    revList: await gitOut(graph, { kind: 'commits', revisions: [revision] }, 'the history listing'),
    reachable: await gitOut(graph, { kind: 'reachable', revisions: [revision] }, 'the object listing'),
    sizes: await gitOut(graph, { kind: 'sizes' }, 'the object sizes'),
  });
}

/** Fetch one checkpoint's immutable refs into a graph repository and prove they are exactly what is expected. */
async function fetchCheckpoint(
  graph: ManagedGraph,
  reached: Reach,
  checkpointId: string,
  graphId: string,
  expect: { graph?: string; export?: string; manifest?: string },
): Promise<{ graph: string; export: string; manifest: string }> {
  const refs = checkpointRefs(checkpointId, graphId);
  const remote = await inspectRemote(graph, reached, [refs.graph, refs.export, refs.manifest]);
  const missing = (['graph', 'export', 'manifest'] as const).filter((a) => !remote.has(refs[a]));
  if (missing.length > 0) {
    refuse('missing-ref', `checkpoint ${checkpointId} is incomplete on its recovery target: its ${missing.join(', ')} ref${missing.length > 1 ? 's are' : ' is'} missing`, { missing: missing.map((a) => refs[a]) });
  }
  for (const a of ['graph', 'export', 'manifest'] as const) {
    if (expect[a] !== undefined && remote.get(refs[a]) !== expect[a]) {
      refuse('ref-mismatch', `checkpoint ${checkpointId}'s ${a} ref is at ${remote.get(refs[a])!.slice(0, 12)}, not ${expect[a]!.slice(0, 12)}`, { ref: refs[a] });
    }
  }
  const fetched = await graph.restore({ kind: 'fetch', target: reached.target, checkpointId, graphId, credential: reached.credential });
  if (fetched.code !== 0) {
    throw new RestoreError(`checkpoint ${checkpointId} could not be fetched; nothing was restored`, /fsck|object|corrupt/i.test(fetched.stderr) ? 'object-integrity' : 'fetch-failed', {}, ORK_RESTORE_REFUSED);
  }
  const local = await localRestoreRefs(graph, checkpointId);
  const out = { graph: '', export: '', manifest: '' };
  for (const a of ['graph', 'export', 'manifest'] as const) {
    const at = local.get(restoreRef(checkpointId, a));
    if (at === undefined || at !== remote.get(refs[a])) refuse('ref-mismatch', `the fetched ${a} ref is not what the recovery target named`);
    out[a] = at;
  }
  await gitOut(graph, { kind: 'fsck' }, 'the object integrity check');
  return out;
}

/** Verify one fetched checkpoint's manifest and export commits and bytes. Answers the parsed documents and the export text. */
async function verifyArtifacts(
  graph: ManagedGraph,
  checkpointId: string,
  graphId: string,
  at: { graph: string; export: string; manifest: string },
): Promise<{ manifest: Json; manifestText: string; exportDoc: Json; exportText: string }> {
  const format = at.manifest.length === 64 ? 'sha256' : 'sha1';
  const manifestText = await blob(graph, at.manifest, 'manifest.json');
  const manifest = parseJson(manifestText, 'manifest.json');
  if (manifest.kind !== MANIFEST_KIND) refuse('malformed', 'manifest.json is not a recovery manifest');
  if (manifest.schema !== EXPORT_SCHEMA) refuse('incompatible-schema', `the manifest schema is ${String(manifest.schema)}; this build restores schema ${EXPORT_SCHEMA}`);
  if (manifest.checkpointId !== checkpointId || manifest.graphId !== graphId) refuse('identity-mismatch', 'the manifest names another checkpoint or graph than its refs');
  if (typeof manifest.serviceId !== 'string' || !SERVICE_ID_RE.test(manifest.serviceId)) refuse('malformed', 'the manifest names no service');
  const refs = checkpointRefs(checkpointId, graphId);
  const mgraph = asObject(manifest.graph, 'the manifest graph');
  const mexport = asObject(manifest.export, 'the manifest export');
  if (mgraph.ref !== refs.graph || mexport.ref !== refs.export || manifest.manifestRef !== refs.manifest) refuse('identity-mismatch', 'the manifest names other refs than its checkpoint\'s');
  if (mgraph.revision !== at.graph) refuse('ref-mismatch', 'the graph ref is not the revision the manifest pins');
  if (mexport.commit !== at.export) refuse('ref-mismatch', 'the export ref is not the commit the manifest names');
  if (mexport.path !== 'export.json' || typeof mexport.blob !== 'string' || !FULL_ID.test(mexport.blob)) refuse('malformed', 'the manifest names no export blob');
  // The manifest commit holds exactly export.json and manifest.json; the export commit exactly export.json — the same blob.
  const manifestTree = await treeEntries(graph, at.manifest);
  const exportTree = await treeEntries(graph, at.export);
  if ([...manifestTree.keys()].sort().join(',') !== 'export.json,manifest.json' || [...exportTree.keys()].join(',') !== 'export.json') {
    refuse('unexpected-tree', 'a checkpoint commit holds other files than its export and manifest');
  }
  if (manifestTree.get('export.json')!.oid !== mexport.blob || exportTree.get('export.json')!.oid !== mexport.blob) refuse('export-hash', 'the checkpoint commits do not hold the export blob the manifest names');
  if (manifestTree.get('manifest.json')!.oid !== gitBlobId(Buffer.from(manifestText, 'utf8'), format)) refuse('manifest-hash', 'manifest.json does not read back as its blob');
  const exportText = await blob(graph, at.export, 'export.json');
  const bytes = Buffer.from(exportText, 'utf8');
  if (gitBlobId(bytes, format) !== mexport.blob) refuse('export-hash', 'export.json does not read back as the blob the manifest names');
  if (sha256(bytes) !== mexport.sha256 || bytes.length !== mexport.bytes) refuse('export-hash', 'export.json does not have the SHA-256 and size the manifest names', { expected: mexport.sha256 });
  const exportDoc = parseJson(exportText, 'export.json');
  checkExport(exportDoc, manifest);
  return { manifest, manifestText, exportDoc, exportText };
}

/**
 * Select and verify one checkpoint per recovery source, in a private empty
 * workspace. Answers the selection; writes it, with each verified export,
 * into the workspace. Refuses with `RestoreError` — the workspace and
 * everything fetched kept for inspection, nothing else touched.
 */
export async function selectCheckpoint(
  runtime: RestoreRuntime & RestoreTransport,
  input: { workspace: string; sources: RecoverySource[]; expectServiceId?: string },
): Promise<Selection> {
  const timer = new Timer();
  const sources = (Array.isArray(input.sources) && input.sources.length > 0 ? input.sources : refuse('source', 'name at least one recovery source')).map(checkSource);
  if (input.expectServiceId !== undefined && !SERVICE_ID_RE.test(input.expectServiceId)) refuse('source', 'the expected service ID is not a service ID');
  checkEmptyPrivate(input.workspace, 'the restore workspace');
  const managed: ManagedService = await timer.run('open-workspace', () =>
    openManagedService({ home: input.workspace, runner: runtime.runner, git: runtime.git, identity: runtime.identity }),
  );
  const selected: SelectedGraph[] = [];
  try {
    for (const source of sources) {
      const probeId = newUlid();
      const graph = await managed.openGraph(probeId, { create: true });
      try {
        selected.push(await timer.run(`select:${source.repositoryId}`, () => selectOne(runtime, graph, source, input.workspace)));
      } finally {
        await graph.close();
      }
    }
  } finally {
    await managed.stop();
  }
  const serviceIds = [...new Set(selected.map((s) => s.manifest.serviceId as string))];
  if (serviceIds.length !== 1) refuse('service-mismatch', `the checkpoints belong to different services (${serviceIds.join(', ')}); one restore restores one service`);
  if (input.expectServiceId !== undefined && serviceIds[0] !== input.expectServiceId) refuse('service-mismatch', `the checkpoints belong to service ${serviceIds[0]}, not ${input.expectServiceId}`);
  for (const key of ['graphId', 'repositoryId'] as const) {
    const values = selected.map((s) => (key === 'graphId' ? s.graphId : (asObject(asObject(parseJson(readPrivateFile(join(input.workspace, s.export.file)), 'export').graph, 'graph').registration, 'registration').repositoryId as string)));
    if (new Set(values).size !== values.length) refuse('duplicate', `two recovery sources hold the same ${key === 'graphId' ? 'graph' : 'graph repository'}`);
  }
  const selection: Selection = {
    kind: SELECTION_KIND,
    format: SELECTION_FORMAT,
    selectionId: newUlid(),
    createdAt: now(),
    createdBy: osActor(),
    serviceId: serviceIds[0]!,
    graphs: selected,
    provenance: provenance(managed.gitVersion, input.workspace),
    steps: timer.steps,
  };
  writeExclusive(join(input.workspace, 'selection.json'), `${canonicalJson(selection)}\n`);
  return selection;
}

async function selectOne(runtime: RestoreTransport, graph: ManagedGraph, source: RecoverySource, workspace: string): Promise<SelectedGraph> {
  const reached = await reach(runtime, source);
  // The recovery branch names the last complete checkpoint: it moves only after every artifact was verified.
  const branch = (await inspectRemote(graph, reached, [source.ref])).get(source.ref);
  if (branch === undefined) refuse('no-checkpoint', `the recovery ref ${source.ref} holds no checkpoint`);
  // The branch's manifests name each checkpoint and graph; the chosen checkpoint's immutable refs must agree.
  const head = await manifestAtBranch(graph, reached, source, branch!);
  const checkpointId = head.checkpointId;
  const graphId = head.graphId;
  const at = await fetchCheckpoint(graph, reached, checkpointId, graphId, { manifest: head.manifestCommit });
  const verified = await verifyArtifacts(graph, checkpointId, graphId, at);
  const serviceId = verified.manifest.serviceId as string;
  // The graph revision: its complete history and its content, opened as this service's format-4 graph.
  const history = await historyOf(graph, at.graph);
  await gitOut(graph, { kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: at.graph }, 'the probe data branch');
  const content = await contentOf(graph, at.graph, { serviceId, graphId });
  const exportFile = join('exports', `${graphId}.${checkpointId}.export.json`);
  writeExclusive(join(workspace, exportFile), verified.exportText);
  const exportDoc = verified.exportDoc;
  const enrollment = asObject(asObject(exportDoc.graph, 'graph').enrollment, 'enrollment');
  const { problemList: _problems, ...contentFacts } = content;
  return {
    graphId,
    checkpointId,
    checkpointCreatedAt: verified.manifest.createdAt as string,
    capturedSequence: verified.manifest.capturedSequence as number,
    recovery: { repositoryId: source.repositoryId, installationId: source.installationId, ref: source.ref, private: reached.private },
    manifestCommit: at.manifest,
    manifestSha256: sha256(verified.manifestText),
    manifest: verified.manifest,
    export: {
      commit: at.export,
      blob: asObject(verified.manifest.export, 'export').blob as string,
      sha256: sha256(Buffer.from(verified.exportText, 'utf8')),
      bytes: Buffer.byteLength(verified.exportText),
      file: exportFile,
    },
    graph: { revision: at.graph, format: SERVER_MANIFEST_FORMAT, history, content: contentFacts, fsck: 'clean' },
    obsoleteGeneration: enrollment.obsoleteGeneration as string,
    probe: graph.repository,
  };
}

/**
 * The checkpoint the recovery branch names — its head, or the named one on
 * its first-parent chain. The branch's manifest commits carry their
 * checkpoint and graph IDs in their manifest; the immutable manifest ref of
 * that checkpoint must be this very commit, which `fetchCheckpoint` proves.
 */
async function manifestAtBranch(
  graph: ManagedGraph,
  reached: Reach,
  source: RecoverySource,
  branchHead: string,
): Promise<{ checkpointId: string; graphId: string; manifestCommit: string }> {
  // The branch's manifest chain carries no graph objects: only export and manifest blobs.
  const result = await graph.restore({ kind: 'fetch-branch', target: reached.target, ref: source.ref, credential: reached.credential });
  if (result.code !== 0) throw new RestoreError('the recovery branch could not be fetched; nothing was restored', 'fetch-failed', {}, ORK_RESTORE_REFUSED);
  const local = (await graph.restore({ kind: 'local-branch' })).stdout.trim();
  if (local !== branchHead) refuse('ref-mismatch', 'the fetched recovery branch is not the head the recovery target named');
  // Walk the first-parent chain from the head; each commit's manifest names its checkpoint.
  const commits = new Map(
    (await gitOut(graph, { kind: 'commits', revisions: [branchHead] }, 'the recovery branch listing'))
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [c, ...parents] = l.split(' ');
        return [c!, parents] as const;
      }),
  );
  let at: string | undefined = branchHead;
  while (at !== undefined) {
    const manifest = parseJson(await blob(graph, at, 'manifest.json'), 'manifest.json');
    if (typeof manifest.checkpointId !== 'string' || !ULID.test(manifest.checkpointId) || typeof manifest.graphId !== 'string' || !ULID.test(manifest.graphId)) {
      refuse('malformed', `recovery branch commit ${at.slice(0, 12)} holds no recovery manifest`);
    }
    if (source.checkpointId === undefined || manifest.checkpointId === source.checkpointId) {
      return { checkpointId: manifest.checkpointId as string, graphId: manifest.graphId as string, manifestCommit: at };
    }
    const parents: readonly string[] = commits.get(at) ?? [];
    if (parents.length > 1) refuse('malformed', 'the recovery branch is not a linear chain of manifests');
    at = parents[0];
  }
  return refuse('no-checkpoint', `checkpoint ${source.checkpointId} is not on the recovery branch ${source.ref}; only a complete checkpoint the branch names is selected`);
}

// ── stage ───────────────────────────────────────────────────────────────

/** Read and recheck a selection and its verified exports from a workspace. */
export function readSelection(workspace: string): { selection: Selection; digest: string; exports: Map<string, Json> } {
  const text = readPrivateFile(join(workspace, 'selection.json'));
  const selection = parseJson(text, 'selection.json') as unknown as Selection;
  if (selection.kind !== SELECTION_KIND || selection.format !== SELECTION_FORMAT || !Array.isArray(selection.graphs) || selection.graphs.length === 0) {
    refuse('malformed', 'selection.json is not a restore selection this build reads');
  }
  if (!SERVICE_ID_RE.test(selection.serviceId)) refuse('malformed', 'the selection names no service');
  const exports = new Map<string, Json>();
  for (const g of selection.graphs) {
    const bytes = readPrivateFile(join(workspace, g.export.file));
    if (sha256(Buffer.from(bytes, 'utf8')) !== g.export.sha256) refuse('export-hash', `the verified export of graph ${g.graphId} in the workspace changed since selection`);
    const doc = parseJson(bytes, 'export.json');
    checkExport(doc, g.manifest);
    exports.set(g.graphId, doc);
  }
  return { selection, digest: sha256(text), exports };
}

interface Row {
  [column: string]: string | number | null;
}

/** The restored metadata, every row decided before anything is written. Refuses conflicting facts between exports. */
export function restoredRows(selection: Selection, exports: Map<string, Json>, restoreId: string): { tables: Array<{ table: string; rows: Row[] }> } {
  const principals = new Map<string, Row>();
  const credentials = new Map<string, Row>();
  const audit = new Map<number, Row>();
  const events = new Map<number, Row>();
  const registrations: Row[] = [];
  const access: Row[] = [];
  const imports: Row[] = [];
  const journal: Row[] = [];
  const publication: Row[] = [];
  const checkpoints = new Map<string, Row>();
  const parts: Row[] = [];
  const graphCheckpoints: Row[] = [];
  const sequences: Row[] = [];
  const restoredAt = now();
  const same = (map: Map<string | number, Row>, key: string | number, row: Row, what: string): void => {
    const prior = map.get(key);
    if (prior !== undefined && canonicalJson(prior) !== canonicalJson(row)) refuse('export-conflict', `two checkpoints disagree about ${what} ${String(key)}`);
    map.set(key, row);
  };
  const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  // Graphs checkpoint independently, so their exports may be from different times. Service-wide facts are merged
  // oldest first, newest last: a newer export's view of a principal wins, a revocation is never undone, and anything
  // that cannot have changed (an audit row, a credential's actor, tier, issue time or predecessor) must agree.
  const byTime = [...selection.graphs].sort((x, y) =>
    x.checkpointCreatedAt === y.checkpointCreatedAt ? (x.checkpointId < y.checkpointId ? -1 : x.checkpointId > y.checkpointId ? 1 : 0) : x.checkpointCreatedAt < y.checkpointCreatedAt ? -1 : 1,
  );
  const fixed = (prior: Row, row: Row, keys: string[], what: string, key: string): void => {
    for (const k of keys) {
      if (prior[k] !== row[k]) refuse('export-conflict', `two checkpoints contradict each other about ${what} ${key}: its ${k} cannot change`, { [what]: key, field: k });
    }
  };
  for (const g of byTime) {
    const doc = exports.get(g.graphId)!;
    const graph = asObject(doc.graph, 'graph');
    const reg = asObject(graph.registration, 'registration');
    const recovery = reg.recovery === null ? null : asObject(reg.recovery, 'recovery');
    if (recovery === null || recovery.repositoryId !== g.recovery.repositoryId || recovery.ref !== g.recovery.ref) {
      refuse('identity-mismatch', `graph ${g.graphId}'s registration names another recovery target than the one it was restored from`);
    }
    registrations.push({
      graph_id: g.graphId,
      provider: 'github',
      repository_id: text(reg.repositoryId),
      display_owner: text(reg.displayOwner),
      display_name: text(reg.displayName),
      installation_id: text(reg.installationId),
      // Held out of service until the activation step: nothing serves, publishes or checkpoints it.
      lifecycle: 'needs-recovery',
      lifecycle_reason: `${RESTORE_STAGED}: ${restoreId}`,
      storage: 'reserved',
      import_id: text(reg.importId),
      import_mode: text(reg.importMode),
      // Re-verified by the running service's first positive App check; degraded never stops reads or writes.
      verification_health: 'degraded',
      verification_reason: 'restored-unverified',
      last_verified_at: text(reg.lastVerifiedAt),
      fork_of: text(reg.forkOf),
      publication_ref: reg.publication === null ? null : text(asObject(reg.publication, 'publication').ref),
      recovery_repository_id: text(recovery.repositoryId),
      recovery_ref: text(recovery.ref),
      recovery_installation_id: text(recovery.installationId),
      registered_at: text(reg.registeredAt),
      verified_at: text(reg.verifiedAt),
      activated_at: text(reg.activatedAt),
    });
    const acc = asObject(graph.access, 'access');
    if (acc.changedAt !== null) access.push({ graph_id: g.graphId, access_state: text(acc.state), reason: text(acc.reason), changed_at: text(acc.changedAt) });
    for (const e of graph.registrationEvents as Json[]) {
      same(events as Map<string | number, Row>, Number(e.position), { position: Number(e.position), graph_id: g.graphId, at: text(e.at), event: text(e.event), detail: canonicalJson(e.detail ?? {}) }, 'registration event');
    }
    if (graph.import !== null) {
      const imp = asObject(graph.import, 'the import provenance');
      imports.push({
        graph_id: g.graphId,
        import_id: text(imp.importId),
        manifest_digest: text(imp.manifestDigest),
        source_head: text(imp.sourceHead),
        bundle_sha256: text(imp.bundleSha256),
        phase: text(imp.phase),
        imported_head: text(imp.importedHead),
        candidate_head: text(imp.candidateHead),
        reason: text(imp.reason),
        bound_at: text(imp.boundAt),
        verified_at: text(imp.verifiedAt),
      });
    }
    for (const o of graph.operations as Json[]) {
      if (o.state !== 'committed' && o.state !== 'rejected') refuse('malformed', 'an exported operation is not terminal');
      journal.push({
        graph_id: g.graphId,
        operation_id: text(o.operationId),
        operation: text(o.operation),
        actor_id: text(o.actorId),
        credential_id: text(o.credentialId),
        committing_credential_id: text(o.committingCredentialId),
        request_digest: text(o.requestDigest),
        request_generation: text(o.requestGeneration),
        reserved_node_id: text(o.reservedNodeId),
        starting_revision: text(o.startingRevision),
        phase: text(o.state),
        changed: o.changed === null || o.changed === undefined ? null : o.changed === true ? 1 : 0,
        affected_ids: canonicalJson(o.affectedIds ?? []),
        terminal_revision: text(o.terminalRevision),
        result: o.result === null || o.result === undefined ? null : canonicalJson(o.result),
        error_code: text(o.errorCode),
        reserved_at: text(o.reservedAt),
        committing_at: text(o.committingAt),
        finished_at: text(o.finishedAt),
      });
    }
    if (graph.publication !== null) {
      const pub = asObject(graph.publication, 'publication');
      publication.push({
        graph_id: g.graphId,
        // The accepted head is the restored revision; whatever the former service published later stays on the remote,
        // where the publisher's inspection finds it and pauses for explicit reconciliation rather than overwriting it.
        target_revision: g.graph.revision,
        published_revision: text(pub.publishedRevision),
        changed_at: restoredAt,
        paused_reason: text(pub.pausedReason),
        paused_remote: text(pub.pausedRemote),
        paused_at: text(pub.pausedAt),
        last_published_at: text(pub.lastPublishedAt),
      });
    }
    const mexport = asObject(g.manifest.export, 'export');
    // One checkpoint pass may have captured several of the restored graphs.
    same(checkpoints as Map<string | number, Row>, g.checkpointId, { checkpoint_id: g.checkpointId, service_id: selection.serviceId, export_schema: EXPORT_SCHEMA, created_at: g.checkpointCreatedAt, completed_at: g.checkpointCreatedAt }, 'checkpoint');
    parts.push({
      checkpoint_id: g.checkpointId,
      graph_id: g.graphId,
      captured_sequence: g.capturedSequence,
      revision: g.graph.revision,
      provenance_generation: g.obsoleteGeneration,
      format: SERVER_MANIFEST_FORMAT,
      recovery_repository_id: g.recovery.repositoryId,
      recovery_ref: g.recovery.ref,
      previous_manifest: text(g.manifest.previousManifest),
      export_sha256: text(mexport.sha256),
      export_bytes: Number(mexport.bytes),
      phase: 'completed',
      export_commit: g.export.commit,
      manifest_commit: g.manifestCommit,
      finished_at: g.checkpointCreatedAt,
    });
    // The restored checkpoint is this graph's last recoverable one: the next checkpoint fast-forwards its recovery branch.
    graphCheckpoints.push({
      graph_id: g.graphId,
      last_checkpoint_id: g.checkpointId,
      last_sequence: g.capturedSequence,
      last_revision: g.graph.revision,
      last_manifest_commit: g.manifestCommit,
      last_completed_at: g.checkpointCreatedAt,
    });
    sequences.push({ scope: `graph:${g.graphId}`, needed: g.capturedSequence, covered: g.capturedSequence });
    for (const p of doc.principals as Json[]) {
      const row: Row = { actor_id: text(p.actorId), label: text(p.label), created_at: text(p.createdAt) };
      const prior = principals.get(String(p.actorId));
      if (prior !== undefined) fixed(prior, row, ['created_at'], 'principal', String(p.actorId));
      // The newer export's label is the principal's display label now.
      principals.set(String(p.actorId), row);
    }
    for (const c of doc.credentials as Json[]) {
      const row: Row = {
        credential_id: text(c.credentialId),
        actor_id: text(c.actorId),
        tier: text(c.tier),
        issued_at: text(c.issuedAt),
        revoked_at: text(c.revokedAt),
        revoked_reason: text(c.revokedReason),
        replaces: text(c.replaces),
      };
      const prior = credentials.get(String(c.credentialId));
      if (prior !== undefined) {
        fixed(prior, row, ['actor_id', 'tier', 'issued_at', 'replaces'], 'credential', String(c.credentialId));
        // A revocation is recorded once and never undone: the first one any export holds wins.
        if (prior.revoked_at !== null) {
          row.revoked_at = prior.revoked_at ?? null;
          row.revoked_reason = prior.revoked_reason ?? null;
        }
      }
      credentials.set(String(c.credentialId), row);
    }
    for (const a of doc.audit as Json[]) {
      same(
        audit as Map<string | number, Row>,
        Number(a.position),
        {
          position: Number(a.position),
          at: text(a.at),
          action: text(a.action),
          outcome: text(a.outcome),
          administrator: text(a.administrator),
          actor_id: text(a.actorId),
          credential_id: text(a.credentialId),
          graph_id: text(a.graphId),
          error_code: text(a.errorCode),
          detail: canonicalJson(a.detail ?? {}),
        },
        'audit position',
      );
    }
  }
  // Credentials: every one revoked by the restore, no hash — then ordered so a replacement follows what it replaces.
  const pending: Row[] = [...credentials.values()].map((c): Row => ({ ...c, revoked_at: c.revoked_at ?? restoredAt, revoked_reason: c.revoked_reason ?? 'restore', secret_hash: null }));
  const ordered: Row[] = [];
  const placed = new Set<string>();
  while (pending.length > 0) {
    const i = pending.findIndex((c) => c.replaces === null || placed.has(c.replaces as string) || !credentials.has(c.replaces as string));
    if (i < 0) refuse('export-conflict', 'the credential records replace each other in a cycle');
    const [c] = pending.splice(i, 1);
    if (c!.replaces !== null && !credentials.has(c!.replaces as string)) c!.replaces = null;
    placed.add(c!.credential_id as string);
    ordered.push(c!);
  }
  const labels = new Map<string, string>();
  for (const p of principals.values()) {
    const prior = labels.get(p.label as string);
    if (prior !== undefined && prior !== p.actor_id) refuse('export-conflict', `two principals claim the label ${String(p.label)} in the newest view of the checkpoints`, { label: p.label });
    labels.set(p.label as string, p.actor_id as string);
  }
  const byPosition = (m: Map<number, Row>): Row[] => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
  return {
    tables: [
      { table: 'principal', rows: [...principals.values()] },
      { table: 'credential', rows: ordered },
      { table: 'audit_event', rows: byPosition(audit) },
      { table: 'graph_registration', rows: registrations },
      { table: 'graph_access', rows: access },
      { table: 'registration_event', rows: byPosition(events) },
      { table: 'graph_import', rows: imports },
      { table: 'operation_journal', rows: journal },
      { table: 'graph_publication', rows: publication },
      { table: 'recovery_checkpoint', rows: [...checkpoints.values()] },
      { table: 'recovery_checkpoint_part', rows: parts },
      { table: 'graph_checkpoint', rows: graphCheckpoints },
      { table: 'recovery_sequence', rows: sequences },
    ],
  };
}

function insertRows(db: Database, tables: Array<{ table: string; rows: Row[] }>): void {
  for (const { table, rows } of tables) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.query(`insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c]!));
    }
  }
}

function maintenanceLog(db: Database, action: string, detail: Record<string, unknown>): void {
  db.query('insert into maintenance_log (at, actor, action, detail) values (?, ?, ?, ?)').run(now(), osActor(), action, canonicalJson(detail));
}

export interface StagedGraph {
  graphId: string;
  checkpointId: string;
  revision: string;
  outcome: 'staged' | 'failed';
  reason?: string;
  message?: string;
}

export interface StageReport {
  restoreId: string;
  serviceId: string;
  selectionId: string;
  selectionDigest: string;
  incarnation: string;
  graphs: StagedGraph[];
  /** True only when every selected graph was staged; activation refuses otherwise. */
  complete: boolean;
  inactive: { statement: string };
  provenance: RestoreProvenance;
  steps: TimedStep[];
}

/** The `restore-staged` facts activation reads back, per graph. */
interface StagedFacts {
  restoreId: string;
  checkpointId: string;
  manifestCommit: string;
  revision: string;
  capturedSequence: number;
  checkpointCreatedAt: string;
  obsoleteGeneration: string;
}

/**
 * Stage a selection into two empty private roots: the restored service
 * metadata under the original service ID and a new incarnation, then each
 * graph store fetched again, proved identical to the selection and enrolled
 * with a fresh generation. Every graph stays out of service until
 * `activateRestore`. A graph that fails keeps every file it left and its
 * registration names the failure; the report says the stage is incomplete.
 */
export async function stageRestore(
  runtime: RestoreRuntime & RestoreTransport,
  input: { home: string; hostState: string; workspace: string; faults?: TransactionFaults },
): Promise<StageReport> {
  const timer = new Timer();
  const { selection, digest, exports } = await timer.run('read-selection', () => readSelection(input.workspace));
  for (const [path, what] of [
    [input.home, 'the service home'],
    [input.hostState, 'the host state'],
  ] as const) {
    checkEmptyPrivate(path, what);
  }
  const restoreId = newUlid();
  const plan = restoredRows(selection, exports, restoreId);
  const facts = (g: SelectedGraph): StagedFacts => ({
    restoreId,
    checkpointId: g.checkpointId,
    manifestCommit: g.manifestCommit,
    revision: g.graph.revision,
    capturedSequence: g.capturedSequence,
    checkpointCreatedAt: g.checkpointCreatedAt,
    obsoleteGeneration: g.obsoleteGeneration,
  });
  const initialized = await timer.run('initialize-restored-metadata', () =>
    initializeRestoredService(
      { home: input.home, hostState: input.hostState },
      {
        serviceId: selection.serviceId,
        provenance: {
          restoreId,
          selectionId: selection.selectionId,
          selectionDigest: digest,
          checkpoints: selection.graphs.map((g) => ({ graphId: g.graphId, checkpointId: g.checkpointId, manifestCommit: g.manifestCommit })),
          restoredCredentials: plan.tables.find((t) => t.table === 'credential')!.rows.map((r) => r.credential_id),
        },
        populate: (db) => insertRows(db, plan.tables),
      },
    ),
  );
  const started = await timer.run('start-maintenance', () =>
    startManagedState({ home: input.home, hostState: input.hostState, runner: runtime.runner, git: runtime.git, identity: runtime.identity, faults: input.faults }),
  );
  if (started.service === null) refuse('not-admitted', `the restored metadata was not admitted: ${started.diagnosis.reasons[0]?.message ?? started.diagnosis.state}`);
  const managed = started.service!;
  const graphs: StagedGraph[] = [];
  try {
    for (const g of selection.graphs) {
      try {
        await timer.run(`stage:${g.graphId}`, () =>
          managed.enrollImportedGraph({
            graphId: g.graphId,
            populate: (graph, authority) => populateRestored(runtime, graph, authority, g),
            alongside: (db) => {
              db.query("update graph_registration set storage = 'enrolled' where graph_id = ? and lifecycle = 'needs-recovery'").run(g.graphId);
              db.query('insert into registration_event (graph_id, at, event, detail) values (?, ?, ?, ?)').run(g.graphId, now(), RESTORE_STAGED, canonicalJson(facts(g)));
            },
          }),
        );
        graphs.push({ graphId: g.graphId, checkpointId: g.checkpointId, revision: g.graph.revision, outcome: 'staged' });
      } catch (err) {
        const reason = err instanceof RestoreError ? err.reason : 'stage-failed';
        const message = (err as Error).message;
        graphs.push({ graphId: g.graphId, checkpointId: g.checkpointId, revision: g.graph.revision, outcome: 'failed', reason, message });
        try {
          managed.metadata.transact((db) => {
            db.query('update graph_registration set lifecycle_reason = ? where graph_id = ?').run(`restore-failed: ${restoreId}: ${reason}`, g.graphId);
          });
        } catch {
          // The registration still says restore-staged; the report and the missing enrollment say otherwise.
        }
      }
    }
    managed.metadata.transact((db) => maintenanceLog(db, 'restore-staged', { restoreId, graphs: graphs.map(({ message: _m, ...rest }) => rest) }));
  } finally {
    await managed.stop();
  }
  const complete = graphs.every((g) => g.outcome === 'staged');
  return {
    restoreId,
    serviceId: selection.serviceId,
    selectionId: selection.selectionId,
    selectionDigest: digest,
    incarnation: initialized.incarnation,
    graphs,
    complete,
    inactive: {
      statement:
        'every restored graph is held needs-recovery (restore-staged): it is not served, published or checkpointed, every restored credential is revoked ' +
        'without its hash and there is no OAuth state. Activation needs the former service fenced, or declared permanently lost with its loss accepted.',
    },
    provenance: provenance(started.service === null ? null : managed.managed.gitVersion, input.home),
    steps: timer.steps,
  };
}

/** Fill one restored graph's repository from its recovery target and prove it is exactly the selection. */
async function populateRestored(runtime: RestoreTransport, graph: ManagedGraph, authority: { serviceId: string; graphId: string }, g: SelectedGraph): Promise<string> {
  const source: RecoverySource = { repositoryId: g.recovery.repositoryId, installationId: g.recovery.installationId, ref: g.recovery.ref };
  const reached = await reach(runtime, source);
  const at = await fetchCheckpoint(graph, reached, g.checkpointId, g.graphId, { graph: g.graph.revision, export: g.export.commit, manifest: g.manifestCommit });
  const verified = await verifyArtifacts(graph, g.checkpointId, g.graphId, at);
  if (sha256(Buffer.from(verified.exportText, 'utf8')) !== g.export.sha256) refuse('export-hash', 'the export fetched again is not the verified one');
  const history = await historyOf(graph, at.graph);
  if (canonicalJson(history) !== canonicalJson(g.graph.history)) refuse('history', 'the graph history fetched again is not the verified history');
  await gitOut(graph, { kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: at.graph }, 'the data branch');
  const { problemList: _p, ...content } = await contentOf(graph, at.graph, authority);
  if (canonicalJson(content) !== canonicalJson(g.graph.content)) refuse('content', 'the graph content fetched again is not the verified content');
  return at.graph;
}

// ── activate ────────────────────────────────────────────────────────────

/** Evidence that the former service can never write again. */
export type FormerAuthority =
  /** Its fence record, written by `fenceService` into its own host state once both its locks were free. */
  | { fence: ServiceFence }
  /** The administrator's declaration that the former host and its storage are permanently gone. */
  | { lost: { reason: string } };

/** What a restore gives up, graph by graph. */
export interface LossBoundary {
  graphId: string;
  checkpointId: string;
  checkpointCreatedAt: string;
  restoredRevision: string;
  capturedSequence: number;
  /** `none`: the fence proves every accepted change is restored. `lost`: some is not. `unknown`: nothing proves either. */
  acceptedAfterCheckpoint: 'none' | 'lost' | 'unknown';
  former: { acceptedHead: string; neededSequence: number; lastCheckpoint: string | null } | null;
  statement: string;
}

export interface RestoreActivationReport {
  restoreId: string;
  serviceId: string;
  mode: 'planned' | 'catastrophic';
  former: { evidence: 'fence' | 'declared-lost'; fencedAt?: string; fencedBy?: string; reason: string };
  graphs: Array<{ graphId: string; generation: string; obsoleteGeneration: string; acceptedHead: string; lifecycle: 'active' }>;
  loss: LossBoundary[];
  credentials: { restoredRevoked: number; usable: 0; statement: string };
  oauth: { state: 'absent'; statement: string };
  next: string[];
  provenance: RestoreProvenance;
  steps: TimedStep[];
}

function checkFence(value: unknown, serviceId: string): ServiceFence {
  const fence = asObject(value, 'the fence record') as unknown as ServiceFence;
  if (fence.format !== 'ork-fence-v1' || (fence.mode !== 'planned' && fence.mode !== 'catastrophic') || typeof fence.fencedAt !== 'string') {
    refuse('former-authority-uncertain', 'the fence record is not one this build reads; the former authority is uncertain and the restore stays inactive');
  }
  if (fence.serviceId !== serviceId) {
    refuse('former-authority-uncertain', `the fence record fences service ${fence.serviceId}, not the restored ${serviceId}; the restore stays inactive`);
  }
  return fence;
}

/**
 * Make a staged restore the authority: only with evidence that the former
 * service can never write again, after every start-time check passes again,
 * with a fresh generation per graph. A planned recovery must prove from the
 * fence that nothing accepted is left behind; a catastrophic one must accept
 * the loss after the last checkpoint (`acceptLoss`), which the report
 * states. Refuses — changing nothing, the restore staying inactive —
 * otherwise.
 */
export async function activateRestore(
  runtime: RestoreRuntime,
  input: { home: string; hostState: string; former?: FormerAuthority; acceptLoss?: boolean; faults?: TransactionFaults },
): Promise<RestoreActivationReport> {
  const timer = new Timer();
  const started = await timer.run('start-maintenance', () =>
    startManagedState({ home: input.home, hostState: input.hostState, runner: runtime.runner, git: runtime.git, identity: runtime.identity, faults: input.faults }),
  );
  if (started.service === null) refuse('not-admitted', `the staged restore is not admitted: ${started.diagnosis.reasons[0]?.message ?? started.diagnosis.state}`);
  const managed = started.service!;
  try {
    const staged = stagedGraphs(managed);
    const restoreIds = [...new Set(staged.map((s) => s.facts.restoreId))];
    if (staged.length === 0 || restoreIds.length !== 1) refuse('not-staged', 'there is no complete staged restore here to activate');
    const restoreId = restoreIds[0]!;
    const incomplete = staged.filter((s) => s.lifecycleReason !== `${RESTORE_STAGED}: ${restoreId}` || s.storage !== 'enrolled');
    if (incomplete.length > 0) refuse('not-staged', `the staged restore is incomplete: ${incomplete.map((s) => `${s.graphId} (${s.lifecycleReason})`).join(', ')}`);
    const diagnosis = managed.diagnosis();
    for (const s of staged) {
      if (diagnosis.graphs[s.graphId]?.state !== 'ready') refuse('not-staged', `graph ${s.graphId} is ${diagnosis.graphs[s.graphId]?.state ?? 'not enrolled'}`);
    }
    // The former authority: fenced, or declared permanently gone. Anything else is uncertain ownership.
    const former = input.former;
    if (former === undefined) {
      refuse('former-authority-uncertain', 'nothing shows the former service can never write again: fence it (`ork-api maintenance fence`) or declare it lost; the restore stays inactive');
    }
    let fence: ServiceFence | null = null;
    if ('fence' in former!) fence = checkFence(former.fence, managed.serviceId);
    else if (typeof former!.lost?.reason !== 'string' || !/^[^\0-\x1f\x7f]{1,500}$/.test(former!.lost.reason)) refuse('former-authority-uncertain', 'a declaration that the former service is lost names its reason');
    const mode: 'planned' | 'catastrophic' = fence?.mode === 'planned' ? 'planned' : 'catastrophic';
    const loss = staged.map((s) => lossOf(s, fence));
    if (mode === 'planned') {
      const short = loss.filter((l) => l.acceptedAfterCheckpoint !== 'none');
      const absent = (fence!.graphs ?? []).filter((g) => !staged.some((s) => s.graphId === g.graphId));
      if (short.length > 0 || absent.length > 0) {
        refuse('planned-not-covered', `a planned recovery must restore everything the former service accepted, and ${[...short.map((l) => `graph ${l.graphId}: ${l.statement}`), ...absent.map((g) => `graph ${g.graphId} is not restored`)].join('; ')}`, {
          graphs: [...short.map((l) => l.graphId), ...absent.map((g) => g.graphId)],
        });
      }
    } else if (input.acceptLoss !== true) {
      refuse('loss-not-accepted', `a catastrophic recovery accepts the loss of any change after each graph's last checkpoint; name it explicitly (acceptLoss). ${loss.map((l) => l.statement).join(' ')}`, { loss });
    }
    for (const s of staged) {
      const reasons = await managed.checkGraphNow(s.graphId);
      if (reasons.length > 0) refuse('not-staged', `graph ${s.graphId} no longer checks: ${reasons[0]!.message}`);
    }
    // Every credential record the restore loaded stays revoked and hashless (keys issued since are the administrator's new ones).
    const restoredIds = managed.metadata.read((db) => {
      const row = db.query<{ detail: string }, []>("select detail from maintenance_log where action = 'restore-initialize' order by position desc limit 1").get();
      return ((row === null ? {} : JSON.parse(row.detail)) as { restoredCredentials?: string[] }).restoredCredentials ?? [];
    });
    const usable = managed.metadata.read((db) =>
      restoredIds.filter((id) => db.query('select 1 from credential where credential_id = ? and (revoked_at is null or secret_hash is not null)').get(id) !== null),
    );
    if (usable.length !== 0) refuse('credential-restored', 'a restored credential is usable; nothing restores access');
    const revoked = restoredIds.length;
    const administrator = osActor();
    const graphs: RestoreActivationReport['graphs'] = [];
    await timer.run('fresh-generations', () => {
      // One protected transaction: every graph of the restore becomes the authority, or none does.
      const fresh = managed.renewGenerations(
        staged.map((s) => s.graphId),
        (db, generations) => {
          for (const s of staged) {
            if (generations.get(s.graphId) === s.facts.obsoleteGeneration) throw new OrkError('a fresh generation matched an obsolete one', 'ORK_RECOVERY_REQUIRED');
            const changed = db
              .query("update graph_registration set lifecycle = 'active', lifecycle_reason = null where graph_id = ? and lifecycle = 'needs-recovery' and lifecycle_reason = ?")
              .run(s.graphId, `${RESTORE_STAGED}: ${restoreId}`).changes;
            if (changed !== 1) throw new OrkError(`graph ${s.graphId} changed while activating its restore`, 'ORK_OBJECT_CONFLICT');
            const boundary = loss.find((l) => l.graphId === s.graphId)!;
            const detail = { restoreId, checkpointId: s.facts.checkpointId, manifestCommit: s.facts.manifestCommit, mode, acceptedAfterCheckpoint: boundary.acceptedAfterCheckpoint };
            db.query('insert into registration_event (graph_id, at, event, detail) values (?, ?, ?, ?)').run(s.graphId, now(), 'restored', canonicalJson(detail));
            recordAudit(db, { action: 'service.restore', outcome: 'succeeded', administrator, graphId: s.graphId, detail });
            advanceGraphRecoveryNeeded(db, s.graphId);
          }
          maintenanceLog(db, 'restore-activated', {
            restoreId,
            mode,
            former: fence === null ? { declaredLost: true } : { fencedAt: fence.fencedAt, fencedBy: fence.fencedBy, mode: fence.mode },
            graphs: staged.map((s) => ({ graphId: s.graphId, acceptedHead: s.facts.revision })),
            loss: loss.map((l) => ({ graphId: l.graphId, acceptedAfterCheckpoint: l.acceptedAfterCheckpoint })),
          });
        },
      );
      for (const s of staged) {
        graphs.push({ graphId: s.graphId, generation: fresh.get(s.graphId)!, obsoleteGeneration: s.facts.obsoleteGeneration, acceptedHead: s.facts.revision, lifecycle: 'active' });
      }
    });
    return {
      restoreId,
      serviceId: managed.serviceId,
      mode,
      former:
        fence === null
          ? { evidence: 'declared-lost', reason: (former as { lost: { reason: string } }).lost.reason }
          : { evidence: 'fence', fencedAt: fence.fencedAt, fencedBy: fence.fencedBy, reason: fence.reason },
      graphs,
      loss,
      credentials: {
        restoredRevoked: revoked,
        usable: 0,
        statement: 'every restored credential record is revoked and holds no hash: issue new keys (`ork admin keys issue`); history keeps who held what',
      },
      oauth: {
        state: 'absent',
        statement: 'no OAuth client, grant, code, token or session was restored: initialize a fresh OAuth state, register connector clients and approve new consent',
      },
      next: [
        'start the service (`ork-api serve --config …`) and confirm readiness',
        'issue new named keys (`ork admin keys issue …`) and rebind each client\'s credential reference',
        'initialize a fresh OAuth state (`ork-api maintenance oauth init`, service stopped), register connector clients and approve new consent',
        'clients refresh snapshots and generations, settle uncertain saves by their original receipts and reconcile drafts explicitly',
      ],
      provenance: provenance(managed.managed.gitVersion, input.home),
      steps: timer.steps,
    };
  } finally {
    await managed.stop();
  }
}

interface StagedGraphRow {
  graphId: string;
  lifecycleReason: string | null;
  storage: string;
  facts: StagedFacts;
}

/** Every graph a restore staged here, with the facts its `restore-staged` event recorded. */
function stagedGraphs(managed: ManagedStateService): StagedGraphRow[] {
  return managed.metadata.read((db) =>
    db
      .query<{ graph_id: string; lifecycle_reason: string | null; storage: string; detail: string | null }, []>(
        `select r.graph_id, r.lifecycle_reason, r.storage,
           (select detail from registration_event e where e.graph_id = r.graph_id and e.event = '${RESTORE_STAGED}' order by position desc limit 1) as detail
         from graph_registration r where r.lifecycle = 'needs-recovery' order by r.graph_id`,
      )
      .all()
      .filter((r) => r.lifecycle_reason?.startsWith(`${RESTORE_STAGED}: `) === true || r.lifecycle_reason?.startsWith('restore-failed: ') === true)
      .map((r) => ({
        graphId: r.graph_id,
        lifecycleReason: r.lifecycle_reason,
        storage: r.storage,
        facts: (r.detail === null ? { restoreId: (r.lifecycle_reason ?? '').split(': ')[1] ?? '' } : JSON.parse(r.detail)) as StagedFacts,
      })),
  );
}

function lossOf(s: StagedGraphRow, fence: ServiceFence | null): LossBoundary {
  const base = {
    graphId: s.graphId,
    checkpointId: s.facts.checkpointId,
    checkpointCreatedAt: s.facts.checkpointCreatedAt,
    restoredRevision: s.facts.revision,
    capturedSequence: s.facts.capturedSequence,
  };
  const known = fence?.graphs?.find((g) => g.graphId === s.graphId) ?? null;
  if (known === null) {
    return {
      ...base,
      acceptedAfterCheckpoint: 'unknown',
      former: null,
      statement: `graph ${s.graphId}: anything the former service accepted after checkpoint ${s.facts.checkpointId} (${s.facts.checkpointCreatedAt}) is lost or unknown; nothing records what it was.`,
    };
  }
  const former = { acceptedHead: known.acceptedHead, neededSequence: known.recoveryNeededSequence, lastCheckpoint: known.lastCheckpoint?.checkpointId ?? null };
  const none =
    known.covered &&
    known.lastCheckpoint?.checkpointId === s.facts.checkpointId &&
    known.lastCheckpoint.manifestCommit === s.facts.manifestCommit &&
    known.acceptedHead === s.facts.revision &&
    known.recoveryNeededSequence === s.facts.capturedSequence;
  if (none) {
    return { ...base, acceptedAfterCheckpoint: 'none', former, statement: `graph ${s.graphId}: every change the former service accepted is in checkpoint ${s.facts.checkpointId}.` };
  }
  return {
    ...base,
    acceptedAfterCheckpoint: 'lost',
    former,
    statement:
      `graph ${s.graphId}: the former service had accepted through sequence ${known.recoveryNeededSequence} at ${known.acceptedHead.slice(0, 12)}; ` +
      `checkpoint ${s.facts.checkpointId} restores sequence ${s.facts.capturedSequence} at ${s.facts.revision.slice(0, 12)} — the difference is lost.`,
  };
}
