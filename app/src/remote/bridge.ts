import type { GraphRead, OperationName, Receipt } from '@ork/core/remote';

/**
 * The page's typed half of the `remote-graph bridge` (`01M44WRMWZ`).
 *
 * One method per bridge operation. Each call is one native request, so the
 * credential lookup and the authenticated HTTPS exchange happen in the CLI's
 * process and never here: what arrives is the service's answer, or the CLI's
 * classified refusal.
 *
 * ## How a failure is classified
 *
 * Every rejection becomes a `RemoteGraphError` with an `outcome`, exactly as
 * RemoteClient names them:
 *
 * - `refused` — nothing was written (a read that failed, a local refusal, a
 *   write refused before reservation);
 * - `rejected` — the service durably recorded that the write changed nothing;
 * - `unknown` — nobody can say. For a write this includes the bridge itself
 *   failing after it may have sent the request: the page chose the operation
 *   ID, the CLI recorded it before sending, and the receipt answers later.
 *   It is never turned into "not applied".
 */

export interface RemoteGraphRef {
  profileId: string;
  serviceId: string;
  graphId: string;
}

export type RemoteOutcome = 'refused' | 'rejected' | 'unknown';

export class RemoteGraphError extends Error {
  readonly code: string;
  readonly outcome: RemoteOutcome;
  readonly operationId?: string;
  readonly details: Record<string, unknown>;
  readonly receipt?: Receipt;
  readonly generation?: string;
  readonly revision?: string;

  constructor(
    message: string,
    code: string,
    facts: {
      outcome: RemoteOutcome;
      operationId?: string;
      details?: Record<string, unknown>;
      receipt?: Receipt;
      generation?: string;
      revision?: string;
    },
  ) {
    super(message);
    this.name = 'RemoteGraphError';
    this.code = code;
    this.outcome = facts.outcome;
    this.details = facts.details ?? {};
    if (facts.operationId !== undefined) this.operationId = facts.operationId;
    if (facts.receipt !== undefined) this.receipt = facts.receipt;
    if (facts.generation !== undefined) this.generation = facts.generation;
    if (facts.revision !== undefined) this.revision = facts.revision;
  }
}

/** Codes that mean the bridge never ran the request: nothing can have been sent. */
const NEVER_RAN: ReadonlySet<string> = new Set(['ORK_NO_BUN', 'ORK_BAD_REQUEST']);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A native rejection, classified. `write` names the operation a write was sent under. */
export function classify(err: unknown, write: { operationId: string } | null): RemoteGraphError {
  if (err instanceof RemoteGraphError) return err;
  if (isObject(err) && typeof err.code === 'string') {
    const code = err.code;
    const message = typeof err.message === 'string' ? err.message : code;
    const stated = err.outcome === 'refused' || err.outcome === 'rejected' || err.outcome === 'unknown' ? err.outcome : null;
    // The CLI classified it: keep that. Otherwise the bridge failed — for a
    // write that is unknown unless the request provably never started.
    const outcome: RemoteOutcome = stated ?? (write !== null && !NEVER_RAN.has(code) ? 'unknown' : 'refused');
    return new RemoteGraphError(message, code, {
      outcome,
      ...(typeof err.operationId === 'string' ? { operationId: err.operationId } : write === null ? {} : { operationId: write.operationId }),
      ...(isObject(err.details) ? { details: err.details } : {}),
      ...(isObject(err.receipt) ? { receipt: err.receipt as unknown as Receipt } : {}),
      ...(typeof err.generation === 'string' ? { generation: err.generation } : {}),
      ...(typeof err.revision === 'string' ? { revision: err.revision } : {}),
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new RemoteGraphError(
    write === null ? `${message}; nothing was changed` : `${message}; the outcome of operation ${write.operationId} is unknown`,
    write === null ? 'ORK_UNAVAILABLE' : 'ORK_UNKNOWN_OUTCOME',
    { outcome: write === null ? 'refused' : 'unknown', ...(write === null ? {} : { operationId: write.operationId }) },
  );
}

export type DesktopMode = 'direct' | 'legacy';

export type RouteAnswer =
  | { kind: 'local' }
  | { kind: 'remote'; profileId: string; serviceId: string; graphId: string; origin: string; checkout: string | null };

export interface ProfileSummary {
  profileId: string;
  serviceId: string;
  origin: string;
}

export interface GraphListing {
  graphId: string;
  displayName: string;
  availability: string;
  reason?: string;
}

export interface WriteAnswer<T = Record<string, unknown>> {
  result: T;
  receipt: Receipt;
  graphId: string;
  generation?: string;
  revision?: string;
}

/** A profile as the desktop settings show it: never a key, only the label it is filed under and how to store one. */
export interface ProfileSettings extends ProfileSummary {
  credentialAccount: string;
  storeHint: string;
}

export interface AssociationSettings {
  checkout: string;
  profileId: string;
  serviceId: string;
  graphId: string;
  verifiedAt: string;
}

export interface ConnectionSettingsRead {
  mode: DesktopMode;
  profiles: ProfileSettings[];
  associations: AssociationSettings[];
  refused: Array<{ file: string; reason: string }>;
}

export type DraftAction = 'view' | 'recordBase' | 'edit' | 'submit' | 'reconcile' | 'rebase' | 'discardRecovery';

export class RemoteGraphBridge {
  constructor(private readonly request: (request: Record<string, unknown>) => Promise<unknown>) {}

  private async call<T>(request: Record<string, unknown>, write: { operationId: string } | null = null): Promise<T> {
    try {
      return (await this.request(request)) as T;
    } catch (err) {
      throw classify(err, write);
    }
  }

  async mode(): Promise<DesktopMode> {
    const answer = await this.call<{ mode?: unknown }>({ op: 'mode' });
    if (answer.mode !== 'direct' && answer.mode !== 'legacy') {
      throw new RemoteGraphError('the bridge answered an unknown desktop mode', 'ORK_REMOTE_BRIDGE', { outcome: 'refused' });
    }
    return answer.mode;
  }

  profiles(): Promise<{ profiles: ProfileSummary[]; refused: Array<{ file: string; reason: string }> }> {
    return this.call({ op: 'profiles' });
  }

  route(target: { checkout: string } | { graph: string }): Promise<RouteAnswer> {
    return this.call({ op: 'route', ...target });
  }

  graphs(profileId: string): Promise<{ serviceId: string; graphs: GraphListing[] }> {
    return this.call({ op: 'graphs', profileId });
  }

  read<T>(ref: RemoteGraphRef, name: OperationName, args: Record<string, unknown> = {}): Promise<GraphRead<T>> {
    return this.call({ op: 'read', profileId: ref.profileId, graphId: ref.graphId, name, args });
  }

  /** A write the page has already stamped with its `operationId` and `expectGeneration`. */
  write<T = Record<string, unknown>>(ref: RemoteGraphRef, name: OperationName, args: Record<string, unknown>): Promise<WriteAnswer<T>> {
    const operationId = String(args.operationId);
    return this.call({ op: 'write', profileId: ref.profileId, graphId: ref.graphId, name, args }, { operationId });
  }

  status(ref: RemoteGraphRef, operationId: string): Promise<GraphRead<{ receipt: Receipt }>> {
    return this.call({ op: 'status', profileId: ref.profileId, graphId: ref.graphId, operationId });
  }

  draft<T = unknown>(ref: RemoteGraphRef, nodeId: string, action: DraftAction, extra: Record<string, unknown> = {}): Promise<T> {
    return this.call({
      op: 'draft',
      profileId: ref.profileId,
      key: { serviceId: ref.serviceId, graphId: ref.graphId, nodeId },
      action,
      ...extra,
    });
  }

  drafts<T = unknown>(ref: { serviceId: string; graphId: string }): Promise<T> {
    return this.call({ op: 'drafts', serviceId: ref.serviceId, graphId: ref.graphId });
  }

  // ── desktop settings (owner ruling D2) ──────────────────────────────

  settings(): Promise<ConnectionSettingsRead> {
    return this.call({ op: 'settings' });
  }

  /** Save a profile: identity, origin and the credential label. The key itself is never sent here. */
  saveProfile(input: { profileId: string; serviceId: string; origin: string; account: string; replace: boolean }): Promise<{ profile: ProfileSettings }> {
    return this.call({ op: 'saveProfile', ...input });
  }

  associate(input: { profileId: string; graphId: string; checkout: string; replace: boolean }): Promise<{
    association: AssociationSettings;
    graph: GraphListing;
  }> {
    return this.call({ op: 'associate', ...input });
  }

  setMode(mode: DesktopMode): Promise<{ mode: DesktopMode; appliesAt: 'next-launch' }> {
    return this.call({ op: 'setMode', mode });
  }

  // ── the stopped-service handover ────────────────────────────────────

  /** Whether `ork handover prepare-drafts` asked this window to flush its drafts at quit. */
  async handover(): Promise<{ captureDrafts: boolean }> {
    const answer = await this.call<{ captureDrafts?: unknown }>({ op: 'handover' });
    return { captureDrafts: answer.captureDrafts === true };
  }

  /** Flush one legacy draft durably to this device. Resolves only once it is on disk. */
  captureDraft(input: {
    checkout: string;
    registration: string;
    nodeId: string;
    text: string | null;
    base: { body: string; bodyVersion: string } | null;
    recoveries: Array<{ text: string; reason: string; code: string | null }>;
    status: string;
    captureId: string;
  }): Promise<{ captured: true; revision: number; checkout: string }> {
    return this.call({ op: 'captureDraft', ...input });
  }
}
