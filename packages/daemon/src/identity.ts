/**
 * Who this process is, as the kernel sees it.
 *
 * A service's identity is its PID **and** its start time, because a PID alone
 * is reused: force-stop signals a process group on the strength of the pair,
 * and a self-reported start time would prove nothing about the process now
 * wearing that number (specification `01M21RJYQP`, decision 2).
 *
 * The runtime cannot ask the kernel for `kinfo_proc` — that is a `sysctl` with
 * a C struct on the other end — so the elected daemon asks the native service
 * host once, at election, and records the answer in its diagnostics. Which
 * means the value recorded and the value a later force-stop compares against
 * were produced by the same executable reading the same kernel field: they
 * cannot drift in format, in precision, or in meaning.
 *
 * Where there is no host to ask — a development tree that has never run cargo,
 * an in-process test daemon — the start time is null, and force-stop refuses
 * to signal a target it cannot verify rather than signalling one it cannot.
 */
import { execFileSync } from 'node:child_process';
import { serviceHostPath } from '@ork/core';

/** What `ork-service-host proc-start` answers with. */
export interface ProcStart {
  pid: number;
  /** `SECONDS.MICROSECONDS` from the kernel, or null when it could not be read. */
  startTime: string | null;
  /** The same instant in milliseconds since the epoch, or null. */
  epochMs: number | null;
}

/** The host's one line, or null when it is not one this build understands. */
export function parseProcStart(line: string): ProcStart | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (doc.ork !== 'proc-start' || typeof doc.pid !== 'number') return null;
  return {
    pid: doc.pid,
    startTime: typeof doc.startTime === 'string' && doc.startTime !== '' ? doc.startTime : null,
    epochMs: typeof doc.epochMs === 'number' ? doc.epochMs : null,
  };
}

/**
 * Ask the host for a process's start time. Synchronous, and once: it happens
 * at election, before the socket is bound, and a service that cannot say who
 * it is should not be several milliseconds late saying so.
 */
export function kernelStartTime(
  pid: number = process.pid,
  host: string | null = serviceHostPath(),
): ProcStart | null {
  if (host === null) return null;
  try {
    const out = execFileSync(host, ['proc-start', '--pid', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseProcStart(out.split('\n')[0] ?? '');
  } catch (err) {
    // A host that could not answer exits 1, which `execFileSync` throws for —
    // and its line is still on the stdout it captured. Read it rather than
    // losing the reason.
    const out = (err as { stdout?: unknown }).stdout;
    return typeof out === 'string' ? parseProcStart(out.split('\n')[0] ?? '') : null;
  }
}
