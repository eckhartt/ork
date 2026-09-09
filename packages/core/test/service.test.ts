import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DAEMON_SOCKET_FILE,
  SERVICE_FILE,
  SERVICE_LOCK_FILE,
  canonicalHome,
  daemonLogPath,
  homeLockPath,
  homeOf,
  homeSocketPath,
  orkHomeFrom,
  parseServiceDiagnostics,
  processStartedAt,
  readServiceDiagnostics,
  serviceFilePath,
  socketOverrideStaleMessage,
} from '../src/service.js';

/**
 * The Ork home as an address. Everything here is about two processes agreeing
 * on one string: a client checking an `ORK_SOCKET` override and a daemon
 * reporting its own home run the same functions over the same inputs, and if
 * they can disagree the override check is worthless.
 */

let box: string;

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orksvc')));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('selecting the home', () => {
  it('takes ORK_HOME over the default, exactly as the shim and the chassis do', () => {
    expect(orkHomeFrom({ ORK_HOME: '/tmp/h' }, '/Users/x')).toBe('/tmp/h');
    expect(orkHomeFrom({}, '/Users/x')).toBe('/Users/x/.ork');
  });

  it('treats an empty override as no override', () => {
    // A shell that exported ORK_HOME= has not selected a home; reading that as
    // the empty path would put the socket at the filesystem root.
    expect(orkHomeFrom({ ORK_HOME: '' }, '/Users/x')).toBe('/Users/x/.ork');
  });

  it('makes a relative override absolute rather than leaving it cwd-dependent', () => {
    expect(orkHomeFrom({ ORK_HOME: 'rel' }, '/Users/x')).toBe(join(process.cwd(), 'rel'));
  });
});

describe('canonicalising the home', () => {
  it('resolves symlinks, so two names for one home compare equal', async () => {
    const real = join(box, 'real');
    const link = join(box, 'link');
    await writeFile(join(box, 'keep'), '');
    await rm(real, { recursive: true, force: true });
    await (await import('node:fs/promises')).mkdir(real);
    await symlink(real, link);

    expect(canonicalHome(link)).toBe(real);
    expect(canonicalHome(real)).toBe(real);
  });

  it('answers for a home that does not exist, and does not create one', async () => {
    // Load-bearing: a client asking "which home am I addressing?" must not
    // bring one into existence as a side effect. Only the native host creates
    // a home, and it does so with the owner-only mode.
    const missing = join(box, 'never-made');
    expect(canonicalHome(missing)).toBe(missing);
    const { existsSync } = await import('node:fs');
    expect(existsSync(missing)).toBe(false);
  });

  it('agrees with itself across the two ways a process asks', () => {
    expect(homeOf({ ORK_HOME: box })).toBe(canonicalHome(box));
  });
});

describe('the names under a home', () => {
  it('are the ones the native host and the daemon both use', () => {
    expect(homeSocketPath('/h')).toBe(`/h/${DAEMON_SOCKET_FILE}`);
    expect(homeLockPath('/h')).toBe(`/h/${SERVICE_LOCK_FILE}`);
    expect(serviceFilePath('/h')).toBe(`/h/${SERVICE_FILE}`);
    expect(daemonLogPath('/h')).toBe('/h/daemon.log');
  });
});

describe('service diagnostics', () => {
  const doc = {
    ork: 'service',
    version: 1,
    state: 'ready',
    pid: 4242,
    startedAt: '2026-09-09T00:00:00.000Z',
    home: '/h',
    build: 'b',
    socket: '/h/daemon.sock',
    repo: '/r',
  };

  it('reads a document this build wrote', () => {
    expect(parseServiceDiagnostics(JSON.stringify(doc))).toEqual(doc);
  });

  it('refuses anything that is not one, rather than half-reading it', () => {
    expect(parseServiceDiagnostics('not json')).toBeNull();
    expect(parseServiceDiagnostics('null')).toBeNull();
    expect(parseServiceDiagnostics('[]')).toBeNull();
    // Another program's file that happens to sit at this name.
    expect(parseServiceDiagnostics(JSON.stringify({ pid: 1, home: '/h' }))).toBeNull();
    // A future diagnostics format is refused, not misread.
    expect(parseServiceDiagnostics(JSON.stringify({ ...doc, version: 2 }))).toBeNull();
    // The two fields a reader acts on: without them there is nothing to act on.
    expect(parseServiceDiagnostics(JSON.stringify({ ...doc, pid: 'x' }))).toBeNull();
    expect(parseServiceDiagnostics(JSON.stringify({ ...doc, home: undefined }))).toBeNull();
  });

  it('carries a state name this build has never heard of, rather than dropping it', () => {
    // A newer service saying `quiescing` must still be *readable* by an older
    // reader, because reading it is how the mismatch gets diagnosed at all.
    expect(parseServiceDiagnostics(JSON.stringify({ ...doc, state: 'quiescing' }))?.state).toBe(
      'quiescing',
    );
  });

  it('answers null for a home with no diagnostics in it', () => {
    expect(readServiceDiagnostics(join(box, 'empty'))).toBeNull();
  });

  it('reads one back off disk', async () => {
    const home = join(box, 'withdoc');
    await (await import('node:fs/promises')).mkdir(home, { recursive: true });
    await writeFile(serviceFilePath(home), JSON.stringify(doc));
    expect(readServiceDiagnostics(home)?.pid).toBe(4242);
  });
});

describe('the process start time', () => {
  it('is the moment the process began, not the moment it was asked', () => {
    // The PID alone is not identity: numbers are reused. What makes a recorded
    // PID name *this* process is the start time beside it, and it has to be the
    // kernel's notion of that rather than a timestamp taken later.
    expect(processStartedAt(1_000_000, 60)).toBe(new Date(940_000).toISOString());
    const now = Date.now();
    expect(Date.parse(processStartedAt())).toBeLessThanOrEqual(now + 1);
  });
});

describe('the stale-override refusal', () => {
  it('names the socket, the home selected, the home found, and how to clear it', () => {
    const message = socketOverrideStaleMessage({
      socket: '/other/daemon.sock',
      selected: '/mine/.ork',
      reported: '/other',
    });
    expect(message).toContain('/other/daemon.sock');
    expect(message).toContain('/mine/.ork');
    expect(message).toContain('/other');
    expect(message).toContain('unset ORK_SOCKET');
  });

  it('says so when the thing on the far end names no home at all', () => {
    const message = socketOverrideStaleMessage({
      socket: '/s.sock',
      selected: '/mine/.ork',
      reported: null,
    });
    expect(message).toContain('no home at all');
    expect(message).toContain('unset ORK_SOCKET');
  });
});
