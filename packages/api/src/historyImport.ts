import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bodyVersion, newUlid, serverManifest, type ServerAuthority } from '@ork/core';
import {
  contentInventory,
  gitBlobId,
  historyInventory,
  ImportError,
  ORK_IMPORT_MISMATCH,
  parseTreeListing,
  readTreeFiles,
  stagingRefFor,
  type HistoryManifest,
} from '@ork/core/history-import';
import type { ManagedStateService } from '@ork/core/managed-state';
import { canonicalJson } from '@ork/core/remote';
import type { ImportRequest, ManagedGraph } from '@ork/core/supervised';

/**
 * Inactive server staging for an initial local-history import
 * (specification `01M44SZ5ZZ` §10; ruling `01M42P681E`).
 *
 * **Copy.** The captured bundle is copied into the reserved graph's own
 * `imports/<import ID>.bundle` (owner-only, created exclusively, hash-checked
 * against the bound manifest) and kept there. Its objects come in through the
 * graph's supervised import capability; each captured graph ref is created —
 * never moved — under `refs/ork/import/<import ID>/…`, and the data branch is
 * created at the captured head. No existing commit is rewritten.
 *
 * **The documented server-format conversion** is exactly one new commit on
 * the captured head, changing only `manifest.json` from the format-3 stamp to
 * this service's format-4 server-authority manifest for the reserved graph.
 * Claims, bodies, IDs, links, layout, prompts and assets are untouched. That
 * commit is the activation candidate.
 *
 * **Verification** recomputes everything from the staged repository and
 * compares it with the manifest exactly: object integrity (`fsck`), the ref
 * map, the complete commit and object inventory, every artifact's path, mode,
 * blob, size and SHA-256, node IDs, parents, edges and claims, and the core
 * loader's problems through a real server-authority store. Then the candidate:
 * one parent, the captured head; only `manifest.json` changed, to exactly the
 * documented bytes; its history is the captured history plus itself. Any
 * difference refuses `ORK_IMPORT_MISMATCH`.
 *
 * **Smoke** reads and edits a disposable derivative — a separate, never
 * enrolled managed repository built from the same retained bundle — then
 * discards it and verifies the candidate again: no test edit can reach the
 * history selected for activation.
 *
 * **Resume.** Every step is idempotent against what an interrupted attempt
 * left: a retained bundle must match the bound hash, existing import refs and
 * data branch must be exactly what this import creates, and the one
 * conversion is recognized only in its documented form. Anything else is a
 * mismatch that preserves every file.
 */

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

async function run(graph: ManagedGraph, request: ImportRequest, what: string): Promise<string> {
  const result = await graph.importHistory(request);
  if (result.code !== 0) {
    throw new ImportError(`staging ${what} failed: ${result.stderr.trim() || `exit ${result.code}`}`, ORK_IMPORT_MISMATCH, `git-${request.kind}`);
  }
  return result.stdout;
}

const mismatch = (reason: string, message: string, details: Record<string, unknown> = {}): ImportError =>
  new ImportError(`staged import does not match its manifest (${reason}): ${message}`, ORK_IMPORT_MISMATCH, reason, details);

/** The exact bytes of the documented conversion's manifest. */
export function conversionManifestBytes(authority: ServerAuthority): string {
  return `${JSON.stringify(serverManifest(authority))}\n`;
}

/** The documented conversion commit's message. */
export function conversionMessage(importId: string, importedHead: string): string {
  return (
    'ork import: server-format conversion (format 3 -> 4)\n\n' +
    'Restamps manifest.json as this service\'s format-4 server-authority graph. No other file changes.\n\n' +
    `Ork-Import: ${importId}\nOrk-Imported-Head: ${importedHead}\n`
  );
}

const copiedRefs = (manifest: HistoryManifest) => manifest.refs.filter((r) => r.copied);

/** Copy (or recheck the retained copy of) the capture's bundle into a graph root's own import directory. */
export function stageBundle(graphRoot: string, importId: string, manifest: HistoryManifest, sourceBundle: string | null): string {
  const dir = join(graphRoot, 'imports');
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const stats = lstatSync(dir);
  if (!stats.isDirectory() || (stats.mode & 0o077) !== 0) throw mismatch('import-directory', `${dir} is not an owner-only directory`);
  const target = join(dir, `${importId}.bundle`);
  const retained = lstatSync(target, { throwIfNoEntry: false });
  if (retained !== undefined) {
    if (!retained.isFile() || sha256(readFileSync(target)) !== manifest.bundle.sha256) {
      throw mismatch('retained-bundle', `the retained ${target} is not the bound capture's bundle; preserved`);
    }
    return target;
  }
  if (sourceBundle === null) throw mismatch('missing-artifact', 'no capture bundle to copy');
  if (sha256(readFileSync(sourceBundle)) !== manifest.bundle.sha256) throw mismatch('bundle-hash', 'the capture bundle is not the one its manifest names');
  const partial = join(dir, `${importId}.partial-${process.pid}`);
  copyFileSync(sourceBundle, partial, constants.COPYFILE_EXCL);
  const fd = openSync(partial, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (sha256(readFileSync(partial)) !== manifest.bundle.sha256) throw mismatch('bundle-hash', 'the copied bundle does not hash as captured');
  // copyFileSync keeps the source's mode; the staged copy is owner-only.
  chmodSync(partial, 0o600);
  renameSync(partial, target);
  const dfd = openSync(dir, 'r');
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
  return target;
}

/** Refs in the staged repository, by name. */
async function stagedRefs(graph: ManagedGraph): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  for (const line of (await run(graph, { kind: 'refs' }, 'ref listing')).split('\n').filter(Boolean)) {
    const [name, target] = line.split(' ') as [string, string];
    refs.set(name, target);
  }
  return refs;
}

/** Refs this import may create, staging name → captured target. */
function expectedRefs(importId: string, manifest: HistoryManifest): Map<string, string> {
  return new Map(copiedRefs(manifest).map((r) => [stagingRefFor(importId, r.name), r.target]));
}

/** Refuse any ref this import would not have made, and any import ref at another target. */
function checkRefs(found: Map<string, string>, importId: string, manifest: HistoryManifest, candidate: string | null): void {
  const expected = expectedRefs(importId, manifest);
  for (const [name, target] of found) {
    if (name === 'refs/heads/orchestrator') {
      if (target !== manifest.source.head && target !== candidate) throw mismatch('data-branch', `the data branch is at ${target.slice(0, 12)}`);
      continue;
    }
    const want = expected.get(name);
    if (want === undefined) throw mismatch('unexpected-ref', `${name} is not a ref this import makes`);
    if (want !== target) throw mismatch('staged-ref', `${name} is at ${target.slice(0, 12)}, captured ${want.slice(0, 12)}`);
  }
}

/** The commit IDs reachable from these revisions. */
async function commitSet(graph: ManagedGraph, revisions: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const line of (await run(graph, { kind: 'commits', revisions }, 'history listing')).split('\n').filter(Boolean)) {
    const [commit, ...parents] = line.split(' ');
    out.set(commit!, parents);
  }
  return out;
}

async function treeOf(graph: ManagedGraph, revision: string) {
  return parseTreeListing(await run(graph, { kind: 'tree', revision }, 'tree listing'));
}

/**
 * Fill a reserved graph's managed repository from its capture, idempotently,
 * and return the activation candidate: the captured head plus the documented
 * conversion. Called by `enrollImportedGraph` under the graph's lock.
 */
export async function populateImport(
  graph: ManagedGraph,
  authority: ServerAuthority,
  input: { importId: string; manifest: HistoryManifest; sourceBundle: string | null; onCopied?: (importedHead: string) => void },
): Promise<string> {
  const { importId, manifest } = input;
  const imported = manifest.source.head;
  const bundle = stageBundle(dirname(graph.repository), importId, manifest, input.sourceBundle);
  await run(graph, { kind: 'bundle-verify', bundle }, 'bundle verification');
  const heads: Record<string, string> = {};
  for (const line of (await run(graph, { kind: 'bundle-heads', bundle }, 'bundle listing')).split('\n').filter(Boolean)) {
    const [target, name] = line.split(' ') as [string, string];
    heads[name] = target;
  }
  if (JSON.stringify(Object.entries(heads).sort()) !== JSON.stringify(Object.entries(manifest.bundle.heads).sort())) {
    throw mismatch('bundle-heads', 'the bundle carries other refs than the manifest records');
  }

  let refs = await stagedRefs(graph);
  const branchAt = refs.get('refs/heads/orchestrator') ?? null;
  // Whatever is there must belong to this import, or be a candidate that checks below.
  if (branchAt !== null && branchAt !== imported) {
    checkRefs(new Map([...refs].filter(([n]) => n !== 'refs/heads/orchestrator')), importId, manifest, null);
    await checkCandidate(graph, importId, imported, branchAt, authority);
    return branchAt;
  }
  checkRefs(refs, importId, manifest, null);
  const missing = [...expectedRefs(importId, manifest)].filter(([name]) => !refs.has(name));
  if (missing.length > 0) {
    await run(graph, { kind: 'unbundle', bundle }, 'unbundle');
    for (const [ref, revision] of missing) await run(graph, { kind: 'create-ref', ref, revision }, `creating ${ref}`);
  }
  await run(graph, { kind: 'fsck' }, 'object integrity check');
  if (branchAt === null) await run(graph, { kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: imported }, 'creating the data branch');
  refs = await stagedRefs(graph);
  checkRefs(refs, importId, manifest, null);
  input.onCopied?.(imported);

  // The documented conversion, on the captured format-3 head. An attempt
  // killed after writing the documented manifest and before committing it
  // left exactly that one change (staged or not); it is recognized and
  // finished, never redone. Any other change is preserved and refused.
  const expected = conversionManifestBytes(authority);
  const path = join(graph.worktree, 'manifest.json');
  const statusOf = (): Promise<string> =>
    graph.seam.git(graph.worktree, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching').catch((err: Error) => {
      throw mismatch('staging-worktree', err.message);
    });
  let pending = false;
  if (existsSync(join(graph.worktree, '.git'))) {
    const status = await statusOf();
    if (/^(?:M |MM| M) manifest\.json\0$/.test(status)) {
      if (readFileSync(path, 'utf8') !== expected) throw mismatch('staging-worktree', 'manifest.json holds an undocumented change; preserved');
      pending = true;
    } else if (status !== '') {
      throw mismatch('staging-worktree', 'the staging worktree has changes this import did not make; preserved', { status: status.split('\0').filter(Boolean).slice(0, 20) });
    }
  }
  if (!pending) {
    const store = await graph.store(); // the ordinary gate: a format-3 branch, worktree attached
    if (store.format !== 3) throw mismatch('source-format', `the staged head is format ${store.format}`);
    if ((await statusOf()) !== '') throw mismatch('staging-worktree', 'the staging worktree is not clean at the captured head');
    const fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      const bytes = Buffer.from(expected);
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  for (const args of [
    ['add', '--', 'manifest.json'],
    ['commit', '--quiet', '--no-verify', '--cleanup=verbatim', '-m', conversionMessage(importId, imported)],
  ]) {
    await graph.seam.git(graph.worktree, ...args).catch((err: Error) => {
      throw mismatch('conversion', err.message);
    });
    if (args[0] === 'add' && (await graph.seam.git(graph.worktree, 'diff', '--cached', '--name-only', '-z')) !== 'manifest.json\0') {
      throw mismatch('conversion', 'the conversion would commit more than manifest.json');
    }
  }
  const candidate = (await stagedRefs(graph)).get('refs/heads/orchestrator')!;
  await checkCandidate(graph, importId, imported, candidate, authority);
  return candidate;
}

/**
 * The activation candidate is the captured head plus exactly the documented
 * conversion: one parent, the captured head; only `manifest.json`, to the
 * documented bytes; the documented message; and its history the captured
 * history plus itself.
 */
export async function checkCandidate(
  graph: ManagedGraph,
  importId: string,
  imported: string,
  candidate: string,
  authority: ServerAuthority,
): Promise<{ commits: number }> {
  const withCandidate = await commitSet(graph, [candidate]);
  const capturedSet = await commitSet(graph, [imported]);
  const parents = withCandidate.get(candidate);
  if (parents === undefined || parents.length !== 1 || parents[0] !== imported) {
    throw mismatch('candidate-parent', `the candidate ${candidate.slice(0, 12)} is not one commit on the captured head`);
  }
  if (withCandidate.size !== capturedSet.size + 1 || [...capturedSet.keys()].some((c) => !withCandidate.has(c))) {
    throw mismatch('candidate-history', 'the candidate\'s history is not exactly the captured history plus the conversion');
  }
  const before = new Map((await treeOf(graph, imported)).map((e) => [e.path, e]));
  const after = new Map((await treeOf(graph, candidate)).map((e) => [e.path, e]));
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => {
    const a = before.get(p);
    const b = after.get(p);
    return a?.oid !== b?.oid || a?.mode !== b?.mode;
  });
  if (changed.length !== 1 || changed[0] !== 'manifest.json') {
    throw mismatch('candidate-content', `the conversion changed ${changed.join(', ') || 'nothing'}`, { changed });
  }
  const format = candidate.length === 64 ? 'sha256' : 'sha1';
  if (after.get('manifest.json')!.oid !== gitBlobId(Buffer.from(conversionManifestBytes(authority)), format)) {
    throw mismatch('candidate-manifest', 'the candidate manifest is not the documented format-4 server-authority manifest');
  }
  const message = await graph.seam.git(graph.repository, 'log', '-1', '--format=%B', candidate).catch(() => null);
  if (message === null || `${message.replace(/\n+$/, '')}\n` !== conversionMessage(importId, imported)) {
    throw mismatch('candidate-message', 'the conversion commit does not carry the documented message');
  }
  return { commits: withCandidate.size };
}

export interface VerificationReport {
  importId: string;
  importedHead: string;
  candidateHead: string;
  conversion: { commit: string; changes: ['manifest.json']; from: number; to: number; note: string };
  objects: { commits: number; objects: number; commitDigest: string; objectDigest: string; fsck: 'clean' };
  refs: Record<string, string>;
  artifacts: { count: number; kinds: Record<string, number> };
  nodes: number;
  claims: number;
  problems: Array<{ file: string; message: string }>;
}

/**
 * Verify an enrolled staging graph against its manifest, exactly. Reads only.
 */
export async function verifyImport(
  graph: ManagedGraph,
  authority: ServerAuthority,
  input: { importId: string; manifest: HistoryManifest; candidate: string },
): Promise<VerificationReport> {
  const { importId, manifest, candidate } = input;
  const imported = manifest.source.head;
  await run(graph, { kind: 'fsck' }, 'object integrity check');
  const refs = await stagedRefs(graph);
  checkRefs(refs, importId, manifest, candidate);
  if (refs.get('refs/heads/orchestrator') !== candidate) throw mismatch('data-branch', 'the data branch is not the activation candidate');
  const expected = expectedRefs(importId, manifest);
  const absent = [...expected.keys()].filter((name) => !refs.has(name));
  if (absent.length > 0) throw mismatch('missing-ref', `captured refs are missing: ${absent.join(', ')}`);

  const targets = [...new Set(expected.values())];
  let history;
  try {
    history = historyInventory({
      revList: await run(graph, { kind: 'commits', revisions: targets }, 'history listing'),
      reachable: await run(graph, { kind: 'reachable', revisions: targets }, 'object listing'),
      sizes: await run(graph, { kind: 'sizes' }, 'object sizes'),
    });
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw mismatch('missing-objects', (err as Error).message);
  }
  const dataBranch = [...(await commitSet(graph, [imported])).keys()].sort();
  if (canonicalJson(dataBranch) !== canonicalJson(manifest.history.dataBranchCommits)) {
    throw mismatch('history', 'the staged data branch history is not the captured commit set');
  }
  for (const key of ['commits', 'commitDigest', 'objects', 'objectDigest'] as const) {
    if (history[key] !== manifest.history[key]) throw mismatch('history', `${key} is ${history[key]}, captured ${manifest.history[key]}`);
  }
  if (JSON.stringify(history.roots) !== JSON.stringify(manifest.history.roots)) throw mismatch('history', 'the history roots differ');

  // Artifacts at the captured head, by tree entry.
  const capturedTree = await treeOf(graph, imported);
  const byPath = new Map(manifest.content.artifacts.map((a) => [a.path, a]));
  if (capturedTree.length !== byPath.size) throw mismatch('artifacts', `${capturedTree.length} artifacts staged, ${byPath.size} captured`);
  for (const e of capturedTree) {
    const a = byPath.get(e.path);
    if (a === undefined || a.oid !== e.oid || a.mode !== e.mode || a.size !== e.size) throw mismatch('artifacts', `${e.path} differs from its capture`, { path: e.path });
  }

  // Content: the candidate's worktree bytes, which must be the candidate tree exactly.
  const format = candidate.length === 64 ? 'sha256' : 'sha1';
  const candidateTree = await treeOf(graph, candidate);
  const { files, differences } = readTreeFiles(graph.worktree, candidateTree, format);
  if (differences.length > 0) throw mismatch('staging-worktree', `the staging worktree differs from the candidate: ${differences.slice(0, 5).join(', ')}`);
  const content = contentInventory(files);
  const capturedManifest = byPath.get('manifest.json')!;
  for (const a of content.artifacts) {
    const c = byPath.get(a.path);
    if (a.path === 'manifest.json') {
      if (a.sha256 !== sha256(conversionManifestBytes(authority)) || c === undefined || c.sha256 === a.sha256) {
        throw mismatch('candidate-manifest', 'manifest.json is not the documented conversion of the captured stamp');
      }
      continue;
    }
    if (c === undefined || c.sha256 !== a.sha256 || c.size !== a.size || c.oid !== a.oid) throw mismatch('content', `${a.path} differs from its capture`);
  }
  if (canonicalJson(content.nodes) !== canonicalJson(manifest.content.nodes)) throw mismatch('nodes', 'node IDs, parents, edges or claims differ from the capture');
  if (canonicalJson(content.problems) !== canonicalJson(manifest.content.problems)) {
    throw mismatch('loader', 'the staged graph\'s loader problems differ from those observed at capture', { problems: content.problems });
  }

  // The real loader, through this service's server-authority store.
  const store = await graph.store({ serverAuthority: authority });
  const loaded = await store.load(true);
  const loadedProblems = loaded.problems.map((p) => ({ file: p.file, message: p.message }));
  if (canonicalJson(loadedProblems) !== canonicalJson(manifest.content.problems)) {
    throw mismatch('loader', 'the core loader reports problems the capture did not observe', { problems: loadedProblems });
  }
  const loadedIds = loaded.all().map((n) => n.fm.id).sort();
  if (JSON.stringify(loadedIds) !== JSON.stringify(manifest.content.nodes.map((n) => n.id).sort())) {
    throw mismatch('loader', 'the core loader does not load exactly the captured node IDs');
  }

  await checkCandidate(graph, importId, imported, candidate, authority);
  return {
    importId,
    importedHead: imported,
    candidateHead: candidate,
    conversion: {
      commit: candidate,
      changes: ['manifest.json'],
      from: 3,
      to: 4,
      note: `the only change after the captured head: manifest.json restamped from ${capturedManifest.oid.slice(0, 12)} to the format-4 server-authority manifest`,
    },
    objects: { commits: history.commits, objects: history.objects, commitDigest: history.commitDigest, objectDigest: history.objectDigest, fsck: 'clean' },
    refs: Object.fromEntries([...refs].sort()),
    artifacts: { count: content.artifacts.length, kinds: content.kinds },
    nodes: content.nodes.length,
    claims: content.nodes.filter((n) => n.claim !== null).length,
    problems: content.problems,
  };
}

export interface SmokeReport {
  derivativeId: string;
  readNodes: number;
  readBodies: number;
  editedNode: string;
  createdNode: string;
  editCommits: number;
  discarded: true;
}

/**
 * Read and edit a disposable derivative of the captured history, then discard
 * it. The derivative is its own never-enrolled managed repository, built from
 * the staging graph's retained bundle; nothing it does reaches the staging
 * repository's objects or refs.
 */
export async function smokeDerivative(
  managed: ManagedStateService,
  stagingRoot: string,
  input: { importId: string; manifest: HistoryManifest },
): Promise<SmokeReport> {
  const { importId, manifest } = input;
  const derivativeId = newUlid();
  const root = join(managed.home, 'graphs', derivativeId);
  const graph = await managed.openDisposableGraph(derivativeId);
  let report: Omit<SmokeReport, 'discarded'>;
  try {
    const bundle = stageBundle(root, importId, manifest, join(stagingRoot, 'imports', `${importId}.bundle`));
    await run(graph, { kind: 'unbundle', bundle }, 'derivative unbundle');
    await run(graph, { kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: manifest.source.head }, 'derivative data branch');
    const store = await graph.store();
    const loaded = await store.load(true);
    let readBodies = 0;
    for (const record of manifest.content.nodes) {
      const node = await store.getNode(record.id);
      if ((node.fm.parent ?? null) !== record.parent) throw mismatch('smoke-read', `${record.id}'s parent reads differently`);
      if (node.body.length > 0) readBodies += 1;
    }
    const target = manifest.content.nodes.find((n) => n.claim === null) ?? manifest.content.nodes[0];
    if (target === undefined) throw mismatch('smoke-edit', 'the captured graph has no node to edit');
    const current = await store.getNode(target.id);
    await store.setBody(target.id, `${current.body}\n\nsmoke edit on a disposable derivative`, bodyVersion(current.body));
    const created = await store.createNode({ type: target.type, title: 'Smoke test node (discarded)' });
    const after = await store.getNode(target.id);
    if (!after.body.endsWith('smoke edit on a disposable derivative')) throw mismatch('smoke-edit', 'the derivative edit did not read back');
    const head = await graph.seam.git(graph.repository, 'rev-parse', '--verify', 'refs/heads/orchestrator');
    const commits = await commitSet(graph, [head]);
    report = {
      derivativeId,
      readNodes: loaded.all().length,
      readBodies,
      editedNode: target.id,
      createdNode: created.fm.id,
      editCommits: commits.size - manifest.history.commits,
    };
  } finally {
    await graph.close();
    rmSync(root, { recursive: true, force: true });
  }
  if (lstatSync(root, { throwIfNoEntry: false }) !== undefined) throw mismatch('smoke-discard', `the derivative ${root} was not discarded`);
  return { ...report, discarded: true };
}
