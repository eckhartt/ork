import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { fsyncDirectory, writeDurableDocument } from './service.js';
import { OrkError } from './types.js';

/**
 * The whole laptop daemon's retirement (specification `01M44SZ5ZZ` §8, §10).
 *
 * "Retire the entire laptop Ork daemon at that cutover. … verify CLI/GUI
 * never elect it." Retirement is a fact about the *home*, not about one
 * repository: once a home's device state has been converted out of the
 * daemon's database, no compatible entrypoint of that home may start the
 * daemon again — not for the migrated graph (whose data branch already
 * refuses it), and not for anything else either, because a daemon that ran
 * would start writing the device state the conversion just moved.
 *
 * So it is a file, `<home>/daemon-retired.json`, written durably by the
 * handover's conversion step and read by every place that could elect:
 *
 * - `OrkDaemon.start`, which refuses before it binds anything — so a host
 *   that spawns it (the chassis's legacy path, `ork daemon start`, an
 *   older-but-compatible host) gets a startup failure, never a service;
 * - the CLI's election, which refuses before it asks the host at all.
 *
 * The record never says the daemon is *running* or *stopped*; it says it
 * must not run. Removing it is part of the one pre-handover recovery path
 * (`resume-original`), and only that path, after the server is proven never
 * to have activated. It holds no secret: a handover ID, the conversion's
 * digest and a time.
 */
export const DAEMON_RETIRED_FILE = 'daemon-retired.json';
export const ORK_DAEMON_RETIRED = 'ORK_DAEMON_RETIRED';

export interface DaemonRetirement {
  ork: 'daemon-retired';
  v: 1;
  /** The handover (its import ID) whose conversion retired the daemon. */
  handoverId: string;
  /** SHA-256 of the canonical conversion record that preceded retirement. */
  conversionDigest: string;
  retiredAt: string;
}

export function daemonRetiredPath(home: string): string {
  return join(home, DAEMON_RETIRED_FILE);
}

/** The retirement record, null when absent; a present but unreadable one throws (never treated as absent). */
export function readDaemonRetirement(home: string): DaemonRetirement | null {
  let text: string;
  try {
    text = readFileSync(daemonRetiredPath(home), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new OrkError(`${daemonRetiredPath(home)} cannot be read (${(err as Error).message}); the daemon stays retired`, ORK_DAEMON_RETIRED);
  }
  let value: Partial<DaemonRetirement> | null = null;
  try {
    value = JSON.parse(text) as Partial<DaemonRetirement>;
  } catch {
    value = null;
  }
  if (
    value === null ||
    value.ork !== 'daemon-retired' ||
    value.v !== 1 ||
    typeof value.handoverId !== 'string' ||
    typeof value.conversionDigest !== 'string' ||
    typeof value.retiredAt !== 'string'
  ) {
    // Unreadable is not absent: a damaged record keeps the daemon retired.
    throw new OrkError(`${daemonRetiredPath(home)} is not a retirement record this build reads; the daemon stays retired`, ORK_DAEMON_RETIRED);
  }
  return value as DaemonRetirement;
}

/** The refusal every electing entrypoint gives a retired home. */
export function daemonRetiredError(home: string, record: DaemonRetirement | null): OrkError {
  const by = record === null ? '' : ` by handover ${record.handoverId} at ${record.retiredAt}`;
  return new OrkError(
    `the Ork daemon for ${home} was retired${by}: its graphs moved to an Ork API service and its device state was converted. ` +
      'nothing here starts it again — migrated graphs route to their service (ork remote …), and the daemon is not a fallback',
    ORK_DAEMON_RETIRED,
  );
}

/** Refuse when this home's daemon is retired. Called before any election or bind. */
export function assertDaemonNotRetired(home: string): void {
  let record: DaemonRetirement | null;
  try {
    record = readDaemonRetirement(home);
  } catch {
    throw daemonRetiredError(home, null);
  }
  if (record !== null) throw daemonRetiredError(home, record);
}

/** Retire the home's daemon durably. Idempotent for the same handover; another handover's record refuses. */
export function writeDaemonRetirement(home: string, input: { handoverId: string; conversionDigest: string }): DaemonRetirement {
  const existing = readDaemonRetirement(home);
  if (existing !== null) {
    if (existing.handoverId === input.handoverId && existing.conversionDigest === input.conversionDigest) return existing;
    throw new OrkError(`the daemon for ${home} is already retired by handover ${existing.handoverId}`, 'ORK_CONFLICT');
  }
  const record: DaemonRetirement = {
    ork: 'daemon-retired',
    v: 1,
    handoverId: input.handoverId,
    conversionDigest: input.conversionDigest,
    retiredAt: new Date().toISOString(),
  };
  writeDurableDocument(daemonRetiredPath(home), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/**
 * Lift a retirement — only the pre-handover recovery path calls this, after
 * the server is proven never to have activated, and only for its own
 * handover's record.
 */
export function liftDaemonRetirement(home: string, handoverId: string): boolean {
  const existing = readDaemonRetirement(home);
  if (existing === null) return false;
  if (existing.handoverId !== handoverId) {
    throw new OrkError(`the daemon for ${home} was retired by handover ${existing.handoverId}, not ${handoverId}; left as it is`, 'ORK_CONFLICT');
  }
  unlinkSync(daemonRetiredPath(home));
  fsyncDirectory(home);
  return true;
}
