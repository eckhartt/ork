import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { EXIT_UNKNOWN, OrkError } from '@ork/core';
import {
  DraftSaver,
  ORK_DRAFT_NO_BASE,
  draftStatus,
  isOffline,
  makeBase,
  openDraftStore,
  type DraftKey,
  type DraftRecord,
  type DraftStore,
  type DraftView,
  type SaveOutcome,
} from '@ork/core/client-persistence';
import { RemoteError, type RemoteNode } from '@ork/core/remote';
import { failRemote, openRemote, remoteBody, type RemoteDeps, type RemoteSession, type Route } from './remote.js';
import { fail, printJson } from './ui.js';

/**
 * Durable body drafts from the CLI (ticket `01M44WRFQP`; specification
 * `01M44SZ5ZZ` §8): the offline half of `ork body` for a migrated graph, and
 * `ork remote draft` over the same draft records and saver the desktop uses.
 *
 * ## Where a base comes from
 *
 * A draft can be saved offline only against a base this device recorded: the
 * node's own canonical body, bodyVersion and authority generation, as an
 * online `ork body <ref>` read or a committed `ork body` replacement saw them.
 * Nothing else records one — in particular not the generation the CLI notes
 * for a graph when it reads any node, which never restamps a draft.
 *
 * ## The offline outcome is not an accepted one
 *
 * When the service cannot be reached, `ork body <ref> --text …` saves the text
 * as a local draft only if a base is recorded for that node and
 * `--expect-body-version` names it. It reports `local-draft` and exits
 * `EXIT_LOCAL_DRAFT` (4): saved on this device, not sent, no graph history,
 * no operation ID. `ork remote draft sync` later reconciles and sends it.
 * Every other remote mutation still refuses while disconnected.
 */

/** Saved on this device and not sent: neither accepted (0), failed (1) nor unknown (3). */
export const EXIT_LOCAL_DRAFT = 4;

export const LOCAL_DRAFT_OUTCOME = 'local-draft';

/** The draft key for a node of the routed graph. */
function keyFor(session: RemoteSession, nodeId: string): DraftKey {
  return { serviceId: session.selection.serviceId, graphId: session.selection.graphId, nodeId };
}

function draftsOf(session: RemoteSession): DraftStore {
  return openDraftStore(session.store);
}

/**
 * The recorded draft a ref names, without the network: a full node ID or a
 * unique prefix of one among this graph's drafts on this device.
 */
export function findDraft(store: DraftStore, session: RemoteSession, ref: string): { revision: number; record: DraftRecord } {
  const wanted = ref.toLowerCase();
  const { drafts } = store.list({ serviceId: session.selection.serviceId, graphId: session.selection.graphId });
  const exact = drafts.filter((d) => d.record.nodeId.toLowerCase() === wanted);
  const found = exact.length > 0 ? exact : drafts.filter((d) => d.record.nodeId.toLowerCase().startsWith(wanted));
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    throw new OrkError(`'${ref}' matches ${found.length} drafts on this device; give more of the node ID`, 'ORK_AMBIGUOUS');
  }
  throw new OrkError(
    `no draft base is recorded for '${ref}' in graph ${session.selection.graphId} on this device. ` +
      'a draft can be saved only against a base read while connected (ork body <ref>); offline, name the node by its ID',
    ORK_DRAFT_NO_BASE,
  );
}

/** Record the node's body as a draft base — only where the record is new or settled. A convenience: failure is silent. */
function recordObserved(session: RemoteSession, node: RemoteNode, generation: string | undefined): void {
  if (generation === undefined) return;
  try {
    const saver = new DraftSaver({ store: draftsOf(session), transport: session.client, key: keyFor(session, node.fm.id) });
    saver.recordBase(makeBase(generation, node.body, node.bodyVersion));
  } catch {
    // A base that could not be recorded means a later offline save refuses; nothing else depends on it.
  }
}

function summary(view: DraftView): Record<string, unknown> {
  const r = view.record;
  if (r === null) return { status: 'none', persistenceRevision: 0 };
  return {
    status: view.status,
    persistenceRevision: view.revision,
    localRevision: r.localRevision,
    acceptedLocalRevision: r.acceptedLocalRevision,
    base: { generation: r.base.generation, bodyVersion: r.base.bodyVersion },
    pending: r.pending === null ? null : { localRevision: r.pending.localRevision, savedAt: r.pending.savedAt },
    inFlight: r.inFlight === null ? null : { operationId: r.inFlight.operationId, state: r.inFlight.state, localRevision: r.inFlight.localRevision },
    hold: r.hold,
    recoveries: r.recoveries.map((c) => ({ id: c.id, reason: c.reason, displacedBy: c.displacedBy, createdAt: c.createdAt, bytes: c.text.length })),
  };
}

/**
 * `ork body` for a migrated graph: the online path unchanged — plus recording
 * the node's base after a read or a committed replacement — and, when the
 * service cannot be reached before anything is sent, a local draft save.
 */
export async function remoteBodyWithDrafts(
  route: Extract<Route, { kind: 'remote' }>,
  ref: string,
  body: string | undefined,
  opts: { expectBodyVersion?: string; operationId?: string; json: boolean },
  deps: RemoteDeps = {},
): Promise<void> {
  const session = openRemote(route, deps);
  try {
    await remoteBody(session, ref, body, { ...opts, onObserved: (node, generation) => recordObserved(session, node, generation) });
  } catch (err) {
    // Only a refusal before anything was sent: an unknown write outcome is never turned into a draft.
    if (body !== undefined && isOffline(err)) return saveOffline(session, ref, body, opts, err as RemoteError);
    throw err;
  }
}

function saveOffline(
  session: RemoteSession,
  ref: string,
  body: string,
  opts: { expectBodyVersion?: string; operationId?: string; json: boolean },
  cause: RemoteError,
): void {
  if (opts.operationId !== undefined) {
    throw new OrkError(
      `the service could not be reached (${String(cause.details.reason ?? cause.code)}), and a local draft is not an operation: ` +
        '--operation-id was not used and nothing was saved',
      'ORK_VALIDATION',
    );
  }
  const store = draftsOf(session);
  let found: { revision: number; record: DraftRecord };
  try {
    found = findDraft(store, session, ref);
  } catch (err) {
    // No base to save against: the answer is still the unreachable service,
    // with the reason no draft was kept beside it.
    throw new RemoteError(`${cause.message}; ${(err as Error).message}`, cause.code, {
      outcome: 'refused',
      details: { ...cause.details, draft: (err as { code?: string }).code === ORK_DRAFT_NO_BASE ? 'no-base' : 'ambiguous' },
    });
  }
  const record = found.record;
  if (opts.expectBodyVersion === undefined) {
    throw new OrkError(
      `the service could not be reached; a local draft needs --expect-body-version naming its recorded base ${record.base.bodyVersion}. nothing was saved`,
      'ORK_PRECONDITION_REQUIRED',
    );
  }
  if (opts.expectBodyVersion !== record.base.bodyVersion) {
    throw new OrkError(
      `the recorded base for ${record.nodeId} is ${record.base.bodyVersion}, not ${opts.expectBodyVersion}; nothing was saved`,
      'ORK_BODY_CONFLICT',
    );
  }
  const saver = new DraftSaver({ store, transport: session.client, key: keyFor(session, record.nodeId) });
  const saved = saver.edit(body, found.revision, { retainReplaced: true });
  const view = saved.view;
  const out = {
    outcome: LOCAL_DRAFT_OUTCOME,
    accepted: false,
    id: record.nodeId,
    serviceId: session.selection.serviceId,
    graphId: session.selection.graphId,
    reason: String(cause.details.reason ?? cause.code),
    draft: summary(view),
    ...(saved.outcome === 'stale' ? { staleRecoveryId: saved.recoveryId } : {}),
  };
  if (opts.json) printJson(out);
  else {
    process.stdout.write(
      saved.outcome === 'saved'
        ? `saved as a local draft on this device — not sent, the service is unreachable (${out.reason})\n`
        : `the draft changed while saving; your text is kept as recovery copy ${saved.recoveryId ?? '(identical text)'}\n`,
    );
    process.stdout.write(`  ${record.nodeId}  base ${record.base.bodyVersion.slice(8, 20)}  local revision ${view.record?.localRevision}\n`);
    process.stdout.write(`  send it when connected: ork remote draft sync ${record.nodeId}\n`);
  }
  process.exit(EXIT_LOCAL_DRAFT);
}

// ── `ork remote draft` ────────────────────────────────────────────────

function exitFor(outcome: SaveOutcome): number {
  switch (outcome.outcome) {
    case 'accepted':
      return 0;
    case 'local':
      return outcome.view.record?.pending === null ? 0 : EXIT_LOCAL_DRAFT;
    case 'pending':
    case 'unknown':
      return EXIT_UNKNOWN;
    default:
      return 1;
  }
}

function outcomeJson(outcome: SaveOutcome): Record<string, unknown> {
  const base: Record<string, unknown> = { outcome: outcome.outcome, draft: summary(outcome.view) };
  if (outcome.outcome === 'accepted') Object.assign(base, { operationId: outcome.operationId, receipt: outcome.receipt, newerPending: outcome.newerPending });
  if (outcome.outcome === 'local') base.reason = outcome.reason;
  if (outcome.outcome === 'pending' || outcome.outcome === 'unknown') base.operationId = outcome.operationId;
  if (outcome.outcome === 'conflict' || outcome.outcome === 'held') base.hold = outcome.hold;
  return base;
}

function outcomeLine(nodeId: string, outcome: SaveOutcome): string {
  switch (outcome.outcome) {
    case 'accepted':
      return `${nodeId}  accepted @ ${String(outcome.receipt.revision ?? '').slice(0, 12)}${outcome.newerPending ? ' — newer local text is still pending' : ''}`;
    case 'local':
      return outcome.reason === 'offline' ? `${nodeId}  local draft — the service is unreachable; nothing was sent` : `${nodeId}  ${outcome.view.status} — nothing to send`;
    case 'pending':
    case 'unknown':
      return `${nodeId}  save ${outcome.operationId} is ${outcome.outcome} — it is not resent under a new ID; run sync again to ask for its receipt`;
    default:
      return `${nodeId}  ${outcome.outcome}: ${outcome.hold.reason} (${outcome.hold.code}) — the text is kept; reconcile with: ork remote draft rebase ${nodeId}`;
  }
}

async function readText(opts: { stdin?: boolean; file?: string; text?: string }): Promise<string | undefined> {
  if (opts.stdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }
  if (opts.file !== undefined) return readFile(opts.file, 'utf8');
  return opts.text;
}

export interface DraftProgramOptions {
  /** The route this invocation selected (`--graph`, `--repo`, `ORK_REPO`, cwd). */
  route: () => Route;
  deps?: RemoteDeps;
}

export function registerDrafts(program: Command, options: DraftProgramOptions): void {
  const remote = program.commands.find((c) => c.name() === 'remote');
  if (remote === undefined) throw new Error('registerDrafts needs the remote command registered first');
  const draft = remote.command('draft').description('durable body drafts for a migrated graph, saved on this device');

  const sessionOf = (json: boolean): RemoteSession => {
    let route: Route;
    try {
      route = options.route();
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
    if (route.kind !== 'remote') {
      fail('drafts belong to migrated graphs: select one with --graph <profile>:<graphId> or an associated checkout', json, 'ORK_REMOTE_NOT_CONFIGURED');
    }
    return openRemote(route, options.deps ?? {});
  };
  const saverFor = (session: RemoteSession, ref: string): DraftSaver => {
    const store = draftsOf(session);
    const found = findDraft(store, session, ref);
    return new DraftSaver({ store, transport: session.client, key: keyFor(session, found.record.nodeId) });
  };
  const failLocal = (err: unknown, json: boolean): never => {
    if (err instanceof RemoteError) failRemote(err, json);
    fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
  };

  draft
    .command('list')
    .description("this graph's drafts on this device, with their save status")
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const session = sessionOf(json);
        const { drafts, refused } = draftsOf(session).list({ serviceId: session.selection.serviceId, graphId: session.selection.graphId });
        const rows: Array<Record<string, unknown>> = drafts.map((d) => ({ id: d.record.nodeId, ...summary({ key: d.record, revision: d.revision, record: d.record, status: draftStatus(d.record) }) }));
        if (json) printJson({ serviceId: session.selection.serviceId, graphId: session.selection.graphId, drafts: rows, refused });
        else {
          for (const row of rows) process.stdout.write(`${row.id}  ${String(row.status).padEnd(8)} recoveries ${(row.recoveries as unknown[]).length}\n`);
          for (const r of refused) process.stderr.write(`ork: ${r.file}: ${r.reason}\n`);
        }
      } catch (err) {
        failLocal(err, json);
      }
    });

  draft
    .command('show <ref>')
    .description('a draft: status, base, pending text, in-flight save, hold and recovery copies (works offline)')
    .option('--json', 'machine-readable output')
    .action((ref: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const session = sessionOf(json);
        const view = saverFor(session, ref).view();
        const r = view.record!;
        if (json) printJson({ id: r.nodeId, serviceId: r.serviceId, graphId: r.graphId, ...summary(view), pendingText: r.pending?.text ?? null, baseBody: r.base.body });
        else {
          process.stdout.write(`${r.nodeId}  ${view.status}  ${r.serviceId}/${r.graphId}\n`);
          process.stdout.write(`  base:    ${r.base.bodyVersion} (generation ${r.base.generation})\n`);
          process.stdout.write(`  local:   revision ${r.localRevision}, accepted ${r.acceptedLocalRevision}\n`);
          if (r.inFlight) process.stdout.write(`  sending: ${r.inFlight.operationId} (${r.inFlight.state})\n`);
          if (r.hold) process.stdout.write(`  held:    ${r.hold.reason} (${r.hold.code}) ${r.hold.message}\n`);
          for (const c of r.recoveries) process.stdout.write(`  recovery ${c.id}  ${c.reason}  ${c.text.length} chars\n`);
          if (r.pending) process.stdout.write(`\n${r.pending.text}${r.pending.text.endsWith('\n') ? '' : '\n'}`);
        }
      } catch (err) {
        failLocal(err, json);
      }
    });

  draft
    .command('sync <ref>')
    .description("reconcile a draft with the service — its original receipt first — and send it if its base still holds")
    .option('--json', 'machine-readable output')
    .action(async (ref: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const session = sessionOf(json);
        const saver = saverFor(session, ref);
        const outcome = await saver.reconcile();
        if (json) printJson({ id: saver.key.nodeId, ...outcomeJson(outcome) });
        else process.stdout.write(`${outcomeLine(saver.key.nodeId, outcome)}\n`);
        process.exit(exitFor(outcome));
      } catch (err) {
        failLocal(err, json);
      }
    });

  draft
    .command('rebase <ref>')
    .description('explicitly move a held draft onto the current server body; displaced text is kept as recovery copies')
    .option('--stdin', 'replace the pending text with stdin')
    .option('--file <path>', 'replace the pending text with a file')
    .option('--text <text>', 'replace the pending text')
    .option('--json', 'machine-readable output')
    .action(async (ref: string, opts: { stdin?: boolean; file?: string; text?: string; json?: boolean }) => {
      const json = !!opts.json;
      try {
        const session = sessionOf(json);
        const saver = saverFor(session, ref);
        const text = await readText(opts);
        const view = await saver.rebase(text);
        if (json) printJson({ id: saver.key.nodeId, ...summary(view) });
        else process.stdout.write(`${saver.key.nodeId}  ${view.status} — now based on ${view.record!.base.bodyVersion.slice(8, 20)}; send with: ork remote draft sync ${saver.key.nodeId}\n`);
      } catch (err) {
        failLocal(err, json);
      }
    });

  draft
    .command('copy <ref> <recoveryId>')
    .description('print a recovery copy exactly; it stays retained')
    .action((ref: string, recoveryId: string) => {
      try {
        const session = sessionOf(false);
        process.stdout.write(saverFor(session, ref).copyRecovery(recoveryId));
      } catch (err) {
        failLocal(err, false);
      }
    });

  draft
    .command('discard <ref> <recoveryId>')
    .description('explicitly discard one recovery copy')
    .option('--json', 'machine-readable output')
    .action((ref: string, recoveryId: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const session = sessionOf(json);
        const view = saverFor(session, ref).discardRecovery(recoveryId);
        if (json) printJson({ id: view.key.nodeId, discarded: recoveryId, ...summary(view) });
        else process.stdout.write(`discarded recovery copy ${recoveryId}\n`);
      } catch (err) {
        failLocal(err, json);
      }
    });
}
