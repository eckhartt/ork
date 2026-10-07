import { accessSync, constants, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { OrkError, homeOf, liftDaemonRetirement, readDaemonRetirement } from '@ork/core';
import type { ClientPersistence, RecordReader } from '@ork/core/client-persistence';
import {
  captureLegacyDraft,
  convertDeviceState,
  fenceSource,
  listLegacyDrafts,
  readAbandonProof,
  readConversionRecord,
  readHandoverRecord,
  resumeComplete,
  unfenceSource,
  writeHandoverRecord,
  type HandoverRecord,
} from '@ork/core/handover';
import { captureHistory, readSourceRefs } from '@ork/core/history-import';
import { readDesktopMode, writeDesktopMode } from './graphBridge.js';
import { associateCheckout, dissociateCheckout, listAssociations, openRemote, readProfileRecord, remoteStore, selectRoute, type RemoteDeps } from './remote.js';
import { fail, printJson } from './ui.js';

/**
 * `ork handover …` — the laptop half of the stopped-service cutover
 * (specification `01M44SZ5ZZ` §8, §10; the pilot runbook names each step).
 *
 *   prepare-drafts   the open legacy window flushes its in-memory drafts here when it quits
 *   capture          stopped, clean, complete history → a capture directory
 *   fence            stamp the former local copy format 4, keep recovery refs, write the fence record
 *   route            associate the checkout with the (still staging) server graph
 *   convert          one-time device-state conversion from the stopped daemon, then retire it
 *   status           what this handover has done, read back from disk — never inferred
 *   resume-original  before activation only, on the server's abandon proof
 *   drafts           the flushed legacy drafts, durable on this device
 *
 * The server half is `ork admin graphs import-history | activate-import |
 * abandon-import`. Nothing here contacts GitHub, writes a graph through the
 * daemon, or starts one.
 */

export const HANDOVER_PREP_KIND = 'handover-prep';
const PREP_KEY = 'drafts';

export interface HandoverPrep {
  v: 1;
  /** The legacy window captures its drafts at quit while this is set. */
  captureDrafts: true;
  setAt: string;
}

export const readHandoverPrep: RecordReader<HandoverPrep> = (value) => {
  const v = value as HandoverPrep;
  if (typeof value !== 'object' || value === null || v.v !== 1 || v.captureDrafts !== true || typeof v.setAt !== 'string') {
    return { ok: false, reason: 'not a handover preparation record' };
  }
  return { ok: true, value: v };
};

/** Whether the old window should flush its drafts to this device at quit. */
export function handoverPrepared(store: ClientPersistence): boolean {
  const read = store.readRecord(HANDOVER_PREP_KIND, PREP_KEY, readHandoverPrep);
  if (read.state === 'refused') throw new OrkError(`the handover preparation record is unreadable (${read.reason})`, read.code);
  return read.state === 'ok';
}

/** Git by absolute path: `ORK_GIT`, else the first `git` on PATH. */
export function gitExecutable(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORK_GIT !== undefined && env.ORK_GIT !== '') {
    if (!isAbsolute(env.ORK_GIT)) throw new OrkError('ORK_GIT names git by absolute path', 'ORK_VALIDATION');
    return env.ORK_GIT;
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'git');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  throw new OrkError('git is not on PATH; set ORK_GIT to its absolute path', 'ORK_VALIDATION');
}

function record(home: string, id: string): HandoverRecord {
  const r = readHandoverRecord(home, id);
  if (r === null) throw new OrkError(`no handover ${id} is recorded in ${home}; fence first`, 'ORK_NOT_FOUND');
  return r;
}

const ulid = (value: string, what: string): string => {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value)) throw new OrkError(`${what} is a full ULID`, 'ORK_VALIDATION');
  return value;
};

const writeNew = (path: string, value: unknown): void => {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
};

/** What a handover has done, read back from disk now. */
export function handoverStatus(home: string, store: ClientPersistence, id: string) {
  const r = record(home, id);
  const head = readSourceRefs(r.commonDir).get(`refs/heads/${r.branch}`) ?? null;
  const fenced = r.fence === null ? 'not-fenced' : head === r.fence.fencedHead ? 'fenced' : head === r.fence.sourceHead ? 'source-head' : 'moved';
  let route: string;
  try {
    const selected = selectRoute({ repo: r.checkout, store, env: {} });
    route = selected.kind === 'remote' ? `remote ${selected.selection.serviceId}/${selected.selection.graphId}` : 'local';
  } catch (err) {
    route = `refused (${(err as OrkError).code ?? 'error'})`;
  }
  const conversion = readConversionRecord(store, id);
  let retirement: string;
  try {
    const retired = readDaemonRetirement(home);
    retirement = retired === null ? 'not-retired' : `retired by ${retired.handoverId} at ${retired.retiredAt}`;
  } catch (err) {
    retirement = `retired (record unreadable: ${(err as Error).message})`;
  }
  return {
    handoverId: id,
    phase: r.phase,
    serviceId: r.serviceId,
    graphId: r.graphId,
    checkout: r.checkout,
    dataBranch: { head, state: fenced },
    route,
    conversion: conversion === null ? null : { status: conversion.status, digest: conversion.digest },
    daemon: retirement,
    desktopMode: readDesktopMode(store),
    record: r,
  };
}

/**
 * What the service says of the handover's graph right now, through the
 * routed profile — or that it could not be asked. Only ever a reason to
 * refuse: an unreachable service leaves the server's abandon record as the
 * proof, never as permission to guess.
 */
async function liveAvailability(
  store: ClientPersistence,
  deps: RemoteDeps,
  r: HandoverRecord,
): Promise<{ state: 'available' | 'unavailable' | 'unlisted' | 'unreachable' | 'no-route'; reason?: string }> {
  if (r.routing === null) return { state: 'no-route' };
  const profile = readProfileRecord(store, r.routing.profileId);
  if (profile === null || profile.serviceId !== r.serviceId) return { state: 'no-route' };
  try {
    const session = openRemote({ kind: 'remote', via: 'graph', profile, selection: { profileId: profile.profileId, serviceId: profile.serviceId, graphId: r.graphId } }, { ...deps, store });
    const listed = (await session.client.listGraphs()).graphs.find((g) => g.graphId === r.graphId);
    if (listed === undefined) return { state: 'unlisted' };
    return listed.availability === 'available' ? { state: 'available' } : { state: 'unavailable', ...(listed.reason === undefined ? {} : { reason: listed.reason }) };
  } catch (err) {
    return { state: 'unreachable', reason: (err as { code?: string }).code ?? 'error' };
  }
}

export interface HandoverProgramOptions {
  checkout: () => string;
  deps?: RemoteDeps;
}

export function registerHandover(program: Command, options: HandoverProgramOptions): void {
  const handover = program.command('handover').description("the laptop half of the stopped-service cutover: capture, fence, route, convert — see the pilot runbook");
  const deps = (): RemoteDeps => options.deps ?? {};
  const store = (): ClientPersistence => deps().store ?? remoteStore();
  const run = async (json: boolean, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'ORK_ERROR';
      const details = (err as { details?: unknown }).details;
      if (!json && details !== undefined && Object.keys(details as object).length > 0) process.stderr.write(`details: ${JSON.stringify(details)}\n`);
      fail((err as Error).message, json, code);
    }
  };

  handover
    .command('prepare-drafts')
    .description('ask the open legacy desktop window to flush every in-memory draft to this device when it quits')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) =>
      run(!!opts.json, () => {
        const s = store();
        const current = s.readRecord(HANDOVER_PREP_KIND, PREP_KEY, readHandoverPrep);
        if (current.state === 'refused') throw new OrkError(`the handover preparation record is unreadable (${current.reason})`, current.code);
        const value: HandoverPrep = { v: 1, captureDrafts: true, setAt: new Date().toISOString() };
        if (current.state === 'absent') {
          const wrote = s.casRecord(HANDOVER_PREP_KIND, PREP_KEY, 0, value, readHandoverPrep);
          if (!wrote.ok) throw new OrkError('the preparation record changed; try again', wrote.code);
        }
        if (opts.json) printJson({ prepared: true });
        else process.stdout.write('prepared: quit the desktop window now; it flushes every draft to this device before it closes, and reports how many\n');
      }),
    );

  handover
    .command('drafts')
    .description('the drafts the old window flushed to this device (kept until you discard them; never sent)')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) =>
      run(!!opts.json, () => {
        const listed = listLegacyDrafts(store());
        if (opts.json) printJson(listed);
        else {
          for (const { draft } of listed.drafts) {
            process.stdout.write(`${draft.checkout}  ${draft.nodeId}  ${draft.status}  ${draft.text === null ? '(recovery copies only)' : `${draft.text.length} chars`}  +${draft.recoveries.length} recovery\n`);
          }
          if (listed.drafts.length === 0) process.stdout.write('no flushed drafts on this device\n');
          for (const r of listed.refused) process.stdout.write(`unreadable: ${r.file} (${r.reason})\n`);
        }
      }),
    );

  handover
    .command('capture')
    .description('capture the stopped graph: complete history and inventory into a new directory (refuses while any local writer runs)')
    .requiredOption('--out <dir>', 'a new directory for manifest.json and history.bundle')
    .option('--checkout <path>', 'the checkout (default: --repo, ORK_REPO, else cwd)')
    .option('--json', 'machine-readable output')
    .action((opts: { out: string; checkout?: string; json?: boolean }) =>
      run(!!opts.json, async () => {
        const result = await captureHistory({ source: opts.checkout ?? options.checkout(), git: gitExecutable(), out: resolve(opts.out) });
        if (opts.json) printJson({ digest: result.digest, manifestPath: result.manifestPath, bundlePath: result.bundlePath, source: result.manifest.source, github: result.manifest.github });
        else
          process.stdout.write(
            `captured ${result.manifest.source.branch} at ${result.manifest.source.head} (${result.manifest.history.commits} commits; GitHub ${result.manifest.github.relation})\n` +
              `capture ${resolve(opts.out)}  digest ${result.digest}\n`,
          );
      }),
    );

  handover
    .command('fence')
    .description("after the server verified the import: stamp the former local copy format 4, keep recovery refs, and write the fence record the server's activation needs")
    .requiredOption('--capture <dir>', 'the capture directory the server imported')
    .requiredOption('--service-id <id>', 'the service the import verified on')
    .requiredOption('--graph-id <id>', 'the graph the import verified as')
    .requiredOption('--import-id <id>', "the server's import ID (the handover ID)")
    .option('--checkout <path>', 'the checkout (default: --repo, ORK_REPO, else cwd)')
    .option('--out <file>', 'also write the fence record to this new file, to carry to the server host')
    .option('--json', 'machine-readable output')
    .action((opts: { capture: string; serviceId: string; graphId: string; importId: string; checkout?: string; out?: string; json?: boolean }) =>
      run(!!opts.json, async () => {
        const fence = await fenceSource({
          home: homeOf(),
          checkout: opts.checkout ?? options.checkout(),
          capture: opts.capture,
          authority: { serviceId: opts.serviceId, graphId: ulid(opts.graphId, '--graph-id') },
          handoverId: ulid(opts.importId, '--import-id'),
          git: gitExecutable(),
        });
        if (opts.out !== undefined) writeNew(resolve(opts.out), fence);
        if (opts.json) printJson(fence);
        else
          process.stdout.write(
            `fenced: ${fence.sourceHead.slice(0, 12)} → ${fence.fencedHead.slice(0, 12)} (format 4, server ${fence.serviceId}, graph ${fence.graphId})\n` +
              `recovery refs ${fence.recoveryRefs.source}, ${fence.recoveryRefs.fenced}${opts.out === undefined ? '' : `\nfence record ${resolve(opts.out)}`}\n`,
          );
      }),
    );

  handover
    .command('route')
    .description('route the fenced checkout to its server graph explicitly (accepted while the server still lists it staging)')
    .requiredOption('--import-id <id>', 'the handover')
    .requiredOption('--profile <profileId>', 'the endpoint profile for the service')
    .option('--json', 'machine-readable output')
    .action((opts: { importId: string; profile: string; json?: boolean }) =>
      run(!!opts.json, async () => {
        const home = homeOf();
        const r = record(home, ulid(opts.importId, '--import-id'));
        if (r.phase === 'resumed-original' || r.phase === 'resuming-original') throw new OrkError('this handover resumed the original authority; it is not routed again', 'ORK_CONFLICT');
        if (r.fence === null || r.phase === 'fencing') throw new OrkError('fence the checkout before routing it', 'ORK_CONFLICT');
        const s = store();
        const p = readProfileRecord(s, opts.profile);
        if (p === null || p.serviceId !== r.serviceId) throw new OrkError(`profile '${opts.profile}' does not name service ${r.serviceId}`, 'ORK_SERVICE_MISMATCH');
        const existing = selectRoute({ repo: r.checkout, store: s, env: {} });
        let association;
        if (existing.kind === 'remote' && existing.selection.graphId === r.graphId && existing.selection.serviceId === r.serviceId) {
          association = existing.selection;
        } else {
          association = (await associateCheckout(s, deps(), { profileId: opts.profile, graphId: r.graphId, checkout: r.checkout, replace: false, pendingActivation: true })).association;
        }
        const next = writeHandoverRecord(home, {
          ...r,
          phase: r.phase === 'fenced' ? 'routed' : r.phase,
          routing: r.routing ?? { profileId: opts.profile, checkout: r.checkout, at: new Date().toISOString() },
        });
        if (opts.json) printJson({ routed: true, association, phase: next.phase });
        else process.stdout.write(`routed ${r.checkout} → ${r.serviceId}/${r.graphId} (unavailable until the server activates; nothing local starts meanwhile)\n`);
      }),
    );

  handover
    .command('convert')
    .description("one-time device-state conversion from the stopped daemon's database (kept, untouched), then retire the daemon")
    .requiredOption('--import-id <id>', 'the handover')
    .option('--json', 'machine-readable output')
    .action((opts: { importId: string; json?: boolean }) =>
      run(!!opts.json, () => {
        const home = homeOf();
        const id = ulid(opts.importId, '--import-id');
        const r = record(home, id);
        if (r.phase !== 'routed' && r.phase !== 'converted') throw new OrkError(`handover ${id} is ${r.phase}; convert after it is fenced and routed`, 'ORK_CONFLICT');
        const s = store();
        const { associations, refused } = listAssociations(s);
        if (refused.length > 0) throw new OrkError(`an association record is unreadable (${refused[0]!.reason}); nothing was converted`, 'ORK_DEVICE_STATE_INVALID');
        const previousDesktopMode = r.conversion?.previousDesktopMode ?? readDesktopMode(s);
        const report = convertDeviceState({ home, handoverId: id, store: s, associations });
        // The window on this device opens direct from now on: a legacy window would elect the retired daemon.
        writeDesktopMode(s, 'direct');
        writeHandoverRecord(home, { ...r, phase: 'converted', conversion: { digest: report.digest, at: new Date().toISOString(), previousDesktopMode } });
        if (opts.json) printJson(report);
        else
          process.stdout.write(
            `converted device state ${report.digest.slice(0, 12)}: ${report.state.open} open graph(s), ${report.views.written} view(s), ${report.drafts.converted} draft(s) (held until reconciled after activation)\n` +
              `kept as unavailable historical state: ${report.historical.open} open entr(ies), ${report.historical.registrations} unmapped registration(s), ${report.historical.views} view(s), ${report.historical.tethers} tether(s), ${report.historical.drafts} draft(s)\n` +
              `original database ${report.originalDatabase.path} kept untouched (sha256 ${report.originalDatabase.sha256.slice(0, 12)})\n` +
              `daemon retired at ${report.retirement.retiredAt}; the desktop opens direct\n`,
          );
      }),
    );

  handover
    .command('status')
    .description('what this handover has done, read back from disk now')
    .requiredOption('--import-id <id>', 'the handover')
    .option('--json', 'machine-readable output')
    .action((opts: { importId: string; json?: boolean }) =>
      run(!!opts.json, () => {
        const st = handoverStatus(homeOf(), store(), ulid(opts.importId, '--import-id'));
        if (opts.json) printJson(st);
        else
          process.stdout.write(
            `handover ${st.handoverId}: ${st.phase}\n` +
              `  data branch ${st.dataBranch.state} (${st.dataBranch.head ?? 'absent'})\n` +
              `  route ${st.route}\n  conversion ${st.conversion === null ? 'none' : `${st.conversion.status} ${st.conversion.digest.slice(0, 12)}`}\n` +
              `  daemon ${st.daemon}\n  desktop ${st.desktopMode}\n`,
          );
      }),
    );

  handover
    .command('resume-original')
    .description("before activation only: put the original local authority back, on the server's abandon record")
    .requiredOption('--import-id <id>', 'the handover')
    .requiredOption('--abandon <file>', 'the record `ork admin graphs abandon-import --out` wrote on the server host')
    .option('--json', 'machine-readable output')
    .action((opts: { importId: string; abandon: string; json?: boolean }) =>
      run(!!opts.json, async () => {
        const home = homeOf();
        const id = ulid(opts.importId, '--import-id');
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(resolve(opts.abandon), 'utf8'));
        } catch (err) {
          throw new OrkError(`${opts.abandon} is not readable JSON: ${(err as Error).message}`, 'ORK_VALIDATION');
        }
        const proof = readAbandonProof(raw);
        const r = record(home, id);
        if (proof.importId !== r.handoverId || proof.graphId !== r.graphId || proof.serviceId !== r.serviceId) {
          throw new OrkError('the abandon record names another service, graph or import; nothing was changed', 'ORK_VALIDATION');
        }
        const s = store();
        if (resumeComplete(r)) {
          // Final: every step is back, and another attempt may since own this
          // checkout's routing, desktop mode and retirement. Nothing is touched.
          const out = { resumed: true, alreadyComplete: true, phase: r.phase, completedAt: r.resumedOriginal!.completedAt, dataBranch: r.fence?.sourceHead ?? null };
          if (opts.json) printJson(out);
          else process.stdout.write(`handover ${id} already resumed the original authority at ${r.resumedOriginal!.completedAt}; nothing was changed\n`);
          return;
        }
        // And the service itself, where it answers: a graph it serves is active, whatever a file says.
        const live = await liveAvailability(s, deps(), r);
        if (live.state === 'available') {
          throw new OrkError(
            `the service serves graph ${r.graphId}: it is active. the original authority is never resumed; recovery after activation is the runbook's manual procedure`,
            'ORK_HANDOVER_ACTIVE',
          );
        }
        if (live.state === 'unavailable' && live.reason === 'staging') {
          // Still verified and activatable: an abandon record that says otherwise is not the service's.
          throw new OrkError(
            `the service still lists graph ${r.graphId} as staging: it has not abandoned this import. abandon it on the server first (\`ork admin graphs abandon-import\`)`,
            'ORK_HANDOVER_NOT_ABANDONED',
          );
        }
        // Intent first. The branch goes back while the daemon is still retired
        // (nothing can open it meanwhile); then the routing, the desktop mode,
        // and the retirement last. Each step is idempotent, so a rerun finishes.
        if (r.phase !== 'resumed-original') writeHandoverRecord(home, { ...r, phase: 'resuming-original' });
        const done = await unfenceSource({ home, handoverId: id, proof });
        const route = r.routing === null ? { removed: false } : dissociateCheckout(s, { checkout: r.checkout, serviceId: r.serviceId, graphId: r.graphId });
        if (r.conversion !== null) writeDesktopMode(s, r.conversion.previousDesktopMode);
        const lifted = liftDaemonRetirement(home, id);
        writeHandoverRecord(home, { ...done, resumedOriginal: { ...done.resumedOriginal!, completedAt: new Date().toISOString() } });
        const drafts = listLegacyDrafts(s).drafts.length;
        const out = { resumed: true, liveCheck: live, phase: done.phase, routeRemoved: route.removed, retirementLifted: lifted, dataBranch: done.fence?.sourceHead ?? null, flushedDrafts: drafts };
        if (opts.json) printJson(out);
        else
          process.stdout.write(
            `resumed the original authority: ${r.checkout} is at ${done.fence?.sourceHead ?? 'its captured head'} again, routing removed, daemon no longer retired\n` +
              (drafts > 0 ? `${drafts} flushed draft(s) are kept on this device: \`ork handover drafts\` lists them\n` : ''),
          );
      }),
    );
}
