import { describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { kernelStartTime, parseProcStart } from '../src/identity.js';

/**
 * Who the daemon says it is, as the kernel says it.
 *
 * The identity a force-stop checks is a PID *and* a start time, and the start
 * time has to come from the kernel — a self-reported one proves nothing about
 * the process now wearing a reused number. These tests pin the reading of it,
 * and, where a host is built, that the value really is this process's.
 */

describe('the host\'s proc-start line', () => {
  it('reads the start time and the instant beside it', () => {
    expect(
      parseProcStart('{"ork":"proc-start","pid":42,"startTime":"1788933214.494460","epochMs":1788933214494}'),
    ).toEqual({ pid: 42, startTime: '1788933214.494460', epochMs: 1788933214494 });
  });

  it('reads a host that could not answer as an answer of "no start time"', () => {
    // The host exits 1 for a PID the kernel does not describe and still prints
    // its line. A caller must be able to tell that apart from a broken line:
    // one means "this identity is unavailable", the other means "something
    // else entirely is on the far end of this pipe".
    const line = parseProcStart('{"ork":"proc-start","pid":9,"startTime":null,"error":{"code":"X","message":"y"}}');
    expect(line).toEqual({ pid: 9, startTime: null, epochMs: null });
  });

  it('refuses a line that is not one, rather than half-reading it', () => {
    expect(parseProcStart('')).toBeNull();
    expect(parseProcStart('nonsense')).toBeNull();
    // The host's own service report, which travels on the same kind of pipe.
    expect(parseProcStart('{"ork":"service-host","state":"ready"}')).toBeNull();
  });

  it('answers nothing at all when this build has no host to ask', () => {
    expect(kernelStartTime(process.pid, null)).toBeNull();
  });
});

describe.skipIf(serviceHostPath() === null)('asking the kernel through the host', () => {
  it('is this process\'s own start time, and a plausible one', () => {
    const mine = kernelStartTime();
    expect(mine?.pid).toBe(process.pid);
    expect(mine?.startTime).toMatch(/^\d+\.\d{6}$/);
    // The check that catches a `kinfo_proc` field read from the wrong offset:
    // this process started in the recent past, not in 1970 and not tomorrow.
    expect(mine!.epochMs!).toBeGreaterThan(Date.now() - 60 * 60 * 1000);
    expect(mine!.epochMs!).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('has nothing to say about a PID the kernel does not know', () => {
    // A number no process is using: the answer is an unavailable identity, and
    // force-stop refuses rather than signalling on an unverified target.
    const nobody = kernelStartTime(0x7fff_fffe);
    expect(nobody?.startTime ?? null).toBeNull();
  });
});
