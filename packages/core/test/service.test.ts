import { chmod, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
  laterMarker,
  nextStopSequence,
  parseServiceDiagnostics,
  parseStopMarker,
  processStartedAt,
  readServiceDiagnostics,
  recordStopMarker,
  serviceFilePath,
  socketOverrideStaleMessage,
  writeServiceDiagnostics,
  type ServiceDiagnostics,
} from '../src/service.js';
import { ORK_CONTROL_STORAGE, type StopMarker } from '../src/protocol.js';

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
    startTime: '1788933214.494460',
    epoch: 'e1',
    home: '/h',
    build: 'b',
    socket: '/h/daemon.sock',
    repo: '/r',
    stop: null,
    pending: { operations: 0, commits: 0 },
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

describe('the intentional-stop sequence', () => {
  let home: string;

  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'ork-stop-')));
  });

  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const marker = (sequence: number): StopMarker => ({
    sequence,
    kind: 'graceful',
    at: '2026-09-09T00:00:00.000Z',
    reason: null,
    by: null,
  });

  it('counts up from whatever is recorded, and never down', () => {
    expect(nextStopSequence(null)).toBe(1);
    expect(nextStopSequence(marker(7))).toBe(8);
    // Two readers, two markers: the later sequence is the one that decides,
    // because the daemon and the native host both write this file and either
    // may be last.
    expect(laterMarker(marker(3), marker(4))?.sequence).toBe(4);
    expect(laterMarker(marker(4), marker(3))?.sequence).toBe(4);
    expect(laterMarker(null, marker(1))?.sequence).toBe(1);
    expect(laterMarker(marker(1), null)?.sequence).toBe(1);
    expect(laterMarker(null, null)).toBeNull();
  });

  it('reads a kind this build has never heard of rather than refusing it', () => {
    // A marker from a later build still has to suppress a restart in this one,
    // and it can only do that if it survives the read.
    const later = parseStopMarker({ sequence: 2, kind: 'quiesced', at: 'x', reason: 'y', by: 'z' });
    expect(later).toMatchObject({ sequence: 2, kind: 'quiesced', reason: 'y', by: 'z' });
    expect(parseStopMarker(null)).toBeNull();
    expect(parseStopMarker({ kind: 'graceful' })).toBeNull();
  });

  it('records the marker durably and proves it landed', () => {
    const first = recordStopMarker({ home, kind: 'graceful', by: 'a test' });
    expect(first.marker.sequence).toBe(1);
    expect(readServiceDiagnostics(home)?.stop).toMatchObject({ sequence: 1, by: 'a test' });
    // And again: the sequence counts up across restarts, which is what makes
    // "has it changed since I last looked?" answerable from a number alone.
    const second = recordStopMarker({ home, kind: 'force', reason: 'because' });
    expect(second.marker.sequence).toBe(2);
    expect(readServiceDiagnostics(home)?.stop).toMatchObject({ sequence: 2, kind: 'force', reason: 'because' });
  });

  it('refuses with ORK_CONTROL_STORAGE where it cannot be written', async () => {
    const shut = await realpath(await mkdtemp(join(tmpdir(), 'ork-shut-')));
    await chmod(shut, 0o500);
    try {
      expect(() => recordStopMarker({ home: shut, kind: 'graceful' })).toThrow(
        /could not be recorded/,
      );
      try {
        recordStopMarker({ home: shut, kind: 'graceful' });
      } catch (err) {
        expect((err as { code?: string }).code).toBe(ORK_CONTROL_STORAGE);
      }
    } finally {
      await chmod(shut, 0o700);
      await rm(shut, { recursive: true, force: true });
    }
  });

  it('writes the whole document, atomically, and leaves no temporary file behind', async () => {
    const doc: ServiceDiagnostics = {
      ork: 'service',
      version: 1,
      state: 'ready',
      pid: 42,
      startedAt: '2026-09-09T00:00:00.000Z',
      startTime: '1788933214.494460',
      epoch: 'e',
      home,
      build: 'b',
      socket: join(home, 'daemon.sock'),
      repo: '/r',
      stop: marker(9),
      pending: { operations: 1, commits: 2 },
    };
    writeServiceDiagnostics(home, doc);
    expect(parseServiceDiagnostics(await readFile(serviceFilePath(home), 'utf8'))).toEqual(doc);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(home).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('the control surface', () => {
  it('names its routes and reads a version back out of them', async () => {
    const { CONTROL_VERSION, controlRoute, controlVersionOf } = await import('../src/protocol.js');
    expect(controlRoute('health')).toBe('/control/v1/health');
    expect(controlRoute('stop')).toBe('/control/v1/stop');
    expect(controlVersionOf('/control/v1/health')).toEqual({ version: 1, name: 'health' });
    // A version this build does not speak is still recognized as a control
    // request — that is what lets it be refused clearly rather than 404'd.
    expect(controlVersionOf('/control/v9/stop')).toEqual({ version: 9, name: 'stop' });
    expect(controlVersionOf('/rpc')).toBeNull();
    expect(controlVersionOf('/health')).toBeNull();
    expect(controlRoute('health', 3)).toBe('/control/v3/health');
  });
});
