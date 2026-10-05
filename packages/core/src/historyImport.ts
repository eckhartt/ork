import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseConfig } from './config.js';
import { MANIFEST_FORMAT } from './defaults.js';
import { repoFencePath } from './fence.js';
import { parseNodeFile } from './fm.js';
import { Graph } from './graph.js';
import { canonicalJson } from './remote/canonical.js';
import { DATA_BRANCH } from './store.js';
import { acquireRepoLock, type RepoLock } from './supervised/lock.js';
import { enforcedConfig, managedEnv } from './supervised/managed.js';
import { ORK_REPO_OWNED_ELSEWHERE } from './protocol.js';
import { CLAIM_KEY, CLAIM_TOKEN_KEY, OrkError, type OrkNode, type ParseProblem } from './types.js';
import { validateFrontmatter } from './validate.js';

/**
 * Planned-outage graph history capture, and the inventory both sides of an
 * initial import compare (specification `01M44SZ5ZZ` §10; ruling
 * `01M42P681E`).
 *
 * **The source is untrusted Git input.** No Git process ever runs in the
 * source repository, so nothing from its configuration, includes, hooks,
 * fsmonitor, `info/attributes`, filters, diff drivers, upload-pack settings,
 * grafts, replace refs or extensions applies. Its refs (files-backend
 * `packed-refs` and loose refs), worktree administrative files, locks and
 * maintenance fence are read as plain files; its objects are read by Git in
 * a private scratch repository — made from an empty template, with the
 * managed service's enforced configuration and an environment built from
 * nothing — through `GIT_ALTERNATE_OBJECT_DIRECTORIES`. The bundle written
 * there packs every reachable object itself, so no alternates file, config or
 * hook ever reaches staging.
 *
 * **Stopped and drained.** Capture takes the legacy repository lock and holds
 * it for the whole capture, so no local writer (daemon, CLI, or a Git child a
 * dead daemon left behind) is running or can start; it refuses while a
 * maintenance fence or an in-progress Git lock on the data branch is present.
 *
 * **Committed graph files only.** The data worktree must equal the committed
 * head byte for byte: any modified, missing, unknown or ignored file pauses
 * capture. The source checkout — application code, its own branches and dirt
 * — is never inspected, and client-side GUI drafts live outside the
 * repository altogether, so neither blocks capture.
 *
 * **Local versus GitHub.** The local data branch is compared with the GitHub
 * remote's tracking ref (as last fetched — capture never contacts GitHub) and
 * the relation recorded. The intended source is the local data branch; a
 * remote holding commits it lacks pauses capture, because importing the local
 * branch would silently leave them behind. Local-only commits are what the
 * import exists to keep.
 *
 * **What is copied.** A Git bundle of exactly the graph-history refs — the data
 * branch and any `refs/ork/**` / `refs/ork-recovery/**` provenance ref on the
 * data branch's roots — with complete history and no rewriting. Source-code
 * branches, tags and other remotes are counted, never copied. Beside it, a
 * canonical JSON manifest inventories refs, the complete commit and object
 * set, format stamp and head, every committed artifact's hash and size, node
 * IDs, parents, edges and claims, config, prompts, assets and layout, and the
 * loader problems observed at capture. Only a format-3 graph is captured;
 * claim data is preserved as committed (the format-3 conversion, which clears
 * claims, is never involved).
 *
 * Capture writes nothing into the source but the legacy lock file, which any
 * local writer creates anyway; the source authority stays as it was and is
 * free to resume the moment capture returns or fails.
 */

export const HISTORY_MANIFEST_FORMAT = 'ork-history-capture-v1';
/** Capture is paused: the source is not in a state that may be copied. Nothing was written. */
export const ORK_IMPORT_PAUSED = 'ORK_IMPORT_PAUSED';
/** Staged history or content does not match the captured manifest. */
export const ORK_IMPORT_MISMATCH = 'ORK_IMPORT_MISMATCH';

/** A capture or verification refusal with a stable reason slug and safe details. */
export class ImportError extends OrkError {
  constructor(
    message: string,
    code: string,
    readonly reason: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message, code);
    this.name = 'ImportError';
  }
}

const paused = (reason: string, message: string, details: Record<string, unknown> = {}): ImportError =>
  new ImportError(`capture paused (${reason}): ${message}; nothing was captured and the source is unchanged`, ORK_IMPORT_PAUSED, reason, details);

// ── the inventory, pure ─────────────────────────────────────────────────

export type ArtifactKind = 'manifest' | 'config' | 'prompt' | 'asset' | 'layout' | 'node' | 'other';

export interface ArtifactRecord {
  path: string;
  mode: string;
  oid: string;
  size: number;
  sha256: string;
  kind: ArtifactKind;
}

export interface NodeRecord {
  id: string;
  file: string;
  type: string;
  status: string;
  archived: boolean;
  parent: string | null;
  edges: Array<{ to: string; type: string }>;
  /** Committed claim data, preserved as graph coordination data. The token is recorded by hash only. */
  claim: { owner: string; tokenSha256: string | null } | null;
}

export interface ContentInventory {
  artifacts: ArtifactRecord[];
  kinds: Record<ArtifactKind, number>;
  nodes: NodeRecord[];
  problems: ParseProblem[];
}

/** One committed file: its tree entry and its bytes. */
export interface TreeFile {
  path: string;
  mode: string;
  oid: string;
  bytes: Buffer;
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

export function artifactKind(path: string): ArtifactKind {
  if (path === 'manifest.json') return 'manifest';
  if (path === 'config.yml') return 'config';
  const top = path.split('/')[0];
  if (top === 'prompts') return 'prompt';
  if (top === 'assets') return 'asset';
  if (top === 'layout') return 'layout';
  if (top === 'nodes') return 'node';
  return 'other';
}

/**
 * The content inventory of one tree: every artifact, and the graph the core
 * loader makes of it — the same rule `OrkStore.load` applies (`nodes/*.md`,
 * validated against the tree's own `config.yml`), so the problems recorded
 * are the ones a store would report.
 */
export function contentInventory(files: readonly TreeFile[]): ContentInventory {
  const artifacts = files
    .map((f) => ({ path: f.path, mode: f.mode, oid: f.oid, size: f.bytes.length, sha256: sha256(f.bytes), kind: artifactKind(f.path) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const kinds: Record<ArtifactKind, number> = { manifest: 0, config: 0, prompt: 0, asset: 0, layout: 0, node: 0, other: 0 };
  for (const a of artifacts) kinds[a.kind] += 1;
  const problems: ParseProblem[] = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const configFile = byPath.get('config.yml');
  let config;
  try {
    if (configFile === undefined) throw new OrkError('config.yml is missing', 'ORK_CONFIG');
    config = parseConfig(configFile.bytes.toString('utf8'));
  } catch (err) {
    problems.push({ file: 'config.yml', message: (err as Error).message });
    return { artifacts, kinds, nodes: [], problems };
  }
  const nodes: OrkNode[] = [];
  const nodeFiles = files.filter((f) => /^nodes\/[^/]+\.md$/.test(f.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const f of nodeFiles) {
    try {
      const { fm, body } = parseNodeFile(f.bytes.toString('utf8'));
      nodes.push({ fm: validateFrontmatter(fm, config), body, file: f.path });
    } catch (err) {
      problems.push({ file: f.path, message: (err as Error).message });
    }
  }
  const graph = Graph.fromNodes(nodes, problems, config);
  const records: NodeRecord[] = nodes
    .map((n) => {
      const owner = n.fm.meta?.[CLAIM_KEY];
      const token = n.fm.meta?.[CLAIM_TOKEN_KEY];
      return {
        id: n.fm.id,
        file: n.file,
        type: n.fm.type,
        status: n.fm.status,
        archived: n.fm.archived === true,
        parent: n.fm.parent ?? null,
        edges: (n.fm.edges ?? []).map((e) => ({ to: e.to, type: e.type })),
        claim: typeof owner === 'string' ? { owner, tokenSha256: typeof token === 'string' ? sha256(token) : null } : null,
      };
    })
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { artifacts, kinds, nodes: records, problems: [...graph.problems] };
}

export interface HistoryInventory {
  /** Every commit reachable from the copied refs. */
  commits: number;
  /** SHA-256 over the sorted `<commit> <parents…>` lines. */
  commitDigest: string;
  objects: number;
  /** SHA-256 over the sorted `<object> <type> <size>` lines of every reachable object. */
  objectDigest: string;
  /** Parentless commits, sorted. */
  roots: string[];
}

const digestLines = (lines: string[]): string => sha256([...lines].sort().join('\n'));

/**
 * The history inventory from Git's own listings — `rev-list --parents`,
 * `rev-list --objects --no-object-names` over the same refs, and
 * `cat-file --batch-all-objects --batch-check` — so both sides compute it
 * identically from whatever spawner they run Git with.
 */
export function historyInventory(input: { revList: string; reachable: string; sizes: string }): HistoryInventory {
  const commitLines = input.revList.split('\n').filter(Boolean);
  const roots = commitLines.filter((l) => !l.includes(' ')).sort();
  const reachable = new Set(input.reachable.split('\n').filter(Boolean));
  const objectLines: string[] = [];
  for (const line of input.sizes.split('\n')) {
    const oid = line.split(' ')[0];
    if (oid !== undefined && reachable.delete(oid)) objectLines.push(line);
  }
  if (reachable.size > 0) {
    throw new ImportError(`${reachable.size} reachable object(s) are missing from the object database`, ORK_IMPORT_MISMATCH, 'missing-objects', {
      missing: [...reachable].sort().slice(0, 20),
    });
  }
  return {
    commits: commitLines.length,
    commitDigest: digestLines(commitLines),
    objects: objectLines.length,
    objectDigest: digestLines(objectLines),
    roots,
  };
}

/** `ls-tree -r -l -z --full-tree` output → entries. */
export function parseTreeListing(listing: string): Array<{ path: string; mode: string; type: string; oid: string; size: number | null }> {
  return listing
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, type, oid, size] = entry.slice(0, tab).split(/\s+/);
      return { path: entry.slice(tab + 1), mode: mode!, type: type!, oid: oid!, size: size === '-' ? null : Number(size) };
    });
}

// ── the manifest ────────────────────────────────────────────────────────

export type RemoteRelation = 'remote-absent' | 'equal' | 'local-ahead' | 'remote-ahead' | 'diverged' | 'remote-unknown';

export interface RefRecord {
  /** The ref's name in the source repository. */
  name: string;
  target: string;
  role: 'data-branch' | 'provenance' | 'remote-tracking';
  copied: boolean;
}

export interface HistoryManifest {
  format: typeof HISTORY_MANIFEST_FORMAT;
  capturedAt: string;
  gitVersion: string;
  source: {
    branch: string;
    objectFormat: 'sha1' | 'sha256';
    /** The data branch's committed `manifest.json` format stamp at the head. */
    graphFormat: number;
    head: string;
    worktree: 'clean' | 'absent';
    writer: 'repository-lock-held-for-capture';
  };
  github: {
    remote: string;
    trackingRef: string;
    /** The remote-tracking head as last fetched, or null when there is none. */
    head: string | null;
    relation: RemoteRelation;
    localOnlyCommits: number;
    remoteOnlyCommits: number;
    note: string;
  };
  intendedSource: { ref: string; head: string; reason: string };
  refs: RefRecord[];
  /** Refs never copied: source branches, tags, other remotes, unrelated history. Counted, not named. */
  excludedRefs: number;
  history: HistoryInventory & {
    /**
     * Every commit reachable from the data branch head, sorted: what a live
     * GitHub head must be one of for the captured history to contain it.
     */
    dataBranchCommits: string[];
  };
  content: ContentInventory;
  bundle: { file: string; sha256: string; size: number; heads: Record<string, string> };
  excluded: string[];
}

/** The manifest's canonical bytes and digest: what a reservation binds and a resume revalidates. */
export function manifestBytes(manifest: HistoryManifest): string {
  return `${canonicalJson(manifest)}\n`;
}

export function manifestDigest(manifest: HistoryManifest): string {
  return sha256(manifestBytes(manifest));
}

/** Parse and shape-check a manifest read from a capture. Throws `ORK_IMPORT_MISMATCH`. */
export function parseHistoryManifest(text: string): HistoryManifest {
  let value: HistoryManifest;
  try {
    value = JSON.parse(text) as HistoryManifest;
  } catch (err) {
    throw new ImportError(`the capture manifest is not JSON: ${(err as Error).message}`, ORK_IMPORT_MISMATCH, 'manifest-unreadable');
  }
  const ok =
    value?.format === HISTORY_MANIFEST_FORMAT &&
    typeof value.source?.head === 'string' &&
    typeof value.bundle?.sha256 === 'string' &&
    Array.isArray(value.refs) &&
    Array.isArray(value.history?.dataBranchCommits) &&
    Array.isArray(value.content?.artifacts) &&
    typeof value.history?.objectDigest === 'string';
  if (!ok) throw new ImportError('the capture manifest is not one this build wrote', ORK_IMPORT_MISMATCH, 'manifest-unreadable');
  if (manifestBytes(value) !== text) {
    throw new ImportError('the capture manifest is not in its canonical form; it was edited after capture', ORK_IMPORT_MISMATCH, 'manifest-edited');
  }
  return value;
}

/** Where a copied source ref lives in the staging repository, beside its import. */
export function stagingRefFor(importId: string, sourceRef: string): string {
  return `refs/ork/import/${importId}/${sourceRef.replace(/^refs\//, '')}`;
}


/** A Git blob ID for these bytes, in the repository's object format. */
export function gitBlobId(bytes: Buffer, format: 'sha1' | 'sha256'): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/**
 * Read a tree's files from a directory that should hold exactly them, by
 * bytes (a symlink's bytes are its target), and verify every one against its
 * blob ID. Returns the files and every path that differs: modified, missing,
 * or present on disk but not in the tree (`.git` at the top excluded).
 */
export function readTreeFiles(
  dir: string,
  entries: ReadonlyArray<{ path: string; mode: string; oid: string }>,
  format: 'sha1' | 'sha256',
): { files: TreeFile[]; differences: string[] } {
  const files: TreeFile[] = [];
  const differences: string[] = [];
  const expected = new Set(entries.map((e) => e.path));
  for (const e of entries) {
    const path = join(dir, e.path);
    let bytes: Buffer;
    try {
      const stats = lstatSync(path);
      if (e.mode === '120000') {
        if (!stats.isSymbolicLink()) throw new Error('not a symlink');
        bytes = Buffer.from(readlinkSync(path, { encoding: 'buffer' }));
      } else {
        if (!stats.isFile()) throw new Error('not a file');
        if ((e.mode === '100755') !== ((stats.mode & 0o111) !== 0)) throw new Error('mode differs');
        bytes = readFileSync(path);
      }
    } catch {
      differences.push(e.path);
      continue;
    }
    if (gitBlobId(bytes, format) !== e.oid) differences.push(e.path);
    else files.push({ path: e.path, mode: e.mode, oid: e.oid, bytes });
  }
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (rel === '' && entry.name === '.git') continue;
      if (entry.isDirectory()) walk(child);
      else if (!expected.has(child)) differences.push(child);
    }
  };
  walk('');
  return { files, differences: [...new Set(differences)].sort() };
}

// ── capture ─────────────────────────────────────────────────────────────

export interface CaptureOptions {
  /** The source repository's Git common directory, or a checkout whose `.git` is that directory. */
  source: string;
  /** The Git executable by absolute path. */
  git: string;
  /** A new directory to write the bundle and manifest into. Must not exist; its parent must. */
  out: string;
  branch?: string;
  /** The GitHub remote whose tracking ref is compared. Default `origin`. */
  remote?: string;
}

export interface CaptureResult {
  manifest: HistoryManifest;
  manifestPath: string;
  bundlePath: string;
  digest: string;
}

const CAPTURE_IDENTITY = { name: 'ork-capture', email: 'capture@ork.invalid' };
/**
 * Beyond the managed enforced configuration: the source's object directory
 * is read as an alternate, so its auxiliary indexes — commit-graph,
 * multi-pack-index, bitmaps — are untrusted too. Git reads objects from
 * their packs and loose files instead, and re-derives everything it needs.
 */
const SCRATCH_CONFIG = ['-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', '-c', 'pack.useBitmaps=false', '-c', 'fetch.writeCommitGraph=false'];
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Graph-history refs other than the data branch: provenance refs ork itself writes. */
const PROVENANCE_REF = /^refs\/(?:ork|ork-recovery)\//;

/** Read a file, or null when it is not there. Symlinks are not followed. */
function readPlain(path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Every ref of a files-backend repository, read as files — packed refs, then
 * loose refs over them — without running Git in it. Symbolic refs are skipped
 * (graph refs never are one).
 */
export function readSourceRefs(commonDir: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of (readPlain(join(commonDir, 'packed-refs')) ?? '').split('\n')) {
    if (line === '' || line.startsWith('#') || line.startsWith('^')) continue;
    const [oid, name] = line.split(' ');
    if (oid !== undefined && name !== undefined && OID.test(oid)) refs.set(name, oid);
  }
  const walk = (rel: string): void => {
    let entries;
    try {
      entries = readdirSync(join(commonDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile() && !entry.name.endsWith('.lock')) {
        const value = (readPlain(join(commonDir, name)) ?? '').trim();
        if (OID.test(value)) refs.set(name, value);
      }
    }
  };
  walk('refs');
  return refs;
}

/**
 * Capture a stopped source graph. No Git process runs in the source: its
 * refs, locks, worktree and fence are read as files, and its objects are read
 * by Git in a private scratch repository through `GIT_ALTERNATE_OBJECT_DIRECTORIES`
 * — so nothing from the source's configuration, includes, hooks, fsmonitor,
 * attributes, filters, drivers, grafts, replace refs or extensions applies.
 * The scratch repository is made from an empty template and removed after.
 */
export async function captureHistory(options: CaptureOptions): Promise<CaptureResult> {
  const branch = options.branch ?? DATA_BRANCH;
  const remote = options.remote ?? 'origin';
  if (!isAbsolute(options.git)) throw new OrkError('name the git executable by absolute path', 'ORK_VALIDATION');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(branch) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(remote)) {
    throw new OrkError('branch and remote are plain names', 'ORK_VALIDATION');
  }
  const out = resolve(options.out);
  if (existsSync(out)) throw new OrkError(`${out} already exists; a capture writes a new directory`, 'ORK_VALIDATION');
  let commonDir = resolve(options.source);
  if (lstatSync(join(commonDir, '.git'), { throwIfNoEntry: false })?.isDirectory()) commonDir = join(commonDir, '.git');
  commonDir = realpathSync(commonDir);
  const objects = join(commonDir, 'objects');
  if (!lstatSync(objects, { throwIfNoEntry: false })?.isDirectory() || readPlain(join(commonDir, 'HEAD')) === null) {
    throw new OrkError(`${options.source} is not a Git repository's common directory`, 'ORK_VALIDATION');
  }

  const scratch = mkdtempSync(join(tmpdir(), 'ork-capture-'));
  const scratchHome = join(scratch, 'home');
  const template = join(scratch, 'template');
  const repo = join(scratch, 'repo');
  const tree = join(scratch, 'tree');
  for (const dir of [scratchHome, template, tree]) mkdirSync(dir, { mode: 0o700 });
  let objectFormat: 'sha1' | 'sha256' = 'sha1';
  /** One Git child in the scratch repository: enforced configuration, environment from nothing, source objects as an alternate. */
  const git = (args: string[], cwd = repo): Promise<string> =>
    new Promise((done, fail) => {
      const child = spawn(options.git, [...enforcedConfig(CAPTURE_IDENTITY), ...SCRATCH_CONFIG, ...args], {
        cwd,
        env: {
          ...managedEnv({ git: options.git, scratchHome, identity: CAPTURE_IDENTITY, objectFormat }),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => stdout.push(c));
      child.stderr.on('data', (c: Buffer) => stderr.push(c));
      child.on('error', fail);
      child.on('close', (code) => {
        if (code === 0) done(Buffer.concat(stdout).toString('utf8'));
        else fail(new OrkError(`capture git ${args[0]} failed: ${Buffer.concat(stderr).toString('utf8').trim()}`, 'ORK_GIT'));
      });
    });

  let lock: RepoLock | null = null;
  try {
    if (existsSync(join(commonDir, 'reftable'))) throw paused('unsupported-ref-storage', 'the source uses reftable refs; capture reads files-backend refs');
    if (existsSync(join(commonDir, 'shallow'))) throw paused('shallow-source', 'the source repository is shallow, so its history is incomplete');

    // Stopped and drained: the repository lock, held for the whole capture.
    if (existsSync(repoFencePath(commonDir))) {
      throw paused('maintenance-fence', `a maintenance fence ${repoFencePath(commonDir)} is in place; finish or recover that migration first`);
    }
    try {
      lock = acquireRepoLock(commonDir);
    } catch (err) {
      if ((err as OrkError).code === ORK_REPO_OWNED_ELSEWHERE) {
        throw paused('writer-active', 'a local Ork writer (or a Git child it left behind) still holds the repository lock; stop and drain it first');
      }
      throw err;
    }

    const sourceRefs = readSourceRefs(commonDir);
    const dataRef = `refs/heads/${branch}`;
    const head = sourceRefs.get(dataRef);
    if (head === undefined) throw paused('no-data-branch', `the source has no ${branch} data branch`);
    objectFormat = head.length === 64 ? 'sha256' : 'sha1';

    // The data worktree, found from the repository's own administrative files.
    let worktree: string | null = null;
    let worktreeAdmin: string | null = null;
    const admins = existsSync(join(commonDir, 'worktrees')) ? readdirSync(join(commonDir, 'worktrees'), { withFileTypes: true }) : [];
    for (const name of admins.filter((e) => e.isDirectory()).map((e) => e.name)) {
      const admin = join(commonDir, 'worktrees', name);
      if ((readPlain(join(admin, 'HEAD')) ?? '').trim() !== `ref: ${dataRef}`) continue;
      const gitdir = (readPlain(join(admin, 'gitdir')) ?? '').trim();
      if (gitdir !== '') {
        worktree = dirname(gitdir);
        worktreeAdmin = admin;
      }
    }
    if ((readPlain(join(commonDir, 'HEAD')) ?? '').trim() === `ref: ${dataRef}`) {
      throw paused('unsupported-layout', `the main checkout has ${branch} checked out; the data branch belongs in ork's own worktree`);
    }
    const lockFiles = [join(commonDir, 'packed-refs.lock'), join(commonDir, `${dataRef}.lock`)];
    if (worktreeAdmin !== null) lockFiles.push(join(worktreeAdmin, 'index.lock'));
    const busy = lockFiles.filter((f) => existsSync(f));
    if (busy.length > 0) throw paused('git-in-progress', 'a Git operation on the data branch is in progress or was interrupted', { locks: busy });

    // The scratch repository: empty template, nothing but what init writes.
    await git(['init', '--quiet', `--template=${template}`, `--object-format=${objectFormat}`, '--bare', repo], scratch);
    const version = (await git(['--version'])).trim();
    const exists = (rev: string): Promise<boolean> => git(['cat-file', '-e', `${rev}^{commit}`]).then(() => true, () => false);
    if (!(await exists(head))) throw paused('missing-objects', `the data branch head ${head.slice(0, 12)} is not in the source's object database`);

    // Local versus GitHub (as last fetched).
    const trackingRef = `refs/remotes/${remote}/${branch}`;
    const remoteHead = sourceRefs.get(trackingRef) ?? null;
    let relation: RemoteRelation = 'remote-absent';
    let localOnly = 0;
    let remoteOnly = 0;
    if (remoteHead !== null) {
      if (!(await exists(remoteHead))) relation = 'remote-unknown';
      else {
        localOnly = Number((await git(['rev-list', '--count', `${remoteHead}..${head}`])).trim());
        remoteOnly = Number((await git(['rev-list', '--count', `${head}..${remoteHead}`])).trim());
        relation = localOnly === 0 && remoteOnly === 0 ? 'equal' : remoteOnly === 0 ? 'local-ahead' : localOnly === 0 ? 'remote-ahead' : 'diverged';
      }
    }
    if (relation === 'remote-ahead' || relation === 'diverged' || relation === 'remote-unknown') {
      throw paused(
        'remote-not-contained',
        `GitHub's ${branch} (as last fetched) has history the local data branch lacks (${relation}); reconcile it into the local branch first`,
        { relation, localOnlyCommits: localOnly, remoteOnlyCommits: remoteOnly },
      );
    }

    // The head's tree, materialized in scratch: what the clean worktree must equal.
    const entries = parseTreeListing(await git(['ls-tree', '-r', '-l', '-z', '--full-tree', head]));
    if (entries.some((e) => e.type !== 'blob')) throw paused('unsupported-entry', 'the data branch holds a submodule entry');
    await git(['read-tree', head]);
    await git(['--work-tree', tree, 'checkout-index', '-a', '-f'], repo);
    const committed = readTreeFiles(tree, entries, objectFormat);
    if (committed.differences.length > 0) {
      throw new OrkError(`the head tree did not materialize exactly: ${committed.differences.slice(0, 5).join(', ')}`, 'ORK_GIT');
    }
    if (worktree !== null) {
      const dirty = readTreeFiles(worktree, entries, objectFormat).differences;
      if (dirty.length > 0) {
        throw paused('dirty-graph', 'stored graph files differ from the committed data branch; review and commit them', {
          paths: dirty.slice(0, 50),
          count: dirty.length,
        });
      }
    }

    // The format stamp at the head: a format-3 graph is what the documented conversion takes.
    let graphFormat: unknown;
    try {
      graphFormat = (JSON.parse(committed.files.find((f) => f.path === 'manifest.json')!.bytes.toString('utf8')) as { format?: unknown })?.format;
    } catch {
      graphFormat = undefined;
    }
    if (graphFormat !== MANIFEST_FORMAT) {
      throw paused('source-format', `the data branch is format ${JSON.stringify(graphFormat)}; initial import takes a format-${MANIFEST_FORMAT} graph`);
    }
    const content = contentInventory(committed.files);

    // Graph-history refs: the data branch, and provenance refs on the same roots.
    const rootsOf = async (rev: string): Promise<string[]> => (await git(['rev-list', '--max-parents=0', rev])).split('\n').filter(Boolean);
    const roots = await rootsOf(head);
    const refs: RefRecord[] = [{ name: dataRef, target: head, role: 'data-branch', copied: true }];
    let excludedRefs = 0;
    for (const [name, target] of [...sourceRefs].sort()) {
      if (name === dataRef) continue;
      if (name === trackingRef) {
        refs.push({ name, target, role: 'remote-tracking', copied: false });
        continue;
      }
      if (PROVENANCE_REF.test(name) && (await exists(target)) && (await rootsOf(target)).every((r) => roots.includes(r))) {
        refs.push({ name, target, role: 'provenance', copied: true });
        continue;
      }
      excludedRefs += 1;
    }
    refs.sort((a, b) => (a.name < b.name ? -1 : 1));
    const copied = refs.filter((r) => r.copied);
    for (const r of copied) await git(['update-ref', r.name, r.target, ZERO_OF[objectFormat]]);
    const names = copied.map((r) => r.name);

    // The bundle: exactly the copied refs, complete history, objects packed in.
    mkdirSync(out, { mode: 0o700 });
    const bundlePath = join(out, 'history.bundle');
    await git(['bundle', 'create', '--quiet', bundlePath, ...names]);
    await git(['bundle', 'verify', '--quiet', bundlePath]);
    const heads: Record<string, string> = {};
    for (const line of (await git(['bundle', 'list-heads', bundlePath])).split('\n').filter(Boolean)) {
      const [target, name] = line.split(' ') as [string, string];
      heads[name] = target;
    }
    for (const r of copied) if (heads[r.name] !== r.target) throw new OrkError(`the bundle's ${r.name} is not ${r.target.slice(0, 12)}`, 'ORK_GIT');

    // The history inventory, from a second scratch repository holding only the bundle.
    const check = join(scratch, 'check');
    await git(['init', '--quiet', `--template=${template}`, `--object-format=${objectFormat}`, '--bare', check], scratch);
    await git(['bundle', 'unbundle', bundlePath], check);
    const targets = [...new Set(copied.map((r) => r.target))];
    const history = historyInventory({
      revList: await git(['rev-list', '--parents', ...targets], check),
      reachable: await git(['rev-list', '--objects', '--no-object-names', ...targets], check),
      sizes: await git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], check),
    });

    const dataBranchCommits = (await git(['rev-list', head], check)).split('\n').filter(Boolean).sort();
    const bundleBytes = readFileSync(bundlePath);
    const bfd = openSync(bundlePath, 'r');
    fsyncSync(bfd);
    closeSync(bfd);
    const manifest: HistoryManifest = {
      format: HISTORY_MANIFEST_FORMAT,
      capturedAt: new Date().toISOString(),
      gitVersion: version,
      source: {
        branch,
        objectFormat,
        graphFormat: MANIFEST_FORMAT,
        head,
        worktree: worktree === null ? 'absent' : 'clean',
        writer: 'repository-lock-held-for-capture',
      },
      github: {
        remote,
        trackingRef,
        head: remoteHead,
        relation,
        localOnlyCommits: localOnly,
        remoteOnlyCommits: remoteOnly,
        note: 'compared against the remote-tracking ref as last fetched; capture never contacts GitHub, and the server checks the live GitHub ref again at import',
      },
      intendedSource: {
        ref: dataRef,
        head,
        reason:
          relation === 'remote-absent'
            ? 'GitHub has no data branch; the local branch is the only history'
            : relation === 'equal'
              ? 'local and GitHub heads are equal'
              : `the local branch contains GitHub's history and ${localOnly} local-only commit(s) GitHub lacks`,
      },
      refs,
      excludedRefs,
      history: { ...history, dataBranchCommits },
      content,
      bundle: { file: 'history.bundle', sha256: sha256(bundleBytes), size: bundleBytes.length, heads },
      excluded: [
        'git configuration and includes',
        'hooks',
        'attributes, filters and drivers',
        'alternates, grafts and replace refs',
        'worktree and index state',
        'credentials',
        'source-code branches and tags',
      ],
    };
    const manifestPath = join(out, 'manifest.json');
    const text = manifestBytes(manifest);
    const mfd = openSync(manifestPath, 'wx', 0o600);
    try {
      writeSync(mfd, text);
      fsyncSync(mfd);
    } finally {
      closeSync(mfd);
    }
    const dfd = openSync(out, 'r');
    fsyncSync(dfd);
    closeSync(dfd);
    return { manifest, manifestPath, bundlePath, digest: sha256(text) };
  } finally {
    lock?.release();
    rmSync(scratch, { recursive: true, force: true });
  }
}

const ZERO_OF = { sha1: '0'.repeat(40), sha256: '0'.repeat(64) } as const;

/** Read a capture directory's manifest and bundle path, checking the manifest's canonical form. */
export function readCapture(dir: string): { manifest: HistoryManifest; digest: string; bundlePath: string } {
  const text = readPlain(join(dir, 'manifest.json'));
  if (text === null) throw new ImportError('the capture has no manifest.json', ORK_IMPORT_MISMATCH, 'missing-artifact');
  const manifest = parseHistoryManifest(text);
  const bundlePath = join(dir, 'history.bundle');
  if (manifest.bundle.file !== 'history.bundle' || !lstatSync(bundlePath, { throwIfNoEntry: false })?.isFile()) {
    throw new ImportError('the capture has no history.bundle beside its manifest', ORK_IMPORT_MISMATCH, 'missing-artifact');
  }
  return { manifest, digest: sha256(text), bundlePath };
}
