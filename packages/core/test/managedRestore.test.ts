import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ORK_GIT_REFUSED, RESTORE_BRANCH_REF, constrainArgs, restoreArgs, restoreRef, type RestoreRequest } from '../src/supervised.js';

/**
 * The administrator restore procedure's supervised Git surface (ticket
 * `01M44WRRXV`, specification `01M44SZ5ZZ` §9, §11): fetch exactly one
 * checkpoint's three immutable refs, or the configured recovery branch, into
 * fixed local restore refs, from the trusted transport only; read only a
 * checkpoint commit's two fixed files. Never a caller URL, path, refspec,
 * `+`, wildcard, tag, submodule or FETCH_HEAD — and none of it reachable
 * through the generic allowlist.
 */

const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const box = mkdtempSync(join(tmpdir(), 'ork-restore-args-'));
afterAll(() => rmSync(box, { recursive: true, force: true }));
const root = join(box, 'remotes');
mkdirSync(join(root, '1002.git'), { recursive: true });
const target = { transport: { scheme: 'file' as const, root }, repository: '1002.git' };
const CP = '01M47000000000000000000000';
const GRAPH = '01M47111111111111111111111';
const REV = 'b'.repeat(40);

const args = (request: unknown) => restoreArgs(request as RestoreRequest, IDENTITY);
const refused = (request: unknown) => expect(() => args(request)).toThrow(expect.objectContaining({ code: ORK_GIT_REFUSED }));
/** The invocation's own words, after every `-c` pair. */
const words = (a: string[]) => a.slice(a.findIndex((w, i) => w !== '-c' && a[i - 1] !== '-c'));

describe('restoreArgs', () => {
  it('fetches exactly one checkpoint\'s three immutable refs into create-only restore refs, checking every object', () => {
    const step = args({ kind: 'fetch', target, checkpointId: CP, graphId: GRAPH });
    expect(step.remote).toBe(true);
    const base = `refs/ork-recovery/checkpoints/${CP}/${GRAPH}`;
    expect(words(step.args)).toEqual([
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--no-auto-maintenance',
      '--no-auto-gc',
      '--refmap=',
      `file://${join(root, '1002.git')}`,
      `${base}/graph:${restoreRef(CP, 'graph')}`,
      `${base}/export:${restoreRef(CP, 'export')}`,
      `${base}/manifest:${restoreRef(CP, 'manifest')}`,
    ]);
    expect(step.args.join(' ')).toContain('fetch.fsckObjects=true');
    expect(step.args.join(' ')).toContain('protocol.file.allow=always');
    expect(step.args.some((a) => a.startsWith('+') || a.includes('*'))).toBe(false);
    refused({ kind: 'fetch', target, checkpointId: '../x', graphId: GRAPH });
    refused({ kind: 'fetch', target, checkpointId: CP, graphId: 'refs/heads/main' });
    refused({ kind: 'fetch', target: { ...target, repository: '../elsewhere' }, checkpointId: CP, graphId: GRAPH });
    refused({ kind: 'fetch', target: { transport: { scheme: 'ssh', host: 'github.com' }, repository: 'a/b' }, checkpointId: CP, graphId: GRAPH });
  });

  it('fetches only a configured refs/heads/ recovery branch, into one fixed ref; the credential stays in the environment', () => {
    const step = args({
      kind: 'fetch-branch',
      target: { transport: { scheme: 'https', host: 'github.com' }, repository: 'acme/plans-recovery' },
      ref: 'refs/heads/ork-recovery',
      credential: { username: 'x-access-token', secret: 'fixture-secret' },
    });
    expect(words(step.args).slice(-2)).toEqual(['https://github.com/acme/plans-recovery.git', `refs/heads/ork-recovery:${RESTORE_BRANCH_REF}`]);
    expect(step.args.join(' ')).not.toContain('fixture-secret');
    expect(JSON.stringify(step.env)).toContain('extraHeader');
    for (const ref of ['+refs/heads/ork-recovery', 'refs/heads/*', 'refs/tags/v1', 'refs/heads/a:refs/heads/b', 'ork-recovery']) {
      refused({ kind: 'fetch-branch', target, ref });
    }
  });

  it('reads only export.json or manifest.json at a full commit ID, and lists only its own refs', () => {
    expect(words(args({ kind: 'blob', revision: REV, name: 'export.json' }).args)).toEqual(['cat-file', 'blob', `${REV}:export.json`]);
    refused({ kind: 'blob', revision: 'HEAD', name: 'export.json' });
    refused({ kind: 'blob', revision: REV, name: '../config' });
    expect(words(args({ kind: 'local-refs', checkpointId: CP }).args)).toEqual(['for-each-ref', '--format=%(refname) %(objectname)', `refs/ork/restore/${CP}/`]);
    expect(words(args({ kind: 'local-branch' }).args)).toEqual(['rev-parse', '--verify', '--quiet', RESTORE_BRANCH_REF]);
    refused({ kind: 'clone' });
  });

  it('the generic allowlist still refuses every transport verb and ref listing', () => {
    const scope = { cwds: [box], paths: [] };
    for (const verb of [['fetch', 'origin'], ['fetch', `file://${root}/1002.git`], ['for-each-ref']]) {
      expect(() => constrainArgs(verb, box, scope, IDENTITY)).toThrow(expect.objectContaining({ code: ORK_GIT_REFUSED }));
    }
  });
});
