import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ORK_GIT_REFUSED, constrainArgs, publicationArgs, type PublicationRequest } from '../src/supervised.js';

/**
 * Publication's own narrow supervised Git surface (ticket `01M44WRHC2`,
 * specification `01M44SZ5ZZ` §9, §11; managed-Git handoff `651ab8f`).
 *
 * The generic managed allowlist is unchanged — it still refuses every
 * transport verb — and publication builds its two invocations itself from a
 * trusted, validated target: no caller URL, path, remote name or refspec,
 * no force/mirror/delete/`+`, and a credential that reaches the child only
 * through its environment. These are pure checks of what would run; the API
 * suite runs the same capability through the real native runner against
 * disposable bare remotes.
 */

const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const box = mkdtempSync(join(tmpdir(), 'ork-pubargs-'));
afterAll(() => rmSync(box, { recursive: true, force: true }));
const root = join(box, 'remotes');
mkdirSync(join(root, '1001.git'), { recursive: true });
const SHA = 'a'.repeat(40);
const SECRET = 'ghs_fixtureOnlyNotARealToken0123456789';
const https = { scheme: 'https' as const, host: 'github.com' };
const file = { scheme: 'file' as const, root };

const refused = (request: unknown): string => {
  try {
    publicationArgs(request as PublicationRequest, IDENTITY);
  } catch (err) {
    expect((err as { code?: string }).code).toBe(ORK_GIT_REFUSED);
    return (err as Error).message;
  }
  throw new Error(`not refused: ${JSON.stringify(request)}`);
};

describe('publication invocations', () => {
  it('inspect is ls-remote of exactly the configured ref; push is one full commit onto it, never forced', () => {
    const inspect = publicationArgs({ kind: 'inspect', target: { transport: https, repository: 'acme/plans', ref: 'refs/heads/ork-graph' } }, IDENTITY);
    expect(inspect.url).toBe('https://github.com/acme/plans.git');
    expect(inspect.args.slice(-4)).toEqual(['ls-remote', '--refs', 'https://github.com/acme/plans.git', 'refs/heads/ork-graph']);
    const push = publicationArgs({ kind: 'push', target: { transport: https, repository: 'acme/plans', ref: 'refs/heads/ork-graph' }, revision: SHA }, IDENTITY);
    expect(push.args.slice(push.args.indexOf('push'))).toEqual([
      'push',
      '--porcelain',
      '--no-verify',
      '--no-follow-tags',
      '--recurse-submodules=no',
      '--no-signed',
      'https://github.com/acme/plans.git',
      `${SHA}:refs/heads/ork-graph`,
    ]);
    for (const args of [inspect.args, push.args]) {
      const joined = args.join(' ');
      expect(joined).not.toMatch(/--force|--mirror|--delete|--all|--tags|--prune|\+[0-9a-f]|\brefs\/heads\/\*|fetch|pull|rebase/);
      // Every other transport stays refused; only https is allowed, and nothing redirects it elsewhere.
      expect(args).toContain('protocol.allow=never');
      expect(args).toContain('protocol.https.allow=always');
      expect(args).not.toContain('protocol.file.allow=always');
      expect(args).toContain('http.followRedirects=false');
      expect(args).toContain('transfer.credentialsInUrl=die');
      expect(args).toContain('core.hooksPath=/dev/null');
      expect(args).toContain('credential.helper=');
    }
  });

  it('a credential reaches the child only through its environment, scoped to the configured host', () => {
    const { args, env, url } = publicationArgs(
      { kind: 'push', target: { transport: https, repository: 'acme/plans', ref: 'refs/heads/ork-graph' }, revision: SHA, credential: { username: 'x-access-token', secret: SECRET } },
      IDENTITY,
    );
    expect(args.join('\0')).not.toContain(SECRET);
    expect(args.join('\0')).not.toContain(Buffer.from(`x-access-token:${SECRET}`).toString('base64'));
    expect(url).not.toContain(SECRET);
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${SECRET}`).toString('base64')}`,
    });
    // A file fixture remote never receives the header at all.
    const fixture = publicationArgs({ kind: 'inspect', target: { transport: file, repository: '1001.git', ref: 'refs/heads/g' }, credential: { username: 'x', secret: SECRET } }, IDENTITY);
    expect(fixture.env).toEqual({});
    expect(fixture.url).toBe(`file://${join(root, '1001.git')}`);
    expect(fixture.args).toContain('protocol.file.allow=always');
    expect(fixture.args).not.toContain('protocol.https.allow=always');
  });

  it('refuses anything a caller could use to choose a remote, ref, refspec, scheme or credential channel', () => {
    const target = { transport: https, repository: 'acme/plans', ref: 'refs/heads/ork-graph' };
    for (const ref of ['+refs/heads/x', 'refs/heads/x:refs/heads/y', 'refs/heads/*', 'refs/tags/v1', 'HEAD', 'main', 'refs/heads/../x', 'refs/heads/x.lock', ':refs/heads/x', 'refs/heads/-x']) {
      refused({ kind: 'push', target: { ...target, ref }, revision: SHA });
    }
    for (const repository of ['https://evil.example/x.git', 'acme/plans/extra', '../plans', 'acme', 'acme/..', '-acme/plans', 'acme/pl ans', 'acme@evil/plans']) {
      refused({ kind: 'inspect', target: { ...target, repository } });
    }
    for (const transport of [
      { scheme: 'ssh', host: 'github.com' },
      { scheme: 'http', host: 'github.com' },
      { scheme: 'ext', host: 'github.com' },
      { scheme: 'https', host: 'user:pw@github.com' },
      { scheme: 'https', host: 'github.com:8443' },
      { scheme: 'https', host: 'github.com/evil' },
      { scheme: 'https', host: 'localhost' },
      { scheme: 'file', root: 'relative/root' },
      { scheme: 'file', root: '/tmp/../etc' },
      { scheme: 'file', root: '/with space' },
    ]) {
      refused({ kind: 'inspect', target: { ...target, transport } });
    }
    for (const revision of ['HEAD', 'abc123', `+${SHA}`, `${SHA}:refs/heads/main`, '', `${'A'.repeat(40)}`]) {
      refused({ kind: 'push', target, revision });
    }
    refused({ kind: 'push', target, revision: SHA, credential: { username: 'x', secret: 'has space' } });
    refused({ kind: 'push', target, revision: SHA, credential: { username: 'x\nInjected: 1', secret: 's' } });
    refused({ kind: 'delete', target });
    refused({ kind: 'push', target: { transport: file, repository: '../1001.git', ref: 'refs/heads/g' }, revision: SHA });
    refused({ kind: 'inspect', target: { transport: file, repository: 'absent.git', ref: 'refs/heads/g' } });
  });

  it('refuses a fixture repository reached through a symbolic link', () => {
    symlinkSync(join(root, '1001.git'), join(root, 'link.git'));
    refused({ kind: 'inspect', target: { transport: file, repository: 'link.git', ref: 'refs/heads/g' } });
  });

  it('leaves the generic managed allowlist closed to every transport verb', () => {
    const repo = join(box, 'repo');
    const scope = { cwds: [repo], paths: [] };
    for (const args of [
      ['push', 'origin', 'HEAD'],
      ['push', '--force', 'https://github.com/acme/plans.git'],
      ['ls-remote', 'https://github.com/acme/plans.git'],
      ['fetch', 'origin'],
      ['pull', '--rebase'],
      ['remote', 'add', 'x', 'https://evil.example'],
      ['clone', 'https://github.com/acme/plans.git'],
      ['-c', 'protocol.https.allow=always', 'push', 'x'],
    ]) {
      expect(() => constrainArgs(args, repo, scope, IDENTITY), args.join(' ')).toThrow(expect.objectContaining({ code: ORK_GIT_REFUSED }));
    }
  });
});
