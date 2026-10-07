import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { MANIFEST_FORMAT } from '../defaults.js';
import { repoFencePath } from '../fence.js';
import { requiresServerAuthority, serverManifest, type ServerAuthority } from '../format.js';
import { readCapture, readSourceRefs } from '../historyImport.js';
import { ORK_REPO_OWNED_ELSEWHERE } from '../protocol.js';
import { fsyncDirectory, homeLockPath, writeDurableDocument } from '../service.js';
import { DATA_BRANCH } from '../store.js';
import { acquirePermanentLock, acquireRepoLock, type PermanentLock, type RepoLock } from '../supervised/lock.js';
import { enforcedConfig, managedEnv } from '../supervised/managed.js';
import { OrkError } from '../types.js';
import { ORK_HANDOVER_STATE, ORK_HANDOVER_WRITER_ACTIVE } from './legacyState.js';
import { handoverDir, listHandoverRecords, readHandoverRecord, resumeComplete, writeHandoverRecord, type HandoverRecord } from './record.js';

/**
 * Fence the former local authority (specification `01M44SZ5ZZ` §9, §10):
 * "Before activation, keep the laptop copy as a recovery artifact,
 * stamp/fence its former active copy, establish direct routing and prove the
 * stopped old service cannot resume a migrated local writer."
 *
 * **What the fence is.** One new commit on the laptop's data branch, on top
 * of exactly the head the capture recorded, changing only `manifest.json` to
 * the format-4 server-authority manifest naming the service and graph the
 * server verified. Compatible local entrypoints refuse it
 * (`ORK_SERVER_AUTHORITY_REQUIRED`, read from the ref before any worktree is
 * claimed); older binaries refuse it as above their ceiling. The data
 * worktree's `manifest.json` is rewritten too — **before** the branch moves —
 * because an already-built context, and the shipped a7ed88c build, read the
 * format from the worktree file: written first, there is no interruption
 * after which an older writer accepts the worktree and commits a format-3
 * manifest back on top of a fenced branch. The index is left alone, so
 * resuming the original restores the worktree to exactly what it was.
 *
 * **What it is not.** The stamp stops openers that read it; it stops no
 * process that is already running. So the fence refuses unless the home's
 * election lock *and* the repository lock are both free, and holds both
 * while it works: no daemon runs and none can start, and no Git child a dead
 * daemon left behind holds the repository.
 *
 * **No Git runs in the source.** As with capture, the source's configuration,
 * hooks, attributes and filters are untrusted input. The commit is built in
 * a private scratch repository reading the source's objects as an alternate;
 * the three new objects (blob, root tree, commit) are copied into the
 * source's object store as files, and the refs are written as files under
 * the repository lock with Git's own lock-file convention, compare-and-swap
 * against the recorded head.
 *
 * **The recovery copy.** The capture directory (bundle and manifest) is
 * re-checked against its own digest and kept; the laptop repository keeps
 * `refs/ork-handover/<id>/source` at the original head and
 * `refs/ork-handover/<id>/fenced` at the fence. Nothing is deleted.
 */

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const IDENTITY = { name: 'ork-handover', email: 'handover@ork.invalid' };

export interface FenceInput {
  home: string;
  /** The laptop checkout, or its Git common directory. */
  checkout: string;
  /** The capture directory the server imported: the retained source recovery copy. */
  capture: string;
  /** The service and graph the server verified the import as. */
  authority: ServerAuthority;
  /** The server's import ID: the handover ID. */
  handoverId: string;
  /** Git by absolute path. */
  git: string;
  branch?: string;
  /**
   * Called as each durable step completes, in order. An observer only: the
   * fence's behaviour never depends on it. The crash rehearsal stops the
   * process here (SIGKILL) to prove every boundary leaves a refusing,
   * resumable state.
   */
  onBoundary?: (point: FenceBoundary) => void;
}

/**
 * The fence's durable steps, in the order they land. The worktree manifest is
 * written **before** the data branch moves: builds that read the format from
 * the worktree file (the shipped a7ed88c build among them) refuse from that
 * moment, so no interruption leaves a worktree an older writer would commit
 * on top of a fenced branch.
 */
export const FENCE_BOUNDARIES = ['after-intent', 'after-objects', 'after-recovery-refs', 'after-worktree', 'after-branch', 'before-record'] as const;
export type FenceBoundary = (typeof FENCE_BOUNDARIES)[number];

/** What the fence hands the server: the facts activation checks, and nothing secret. */
export interface FenceRecord {
  ork: 'handover-fence';
  v: 1;
  handoverId: string;
  serviceId: string;
  graphId: string;
  manifestDigest: string;
  bundleSha256: string;
  sourceHead: string;
  fencedHead: string;
  /** The manifest the fenced head carries, exactly. */
  fencedManifest: string;
  recoveryRefs: { source: string; fenced: string };
  /** What the fence read back after writing: never inferred. */
  verified: { ref: 'server-authority'; worktree: 'server-authority' | 'absent' };
  fencedAt: string;
}

export function fenceRecordDigest(record: FenceRecord): string {
  return createHash('sha256').update(`${JSON.stringify(record)}`).digest('hex');
}

const refuse = (reason: string, message: string, code = ORK_HANDOVER_STATE, details: Record<string, unknown> = {}): OrkError =>
  Object.assign(new OrkError(`handover ${reason}: ${message}`, code), { reason, details });

/** The fence's manifest bytes: the same bytes the server's documented conversion writes. */
export function fenceManifestBytes(authority: ServerAuthority): string {
  return `${JSON.stringify(serverManifest(authority))}\n`;
}

function commonDirOf(checkout: string): string {
  let common = resolve(checkout);
  if (lstatSync(join(common, '.git'), { throwIfNoEntry: false })?.isDirectory()) common = join(common, '.git');
  common = realpathSync(common);
  if (!lstatSync(join(common, 'objects'), { throwIfNoEntry: false })?.isDirectory()) {
    throw new OrkError(`${checkout} is not a Git repository's common directory`, 'ORK_VALIDATION');
  }
  return common;
}

function dataWorktree(commonDir: string, dataRef: string): { worktree: string; admin: string } | null {
  const root = join(commonDir, 'worktrees');
  if (!existsSync(root)) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const admin = join(root, entry.name);
    let head = '';
    let gitdir = '';
    try {
      head = readFileSync(join(admin, 'HEAD'), 'utf8').trim();
      gitdir = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
    } catch {
      continue;
    }
    if (head === `ref: ${dataRef}` && gitdir !== '') return { worktree: dirname(gitdir), admin };
  }
  return null;
}

/** Hold the home's election lock and the repository lock, or refuse: stopped means stopped. */
function holdStopped(home: string, commonDir: string): { home: PermanentLock; repo: RepoLock } {
  const homeLock = acquirePermanentLock(homeLockPath(home), (path) =>
    refuse('writer-active', `the Ork daemon's election lock ${path} is held: stop the daemon (\`ork daemon stop\`) first`, ORK_HANDOVER_WRITER_ACTIVE),
  );
  try {
    if (existsSync(repoFencePath(commonDir))) {
      throw refuse('maintenance-fence', `a maintenance fence ${repoFencePath(commonDir)} is in place; finish or recover that migration first`);
    }
    try {
      return { home: homeLock, repo: acquireRepoLock(commonDir) };
    } catch (err) {
      if ((err as OrkError).code === ORK_REPO_OWNED_ELSEWHERE) {
        throw refuse('writer-active', 'a local Ork writer (or a Git child it left behind) holds the repository lock; stop and drain it first', ORK_HANDOVER_WRITER_ACTIVE);
      }
      throw err;
    }
  } catch (err) {
    homeLock.release();
    throw err;
  }
}

/** A private scratch repository reading the source's objects as an alternate. */
function scratchGit(gitPath: string, sourceObjects: string, objectFormat: 'sha1' | 'sha256') {
  const scratch = mkdtempSync(join(tmpdir(), 'ork-handover-'));
  const scratchHome = join(scratch, 'home');
  const template = join(scratch, 'template');
  const repo = join(scratch, 'repo');
  mkdirSync(scratchHome, { mode: 0o700 });
  mkdirSync(template, { mode: 0o700 });
  const run = (args: string[], input?: Buffer | string, cwd = repo): Promise<Buffer> =>
    new Promise((done, fail) => {
      const child = spawn(gitPath, [...enforcedConfig(IDENTITY), '-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', ...args], {
        cwd,
        env: { ...managedEnv({ git: gitPath, scratchHome, identity: IDENTITY, objectFormat }), GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjects, GIT_INDEX_FILE: join(scratch, 'index') },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.stderr.on('data', (c: Buffer) => err.push(c));
      child.on('error', fail);
      child.on('close', (code) =>
        code === 0 ? done(Buffer.concat(out)) : fail(new OrkError(`handover git ${args[0]} failed: ${Buffer.concat(err).toString('utf8').trim()}`, 'ORK_GIT')),
      );
      child.stdin.end(input ?? '');
    });
  return {
    scratch,
    repo,
    async init(): Promise<void> {
      await run(['init', '--quiet', `--template=${template}`, `--object-format=${objectFormat}`, '--bare', repo], undefined, scratch);
    },
    run,
    dispose(): void {
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** Copy the scratch repository's loose objects into the source's object store, as files; existing ones are left. */
function copyLooseObjects(scratchRepo: string, sourceObjects: string): string[] {
  const copied: string[] = [];
  const objects = join(scratchRepo, 'objects');
  for (const fan of readdirSync(objects)) {
    if (!/^[0-9a-f]{2}$/.test(fan)) continue;
    for (const name of readdirSync(join(objects, fan))) {
      const target = join(sourceObjects, fan, name);
      if (existsSync(target)) continue;
      mkdirSync(join(sourceObjects, fan), { recursive: true });
      const temp = join(sourceObjects, fan, `tmp_ork_handover_${process.pid}_${name}`);
      const bytes = readFileSync(join(objects, fan, name));
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o444);
      try {
        writeSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, target);
      fsyncDirectory(join(sourceObjects, fan));
      copied.push(`${fan}${name}`);
    }
  }
  return copied;
}

/**
 * Write one ref as a loose file under Git's lock-file convention,
 * compare-and-swap against what is there now (null: must not exist).
 */
function casRef(commonDir: string, name: string, expected: string | null, next: string): void {
  const path = join(commonDir, name);
  const current = readSourceRefs(commonDir).get(name) ?? null;
  if (current !== expected) {
    throw refuse('ref-moved', `${name} is ${current ?? 'absent'}, not ${expected ?? 'absent'}; nothing was written`, ORK_HANDOVER_STATE, { ref: name, current, expected });
  }
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    writeSync(fd, `${next}\n`);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    unlinkSync(lock);
    throw err;
  }
  closeSync(fd);
  renameSync(lock, path);
  fsyncDirectory(dirname(path));
}

/** Replace one worktree file atomically with exact bytes. */
function replaceFile(path: string, bytes: Buffer | string): void {
  const temp = `${path}.ork-handover-${process.pid}`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
  try {
    writeSync(fd, typeof bytes === 'string' ? Buffer.from(bytes) : bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  fsyncDirectory(dirname(path));
}

const recoveryRefsFor = (handoverId: string) => ({
  source: `refs/ork-handover/${handoverId}/source`,
  fenced: `refs/ork-handover/${handoverId}/fenced`,
});

/**
 * Fence the laptop's former active copy. Idempotent: a fence already in
 * place for this handover is verified and returned; an interrupted one is
 * finished only if what is on disk is exactly its recorded intent.
 */
export async function fenceSource(input: FenceInput): Promise<FenceRecord> {
  if (!isAbsolute(input.git)) throw new OrkError('name the git executable by absolute path', 'ORK_VALIDATION');
  const branch = input.branch ?? DATA_BRANCH;
  const dataRef = `refs/heads/${branch}`;
  const commonDir = commonDirOf(input.checkout);
  const checkout = realpathSync(input.checkout);
  const capture = readCapture(resolve(input.capture));
  const bundleBytes = readFileSync(capture.bundlePath);
  const bundleSha = createHash('sha256').update(bundleBytes).digest('hex');
  if (bundleSha !== capture.manifest.bundle.sha256) {
    throw refuse('recovery-copy', 'the capture bundle no longer hashes as its manifest records; the source recovery copy is not intact');
  }
  const sourceHead = capture.manifest.source.head;
  if (capture.manifest.source.branch !== branch) throw refuse('branch', `the capture is of ${capture.manifest.source.branch}, not ${branch}`);
  const dir = handoverDir(input.home, input.handoverId);
  const existing = readHandoverRecord(input.home, input.handoverId);
  if (existing !== null) {
    if (existing.phase === 'resumed-original' || existing.phase === 'resuming-original') {
      throw refuse('ended', `handover ${input.handoverId} resumed the original authority; it is not fenced again`);
    }
    if (existing.serviceId !== input.authority.serviceId || existing.graphId !== input.authority.graphId || existing.capture.manifestDigest !== capture.digest) {
      throw refuse('mismatch', `handover ${input.handoverId} was recorded for another service, graph or capture`);
    }
  }
  // Another attempt after an abandoned one: every earlier handover of this
  // repository must have resumed the original authority completely — branch,
  // routing, desktop mode and retirement — before a new fence is made.
  const earlier = listHandoverRecords(input.home).filter((r) => r.handoverId !== input.handoverId && r.commonDir === commonDir && !resumeComplete(r));
  if (earlier.length > 0) {
    throw refuse(
      'earlier-handover',
      `handover ${earlier[0]!.handoverId} of this repository is ${earlier[0]!.phase}: another attempt fences only after an earlier one resumed the original authority completely (\`ork handover resume-original\`)`,
      ORK_HANDOVER_STATE,
      { handoverId: earlier[0]!.handoverId, phase: earlier[0]!.phase },
    );
  }

  const locks = holdStopped(input.home, commonDir);
  const objectFormat: 'sha1' | 'sha256' = sourceHead.length === 64 ? 'sha256' : 'sha1';
  const git = scratchGit(input.git, join(commonDir, 'objects'), objectFormat);
  try {
    const found = dataWorktree(commonDir, dataRef);
    const busy = [join(commonDir, 'packed-refs.lock'), join(commonDir, `${dataRef}.lock`), ...(found === null ? [] : [join(found.admin, 'index.lock')])].filter((f) =>
      existsSync(f),
    );
    if (busy.length > 0) throw refuse('git-in-progress', 'a Git operation on the data branch is in progress or was interrupted', ORK_HANDOVER_STATE, { locks: busy });

    await git.init();
    const sourceManifest = await git.run(['cat-file', 'blob', `${sourceHead}:manifest.json`]);
    const bytes = fenceManifestBytes(input.authority);
    const blob = (await git.run(['hash-object', '-w', '--stdin'], bytes)).toString('utf8').trim();
    await git.run(['read-tree', sourceHead]);
    await git.run(['update-index', '--add', '--cacheinfo', `100644,${blob},manifest.json`]);
    const tree = (await git.run(['write-tree'])).toString('utf8').trim();
    const message =
      'ork handover: fence the former local authority (format 3 -> 4)\n\n' +
      'Restamps manifest.json as the format-4 server-authority graph the Ork API service verified.\n' +
      'Local entrypoints refuse this branch from here on; it is kept as the recovery copy.\n\n' +
      `Ork-Handover: ${input.handoverId}\nOrk-Service: ${input.authority.serviceId}\nOrk-Graph: ${input.authority.graphId}\nOrk-Source-Head: ${sourceHead}\n`;
    const recoveryRefs = recoveryRefsFor(input.handoverId);
    const refsNow = readSourceRefs(commonDir);
    const head = refsNow.get(dataRef) ?? null;

    const original = sourceManifest.toString('utf8');
    const plan = async (): Promise<string> => {
      let format: unknown;
      try {
        format = (JSON.parse(original) as { format?: unknown }).format;
      } catch {
        format = undefined;
      }
      if (format !== MANIFEST_FORMAT) throw refuse('source-format', `the captured head's manifest is format ${JSON.stringify(format)}, not ${MANIFEST_FORMAT}`);
      const planned = (await git.run(['commit-tree', tree, '-p', sourceHead], message)).toString('utf8').trim();
      if (!OID.test(planned)) throw new OrkError('the fence commit has no object ID', 'ORK_GIT');
      // Intent first: what the fence will move, durable before anything moves.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeDurableDocument(join(dir, 'source-manifest.json'), original, 0o600);
      writeHandoverRecord(input.home, {
        ork: 'handover',
        v: 1,
        handoverId: input.handoverId,
        serviceId: input.authority.serviceId,
        graphId: input.authority.graphId,
        checkout,
        commonDir,
        branch,
        capture: { dir: resolve(input.capture), manifestDigest: capture.digest, bundleSha256: bundleSha },
        phase: 'fencing',
        fence: { sourceHead, fencedHead: planned, recoveryRefs, sourceManifestFile: 'source-manifest.json', worktree: found?.worktree ?? null, fencedAt: null },
        routing: existing?.routing ?? null,
        conversion: existing?.conversion ?? null,
        resumedOriginal: null,
        updatedAt: '',
      });
      input.onBoundary?.('after-intent');
      return planned;
    };

    let fencedHead: string;
    if (existing?.fence !== null && existing?.fence !== undefined) {
      // Interrupted or repeated: what was planned is the only thing finished.
      fencedHead = existing.fence.fencedHead;
      if (head !== sourceHead && head !== fencedHead) {
        throw refuse('source-moved', `${dataRef} is ${head ?? 'absent'}: neither the captured head nor this handover's fence`, ORK_HANDOVER_STATE, { head, sourceHead, fencedHead });
      }
      const present = await git.run(['cat-file', '-e', `${fencedHead}^{commit}`]).then(
        () => true,
        () => false,
      );
      if (!present) {
        // The plan never reached the source's object store, so nothing can name it: plan again.
        if (head !== sourceHead) throw refuse('fence-commit', `${dataRef} names a fence commit the repository does not hold`);
        fencedHead = await plan();
      }
    } else {
      if (head !== sourceHead) {
        throw refuse('source-moved', `${dataRef} is ${head ?? 'absent'}, not the captured ${sourceHead}; capture again — the server's import does not describe this history`, ORK_HANDOVER_STATE, {
          head,
          sourceHead,
        });
      }
      fencedHead = await plan();
    }

    // The objects, then the provenance refs, then the worktree manifest, then the data branch.
    const check = (await git.run(['cat-file', 'blob', `${fencedHead}:manifest.json`]).catch(() => null))?.toString('utf8');
    if (check !== undefined && check !== null && check !== bytes) throw refuse('fence-commit', 'the planned fence commit does not carry the documented manifest');
    // The worktree manifest is either the captured bytes or, after an
    // interruption, already the fence's; anything else is a change nobody
    // captured, and the fence will not write over it.
    if (found !== null) {
      const now = readFileSync(join(found.worktree, 'manifest.json'), 'utf8');
      if (now !== original && now !== bytes) throw refuse('worktree-changed', 'the data worktree manifest is neither the captured one nor the fence; left as it is');
    }
    copyLooseObjects(git.repo, join(commonDir, 'objects'));
    input.onBoundary?.('after-objects');
    const refs = readSourceRefs(commonDir);
    if (refs.get(recoveryRefs.source) === undefined) casRef(commonDir, recoveryRefs.source, null, sourceHead);
    else if (refs.get(recoveryRefs.source) !== sourceHead) throw refuse('recovery-ref', `${recoveryRefs.source} names another commit`);
    if (refs.get(recoveryRefs.fenced) === undefined) casRef(commonDir, recoveryRefs.fenced, null, fencedHead);
    else if (refs.get(recoveryRefs.fenced) !== fencedHead) throw refuse('recovery-ref', `${recoveryRefs.fenced} names another commit`);
    input.onBoundary?.('after-recovery-refs');
    // The worktree first: from here a build that reads the worktree's format refuses the checkout,
    // so no interruption leaves a fenced branch beneath a worktree an older writer would commit on.
    if (found !== null) replaceFile(join(found.worktree, 'manifest.json'), bytes);
    input.onBoundary?.('after-worktree');
    if (readSourceRefs(commonDir).get(dataRef) === sourceHead) casRef(commonDir, dataRef, sourceHead, fencedHead);
    input.onBoundary?.('after-branch');

    // Read back — never inferred from the writes having returned.
    const after = readSourceRefs(commonDir).get(dataRef);
    if (after !== fencedHead) throw refuse('verify', `${dataRef} reads ${after ?? 'absent'} after the fence`);
    const committed = (await git.run(['cat-file', 'blob', `${after}:manifest.json`])).toString('utf8');
    if (committed !== bytes || !requiresServerAuthority(JSON.parse(committed))) throw refuse('verify', 'the fenced head does not carry the server-authority manifest');
    const parents = (await git.run(['rev-list', '--parents', '-n1', after])).toString('utf8').trim().split(' ');
    if (parents.length !== 2 || parents[1] !== sourceHead) throw refuse('verify', 'the fence is not one commit on the captured head');
    const changed = (await git.run(['diff-tree', '--no-commit-id', '--name-only', '-r', sourceHead, after])).toString('utf8').trim();
    if (changed !== 'manifest.json') throw refuse('verify', `the fence changed ${changed || 'nothing'}, not only manifest.json`);
    if (found !== null && readFileSync(join(found.worktree, 'manifest.json'), 'utf8') !== bytes) throw refuse('verify', 'the data worktree manifest is not the fence');

    input.onBoundary?.('before-record');
    const fencedAt = new Date().toISOString();
    const current = readHandoverRecord(input.home, input.handoverId)!;
    if (current.phase === 'fencing') {
      writeHandoverRecord(input.home, { ...current, phase: 'fenced', fence: { ...current.fence!, fencedAt } });
    }
    const final = readHandoverRecord(input.home, input.handoverId)!;
    const record: FenceRecord = {
      ork: 'handover-fence',
      v: 1,
      handoverId: input.handoverId,
      serviceId: input.authority.serviceId,
      graphId: input.authority.graphId,
      manifestDigest: capture.digest,
      bundleSha256: bundleSha,
      sourceHead,
      fencedHead,
      fencedManifest: bytes,
      recoveryRefs,
      verified: { ref: 'server-authority', worktree: found === null ? 'absent' : 'server-authority' },
      fencedAt: final.fence?.fencedAt ?? fencedAt,
    };
    writeDurableDocument(join(dir, 'fence.json'), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    git.dispose();
    locks.repo.release();
    locks.home.release();
  }
}

/** The proof the server gives that it abandoned an import without ever activating it. */
export interface AbandonProof {
  ork: 'handover-abandon';
  v: 1;
  serviceId: string;
  graphId: string;
  importId: string;
  lifecycle: string;
  activatedAt: null;
  abandonedAt: string;
}

export function readAbandonProof(value: unknown): AbandonProof {
  const v = value as Partial<AbandonProof> | null;
  if (
    v === null ||
    typeof v !== 'object' ||
    v.ork !== 'handover-abandon' ||
    v.v !== 1 ||
    typeof v.serviceId !== 'string' ||
    typeof v.graphId !== 'string' ||
    typeof v.importId !== 'string' ||
    typeof v.lifecycle !== 'string' ||
    v.activatedAt !== null ||
    typeof v.abandonedAt !== 'string'
  ) {
    throw new OrkError('that is not the server\'s abandon record (`ork admin graphs abandon-import`)', 'ORK_VALIDATION');
  }
  if (v.lifecycle === 'active') throw new OrkError('the server says this graph is active; the original authority is never resumed', 'ORK_HANDOVER_ACTIVE');
  return v as AbandonProof;
}

/**
 * Pre-handover recovery: put the laptop's data branch back to exactly the
 * captured head, only with the server's proof that it abandoned this import
 * and never activated it. The fence commit stays reachable from its
 * provenance ref; the worktree's manifest is restored byte for byte. The
 * caller lifts routing, desktop mode and retirement around this.
 */
export async function unfenceSource(input: { home: string; handoverId: string; proof: AbandonProof }): Promise<HandoverRecord> {
  const record = readHandoverRecord(input.home, input.handoverId);
  if (record === null) throw refuse('unknown', `no handover ${input.handoverId} is recorded in this home`);
  if (input.proof.importId !== record.handoverId || input.proof.graphId !== record.graphId || input.proof.serviceId !== record.serviceId) {
    throw refuse('proof-mismatch', 'the abandon record names another service, graph or import');
  }
  if (record.phase === 'resumed-original') return record;
  const fence = record.fence;
  const locks = holdStopped(input.home, record.commonDir);
  try {
    const dataRef = `refs/heads/${record.branch}`;
    if (fence !== null) {
      const head = readSourceRefs(record.commonDir).get(dataRef) ?? null;
      // The branch back first, the worktree last: until the worktree is the
      // original again every opener still refuses, so an interruption here
      // leaves nothing writable and a rerun finishes.
      if (head === fence.fencedHead) casRef(record.commonDir, dataRef, fence.fencedHead, fence.sourceHead);
      else if (head !== fence.sourceHead) {
        throw refuse('source-moved', `${dataRef} is ${head ?? 'absent'}: neither the fence nor the captured head; left as it is`);
      }
      if (fence.worktree !== null && existsSync(fence.worktree)) {
        const original = readFileSync(join(handoverDir(input.home, input.handoverId), fence.sourceManifestFile));
        replaceFile(join(fence.worktree, 'manifest.json'), original);
      }
    }
    return writeHandoverRecord(input.home, {
      ...record,
      phase: 'resumed-original',
      resumedOriginal: { at: new Date().toISOString(), abandonedAt: input.proof.abandonedAt },
    });
  } finally {
    locks.repo.release();
    locks.home.release();
  }
}
