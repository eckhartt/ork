import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ORK_GIT_REFUSED, checkpointArgs, constrainArgs, type CheckpointRequest } from '../src/supervised.js';

/**
 * The recovery checkpoint worker's supervised Git surface (ticket
 * `01M44WRQ7V`, specification `01M44SZ5ZZ` §9, §11): a closed set of fixed
 * invocations built from validated values. Create-only local pins, the
 * graph's own owner-only checkpoint files, immutable checkpoint refs and a
 * `refs/heads/` recovery branch on the configured remote — never a caller
 * URL, path, refspec, force, deletion or wildcard.
 */

const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const box = mkdtempSync(join(tmpdir(), 'ork-cp-args-'));
afterAll(() => rmSync(box, { recursive: true, force: true }));
const graphRoot = join(box, 'graph');
mkdirSync(join(graphRoot, 'checkpoints'), { recursive: true, mode: 0o700 });
const CP = '01M47000000000000000000000';
const GRAPH = '01M47111111111111111111111';
const REV = 'a'.repeat(40);
const exportFile = join(graphRoot, 'checkpoints', `${CP}.export.json`);
writeFileSync(exportFile, '{}\n');
chmodSync(exportFile, 0o600);
chmodSync(join(graphRoot, 'checkpoints'), 0o700);
const root = join(box, 'remotes');
mkdirSync(join(root, '1002.git'), { recursive: true });
const target = { transport: { scheme: 'file' as const, root }, repository: '1002.git' };
const GRAPH_REF = `refs/ork-recovery/checkpoints/${CP}/${GRAPH}/graph`;

const args = (request: unknown) => checkpointArgs(request as CheckpointRequest, graphRoot, IDENTITY);
const refused = (request: unknown) => {
  expect(() => args(request)).toThrow(expect.objectContaining({ code: ORK_GIT_REFUSED }));
};
/** The invocation's own words, after the enforced configuration. */
const words = (a: string[]) => a.slice(a.findIndex((w, i) => w !== '-c' && a[i - 1] !== '-c'));

describe('checkpointArgs', () => {
  it('pins create-only under the checkpoint prefix: update-ref against the all-zero old value', () => {
    const [step] = args({ kind: 'pin', checkpointId: CP, name: 'graph', revision: REV });
    expect(words(step!.args)).toEqual(['update-ref', '--no-deref', `refs/ork-recovery/checkpoints/${CP}/graph`, REV, '0'.repeat(40)]);
    refused({ kind: 'pin', checkpointId: CP, name: 'heads/main', revision: REV });
    refused({ kind: 'pin', checkpointId: '../x', name: 'graph', revision: REV });
    refused({ kind: 'pin', checkpointId: CP, name: 'graph', revision: 'HEAD' });
  });

  it('stores only the graph\'s own owner-only checkpoint files', () => {
    const [step] = args({ kind: 'store-file', file: exportFile });
    expect(words(step!.args)).toEqual(['hash-object', '-w', '--no-filters', '-t', 'blob', '--', exportFile]);
    refused({ kind: 'store-file', file: join(graphRoot, 'repo', 'config') });
    refused({ kind: 'store-file', file: `${graphRoot}/checkpoints/../checkpoints/${CP}.export.json` });
    refused({ kind: 'store-file', file: join(graphRoot, 'checkpoints', 'notes.json') });
    const wide = join(graphRoot, 'checkpoints', '01M47222222222222222222222.export.json');
    writeFileSync(wide, '{}');
    chmodSync(wide, 0o644);
    refused({ kind: 'store-file', file: wide });
    const link = join(graphRoot, 'checkpoints', '01M47333333333333333333333.manifest.json');
    symlinkSync('/etc/passwd', link);
    refused({ kind: 'store-file', file: link });
  });

  it('commits only export.json and manifest.json blobs, through a private index, with a fixed date', () => {
    const steps = args({ kind: 'commit', checkpointId: CP, entries: [{ name: 'export.json', blob: REV }], parent: 'b'.repeat(40), message: 'm', date: '2026-10-06T00:00:00.000Z' });
    expect(steps.map((s) => words(s.args)[0])).toEqual(['read-tree', 'update-index', 'write-tree', 'commit-tree']);
    expect(steps[0]!.env.GIT_INDEX_FILE).toBe(join(graphRoot, 'checkpoints', `${CP}.index`));
    expect(steps[3]!.env).toEqual({ GIT_AUTHOR_DATE: '2026-10-06T00:00:00.000Z', GIT_COMMITTER_DATE: '2026-10-06T00:00:00.000Z' });
    refused({ kind: 'commit', checkpointId: CP, entries: [{ name: '../x', blob: REV }], message: 'm', date: '2026-10-06T00:00:00Z' });
    refused({ kind: 'commit', checkpointId: CP, entries: [], message: 'm', date: '2026-10-06T00:00:00Z' });
    refused({ kind: 'commit', checkpointId: CP, entries: [{ name: 'export.json', blob: REV }], message: 'm', date: 'yesterday' });
  });

  it('reaches only the configured remote, with checkpoint refs and a refs/heads/ branch: leased atomic push, no force or deletion', () => {
    const PREV = 'b'.repeat(40);
    const steps = args({
      kind: 'push',
      target,
      updates: [
        { revision: REV, ref: GRAPH_REF, expect: null },
        { revision: REV, ref: 'refs/heads/ork-recovery', expect: PREV },
      ],
    });
    // The branch update is first proven a fast-forward of its expected commit, locally; the immutable ref needs no such guard.
    expect(steps).toHaveLength(2);
    expect(words(steps[0]!.args)).toEqual(['merge-base', '--is-ancestor', PREV, REV]);
    expect(steps[0]).toMatchObject({ remote: false, guard: expect.any(String) });
    const push = steps[1];
    expect(push!.guard).toBeUndefined();
    const w = words(push!.args);
    expect(w.slice(0, 1)).toEqual(['push']);
    expect(w).toContain('--atomic');
    // Built here per validated ref: create-only (expect absent) and compare-and-swap (expect the observed commit).
    expect(w.filter((a) => a.startsWith('--force'))).toEqual([`--force-with-lease=${GRAPH_REF}:`, `--force-with-lease=refs/heads/ork-recovery:${PREV}`]);
    expect(w.slice(-3)).toEqual([`file://${join(root, '1002.git')}`, `${REV}:${GRAPH_REF}`, `${REV}:refs/heads/ork-recovery`]);
    expect(w.join(' ')).not.toMatch(/--force(?!-with-lease=)|--mirror|--delete|\+/);
    for (const ref of [`+${GRAPH_REF}`, 'refs/tags/v1', 'refs/heads/*', `refs/ork-recovery/checkpoints/${CP}/${GRAPH}/other`, ':refs/heads/x', 'refs/heads/a..b']) {
      refused({ kind: 'push', target, updates: [{ revision: REV, ref, expect: null }] });
    }
    // A lease's expected value is absent or one full object ID — never an option, a ref name or text.
    for (const expectValue of ['', 'HEAD', 'main', `${PREV} --force`, 'b'.repeat(39)]) {
      refused({ kind: 'push', target, updates: [{ revision: REV, ref: GRAPH_REF, expect: expectValue }] });
    }
    refused({ kind: 'push', target, updates: [{ revision: REV, ref: GRAPH_REF }] });
    refused({ kind: 'push', target, updates: [{ revision: REV, ref: GRAPH_REF, expect: null }, { revision: REV, ref: GRAPH_REF, expect: null }] });
    refused({ kind: 'push', target, updates: [{ revision: '', ref: GRAPH_REF, expect: null }] });
    refused({ kind: 'push', target: { ...target, repository: '../1002.git' }, updates: [{ revision: REV, ref: GRAPH_REF, expect: null }] });
    refused({ kind: 'push', target: { transport: { scheme: 'ssh', host: 'x' }, repository: 'a/b' }, updates: [{ revision: REV, ref: GRAPH_REF, expect: null }] });
    // A branch created (expected absent) and immutable refs carry no ancestry guard: there is nothing to rewind.
    expect(args({ kind: 'push', target, updates: [{ revision: REV, ref: 'refs/heads/ork-recovery', expect: null }] }).filter((x) => x.guard !== undefined)).toEqual([]);
    const [inspect] = args({ kind: 'inspect', target, refs: [GRAPH_REF] });
    expect(words(inspect!.args).slice(0, 2)).toEqual(['ls-remote', '--refs']);
    refused({ kind: 'inspect', target, refs: ['refs/*'] });
  });

  it('hands an https credential to the child only through its environment', () => {
    const [push] = args({
      kind: 'push',
      target: { transport: { scheme: 'https', host: 'github.com' }, repository: 'acme/plans-recovery' },
      updates: [{ revision: REV, ref: GRAPH_REF, expect: null }],
      credential: { username: 'x-access-token', secret: 'fixture-secret-value' },
    });
    expect(push!.args.join(' ')).not.toContain('fixture-secret-value');
    expect(push!.args).toContain('https://github.com/acme/plans-recovery.git');
    expect(push!.env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(Buffer.from(push!.env.GIT_CONFIG_VALUE_0!.replace('Authorization: Basic ', ''), 'base64').toString()).toBe('x-access-token:fixture-secret-value');
  });

  it('is unreachable through the ordinary constrained spawn: its verbs are not on the store allowlist', () => {
    const scope = { cwds: [box], paths: [box] };
    for (const verb of [['update-ref', 'refs/x', REV], ['hash-object', '-w', exportFile], ['push', 'origin', 'x'], ['commit-tree', REV], ['ls-remote', 'origin']]) {
      expect(() => constrainArgs(verb, box, scope, IDENTITY)).toThrow(expect.objectContaining({ code: ORK_GIT_REFUSED }));
    }
  });

  it('refuses unknown requests', () => {
    refused({ kind: 'fetch', target });
    refused(null);
  });
});
