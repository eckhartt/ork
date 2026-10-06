import { useEffect, useSyncExternalStore } from 'react';
import {
  bodyConflictDetails,
  canonicalBody,
  type GraphSnapshot,
  type NodeSnapshot,
} from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { currentRepo } from '../launch/repoScope.js';
import { isRemoteKey } from '../remote/keys.js';
import type {
  RemoteDraftBase,
  RemoteDraftHold,
  RemoteDraftPort,
  RemoteDraftRecord,
  RemoteDraftView,
  RemoteSaveOutcome,
} from '../remote/drafts.js';
import { saveDurably } from '../remote/drafts.js';

/**
 * Unsaved body text lives here, in module scope, rather than inside the
 * editor component.
 *
 * The editor is destroyed by events that have nothing to do with saving —
 * selecting another node, closing the panel, a freeze flipping the document
 * to read-only — and a save can still fail after that (daemon restarting,
 * node frozen underneath us). Keeping the buffer outside React is what makes
 * a rejected save recoverable instead of fatal: the text outlives the view,
 * the retry outlives the panel, and a draft that cannot be saved is
 * resurfaced against the node it belongs to instead of whichever node
 * happens to be on screen.
 *
 * Everything is keyed by node id, so text can never be paired with the wrong
 * node's save — the failure mode the editor's `key` prop guards against.
 */

/** Idle gap between the last keystroke and a save. */
const SAVE_DEBOUNCE_MS = 900;
const RETRY_BASE_MS = 1500;
const RETRY_MAX_MS = 30_000;

/**
 * Rejections that waiting will not turn into a save. Retrying these is noise;
 * they go straight to the user with the text kept.
 */
const PERMANENT = new Set([
  'ORK_FROZEN',
  'ORK_NOT_FOUND',
  'ORK_VALIDATION',
  'ORK_AUTH',
  'ORK_BAD_REQUEST',
  // Waiting changes nothing about a stale precondition: the same base version
  // would be refused every time, so a retry loop would be a spinner over a
  // decision only a person can make (`01M21W85DD`). The text is kept and the
  // draft is surfaced instead.
  'ORK_BODY_CONFLICT',
  // Likewise: a save that named no version will not grow one by waiting. It
  // should be unreachable from here — see runSave — and is listed so that if
  // it ever is reached it fails visibly rather than forever.
  'ORK_PRECONDITION_REQUIRED',
  // The registration this draft was typed in no longer names a checkout the
  // service will serve. Only an explicit Open can answer that, and it makes a
  // *new* registration — so this draft's target is not coming back, and a
  // retry loop would be a spinner against a repository that is gone.
  'ORK_REPO_UNAVAILABLE',
]);

/**
 * Why a save cannot land, in the reader's terms rather than the daemon's.
 *
 * "Deleted, frozen or unavailable targets retain the recovery copy and show
 * the specific reason they cannot save" (specification `01M21RJYQP`,
 * decision 5). The specific reason is the point: the daemon's own prose is
 * written for an agent reading JSON, and a person looking at text they typed
 * needs to be told what happened to the node they typed it into, and what is
 * left of it.
 */
const REASONS: Readonly<Record<string, string>> = {
  ORK_NOT_FOUND:
    'this node is no longer in the graph — it was deleted or renamed elsewhere, so there is ' +
    'nothing left to save into. your text is kept here until you copy or discard it',
  ORK_FROZEN:
    'this node is frozen and no longer accepts edits — your text is kept here until you copy ' +
    'or discard it',
  ORK_VALIDATION:
    'the graph refused this text — your text is kept here until you copy or discard it',
  ORK_REPO_UNAVAILABLE:
    'this repository is unavailable — the checkout it was registered at is gone or has been ' +
    'replaced, so nothing can be saved into it. your text is kept here until you copy or ' +
    'discard it',
  ORK_BODY_CONFLICT:
    'this node was edited elsewhere while you were typing — your text is kept here, ' +
    'unsaved, and the node now shows the other edit',
};

/** The reason for a refusal, in this app's words where it has any. */
function reasonFor(code: string | undefined, err: unknown): string {
  if (code !== undefined && REASONS[code] !== undefined) return REASONS[code]!;
  return (err as Error | null)?.message || 'save failed';
}

/**
 * The one representation both sides compare: canonical body text
 * (`01M21W85DD`). Bodies now arrive canonical from the graph, so this is
 * usually identity; it stays because a document the user is typing in is not,
 * and because "same text" has to mean the same thing here as it does in the
 * version the daemon computes.
 */
export const docText = (body: string): string => canonicalBody(body);

export type SaveState =
  | 'clean'
  | 'dirty'
  | 'saving'
  | 'saved'
  | 'error'
  | 'held'
  /**
   * A migrated graph's draft, durably saved on this device and not yet
   * accepted by the service (`01M44WRMWZ`): it survives a restart, and it is
   * not an accepted graph edit. Distinct from `dirty`, which is typing that
   * is only in memory.
   */
  | 'local'
  /**
   * A migrated graph's save went out and nobody can say whether it landed. It
   * is settled by its original operation's receipt, never resent under a new
   * ID; the text stays here meanwhile.
   */
  | 'unknown'
  /** A migrated graph's draft was accepted by the service (not the same fact as published). */
  | 'accepted'
  /**
   * Reconciliation displaced this draft: the node now shows somebody else's
   * text and the text that lost is held as a recovery copy behind Copy and
   * Discard (`01M21W87H9`). Not an error — nothing is being retried and the
   * editor is usable again — but not clean either, because text the reader
   * typed is still not on disk and nothing but they can decide where it goes.
   */
  | 'recovered';

/**
 * Text the app will not save on its own, kept until the reader says what to do
 * with it.
 *
 * "Otherwise display current stored text and retain the old draft behind Copy
 * / Discard. Copy leaves recovery text available; Discard explicitly removes
 * it. Unresolved recovery copies count as unsaved during close" (specification
 * `01M21RJYQP`, decision 5).
 *
 * It is a separate field from the draft rather than a state of it because both
 * can exist at once: once the editor is showing the stored text the reader can
 * type on top of it, and that new draft has a new base and saves normally,
 * while the displaced text is still here waiting to be copied or discarded.
 *
 * And a node holds a *list* of them, not one. The draft typed on top of the
 * stored text can itself be displaced by a further conflict, and the text that
 * lost the second time is no more the reader's to lose than the text that lost
 * the first. Only Discard removes a copy; a later conflict adds one beside it.
 */
export interface RecoveryCopy {
  /** Which copy this is, for the row's identity and for Discard. */
  id: number;
  /** The text that lost, exactly as it was typed. */
  text: string;
  /** Why it could not be saved, in the reader's terms. */
  reason: string;
  /** The refusal behind it, for the reader who wants the code. */
  code: string | null;
  /** The body that displaced it, so the reader can see what they lost to. */
  displacedBy: string;
  /** A migrated graph's copy: its durable record's own ID, which Discard names. */
  remoteId?: string;
}

export interface DraftStatus {
  state: SaveState;
  /** True while text the user typed is not known to be on disk. */
  pending: boolean;
  error: string | null;
  /** Bumped when the view must be re-seeded from the node body (discard). */
  revision: number;
  /**
   * For a migrated graph: what the save surface says beside the state — the
   * operation an uncertain save is held under, or why a draft is held.
   */
  detail?: string | null;
  /** For a migrated graph: the hold the durable record carries, so the pane can offer the right reconciliation. */
  hold?: RemoteDraftHold['reason'] | null;
}

interface Entry {
  /**
   * The registration this text belongs to, recorded when the entry is made and
   * never changed.
   *
   * It is what the save goes out on: "pending drafts continue saving through
   * their original registration and handle acquisition" (specification
   * `01M21RJYQP`, decision 7). A draft typed in one repository and left unsaved
   * while the reader switches to another must not be saved into the repository
   * that happens to be on screen — node IDs are not unique across repositories,
   * so it would land on a real node, in the wrong graph.
   */
  scope: string;
  nodeId: string;
  /**
   * The unsaved text, once materialized. Typing swaps `read` — a getter over
   * the immutable EditorState of that keystroke — rather than serializing the
   * whole document per keystroke; the string is produced only where it is
   * actually needed (flush, unload, seeding). The state is a value, so the
   * getter outlives its view; materializing on unmount is about not pinning a
   * document tree in memory for every node the user has ever touched.
   */
  pending: string | null;
  read: (() => string) | null;
  /** Text handed to an in-flight save, so a late resolve can tell if it is stale. */
  inflight: string | null;
  /** The in-flight save, so a flush can await one already under way. */
  settling: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  /** Text already accepted by an unload send, so pagehide doesn't repeat it. */
  unloadSent: string | null;
  /**
   * What the daemon stored for our last successful save, and the body it
   * replaced, held until the broadcast catches up. The graph arrives on the
   * websocket ~100ms after the RPC resolves, and in that window the `body`
   * prop is still the pre-save text — seeding a remounted editor from it
   * would silently revert the save and then overwrite it on the next
   * keystroke. See observeBody for how these are retired.
   */
  saved: string | null;
  savedFrom: string | null;
  /**
   * The version of the body this node's draft is written against — the
   * precondition every save from this entry names (`01M21W85DD`).
   *
   * It moves in exactly two places: `observeBody` when the graph's body is
   * adopted as authoritative, and a successful save, which advances it to the
   * version the daemon committed. It deliberately does *not* move while a
   * draft is unsaved, because the whole point of it is to be the version the
   * user's text was written from — advancing it under them would turn every
   * conflict into a silent overwrite.
   */
  base: string | null;
  /** The last body this node was seen to have in the graph. */
  observed: string | null;
  /**
   * Which edit this draft's text belongs to: bumped on every keystroke, never
   * reset.
   *
   * "A draft contains registration, full node ID, base body/version, text,
   * edit generation, and save state. … A successful response acknowledges the
   * sent generation, not newer local edits" (specification `01M21RJYQP`,
   * decision 5). A save records the generation it was sent for and the
   * acknowledgement is matched against it, so an answer for an edit the reader
   * has already moved past cannot report their newer text as saved.
   */
  generation: number;
  /** The generation the in-flight save was sent for, or null when none is. */
  sent: number | null;
  /** The refusal code behind the current error state, if it had one. */
  errorCode: string | null;
  /** Text displaced by reconciliation, oldest first, each kept until Discard. */
  recovery: RecoveryCopy[];
  status: DraftStatus;
  /** Set for a migrated graph's node: its durable record on this device. */
  remote: RemoteEntry | null;
  /**
   * A legacy draft flushed to this device for the handover: the signature of
   * exactly what was captured, so quit counts it saved only while nothing has
   * changed since (`legacyBuffers`, `markCaptured`).
   */
  captured: string | null;
}

/**
 * A migrated graph's draft, as the window mirrors its durable record.
 *
 * The record in ClientPersistence is the truth; this is the last view of it
 * the bridge answered, the persistence revision a local save names, and the
 * server base the editor's text was started from.
 */
interface RemoteEntry {
  persisted: number;
  record: RemoteDraftRecord | null;
  /** The body (and its generation) the reader started typing from, as the stream showed it. */
  base: RemoteDraftBase | null;
  /** Recovery copy IDs, string to row number, so a row keeps its identity across reloads. */
  ids: Map<string, number>;
  /**
   * The local durable step running (a base, a save, a discard): local steps
   * never overlap each other, and none of them ever waits on the network.
   */
  busy: Promise<void> | null;
  /**
   * The network step running (a send, a reconcile, an explicit rebase), in a
   * queue of its own. A save made while one is out is recognised as following
   * this window's own send (`saveDurably`), not as a foreign writer.
   */
  net: Promise<void> | null;
  /** A send is queued behind the running network step; another is not added. */
  submitQueued: boolean;
}

/** Copies are numbered across the store, so a row's key never repeats. */
let nextRecoveryId = 1;

/** The newest copy a node holds, or null. */
const latestRecovery = (entry: Entry): RecoveryCopy | null =>
  entry.recovery.length === 0 ? null : entry.recovery[entry.recovery.length - 1]!;

/**
 * Saves the body against the version it was written from, and answers with the
 * text the daemon actually stored and the version that text is now at.
 *
 * The precondition is not optional (`01M21W85DD`): the daemon refuses a save
 * that names none, and a saver that read the current version for itself would
 * be an unconditional overwrite of the competing edit the precondition exists
 * to protect.
 */
export type DraftSaver = (
  registration: string,
  nodeId: string,
  body: string,
  expectBodyVersion: string,
) => Promise<{ body: string; bodyVersion: string }>;

const CLEAN: DraftStatus = { state: 'clean', pending: false, error: null, revision: 0 };

/**
 * The registration a draft addressed by node alone belongs to: the selected
 * one.
 *
 * Every editor in this window draws the selected repository's canvas, so a
 * `noteEdit` with no registration is that repository's — but a draft, once
 * made, saves through the registration it recorded, whatever is selected by
 * the time the save goes out.
 */
function draftScope(): string {
  return currentRepo() ?? '';
}

/**
 * Every draft, keyed by registration and node.
 *
 * Both halves are load-bearing. Two independent clones can hold nodes with
 * identical IDs — `ROOT` is the same string in every graph — so a map keyed by
 * node alone would hand one repository's unsaved text to another's editor.
 */
const entries = new Map<string, Entry>();

/** The key one node's draft lives under. `\u0000` is deliberately not the
 *  separator: a NUL byte makes a file invisible to `grep`, and this key ends up
 *  in test output and in error messages. */
export function draftKey(scope: string, nodeId: string): string {
  return `${scope}\n${nodeId}`;
}
const listeners = new Set<() => void>();
let saver: DraftSaver | null = null;
let remotePort: RemoteDraftPort | null = null;

/** Drafts needing the user's attention, cached so getSnapshot stays stable. */
export interface StrandedDraft {
  /** The registration the text belongs to, so the reader is offered the right
   *  repository's node and the retry goes back through the right handle. */
  scope: string;
  nodeId: string;
  /**
   * Which of the two shapes of unresolved text this row is.
   *
   * A `draft` is text the app is still willing to save — it failed, and Retry
   * means something. A `recovery` copy is text reconciliation displaced: the
   * node shows somebody else's edit now, and only Copy or Discard resolves it.
   * One node can produce both rows at once, and more than one recovery row,
   * which is why the key carries this and the copy's id.
   */
  kind: 'draft' | 'recovery';
  /** Stable identity for a row: registration, node, kind, and the copy. */
  key: string;
  /** Which recovery copy this row is, for its Discard. Null for a draft row. */
  recoveryId: number | null;
  state: SaveState;
  error: string | null;
  /** Carried so the text stays reachable even when the node is not. */
  text: string;
}
let stranded: StrandedDraft[] = [];

/**
 * What one repository is holding, as the switcher marks it.
 *
 * "Per-repository unsaved/error markers remain visible in the switcher"
 * (specification `01M21RJYQP`, decision 7) — two markers, not one: text that
 * is merely on its way to the daemon is not the same news as text that cannot
 * get there, and a reader deciding whether to close a repository needs to be
 * able to tell them apart from another repository's canvas.
 */
export type DraftMark = 'none' | 'unsaved' | 'error';
let marks: ReadonlyMap<string, DraftMark> = new Map();

const hasText = (entry: Entry): boolean => entry.pending !== null || entry.read !== null;

/** A migrated graph's newest durable text that the service has not accepted: pending, else in flight. */
const remoteText = (entry: Entry): string | null =>
  entry.remote?.record?.pending?.text ?? entry.remote?.record?.inFlight?.text ?? null;

/** Text that is not yet an accepted graph body: typed in memory, or durable on this device only. */
const holdsWork = (entry: Entry): boolean => hasText(entry) || remoteText(entry) !== null;

/** Read through the function: `status` is replaced under every await here. */
const isHeld = (entry: Entry): boolean => entry.status.state === 'held';

/** Pull the text out of the live document. Safe to call at any time. */
function materialize(entry: Entry): string | null {
  if (entry.read) {
    entry.pending = entry.read();
    entry.read = null;
  }
  return entry.pending;
}

function recomputeStranded(): void {
  const next: StrandedDraft[] = [];
  for (const entry of entries.values()) {
    const { state, error } = entry.status;
    // The recovery copies first, oldest first: they are the older text, and
    // the rows that cannot go away on their own.
    for (const copy of entry.recovery) {
      next.push({
        scope: entry.scope,
        nodeId: entry.nodeId,
        kind: 'recovery',
        key: `${draftKey(entry.scope, entry.nodeId)}\nrecovery\n${copy.id}`,
        recoveryId: copy.id,
        state: 'recovered',
        error: copy.reason,
        text: copy.text,
      });
    }
    if (state !== 'error' && state !== 'held' && state !== 'unknown') continue;
    next.push({
      scope: entry.scope,
      nodeId: entry.nodeId,
      kind: 'draft',
      key: `${draftKey(entry.scope, entry.nodeId)}\ndraft`,
      recoveryId: null,
      state,
      error,
      text: materialize(entry) ?? remoteText(entry) ?? '',
    });
  }
  const same =
    next.length === stranded.length &&
    next.every((d, i) => {
      const previous = stranded[i]!;
      return (
        d.key === previous.key &&
        d.state === previous.state &&
        d.error === previous.error &&
        d.text === previous.text
      );
    });
  if (!same) stranded = next;
}

/** The switcher's per-repository markers, recomputed with the stranded list. */
function recomputeMarks(): void {
  const next = new Map<string, DraftMark>();
  for (const entry of entries.values()) {
    const { state } = entry.status;
    const stuck = state === 'error' || state === 'held' || state === 'unknown' || entry.recovery.length > 0;
    const mark: DraftMark = stuck ? 'error' : holdsWork(entry) ? 'unsaved' : 'none';
    if (mark === 'none') continue;
    // Error wins: a repository holding both has the news the reader acts on.
    if (mark === 'error' || next.get(entry.scope) === undefined) next.set(entry.scope, mark);
  }
  const same =
    next.size === marks.size && [...next].every(([scope, mark]) => marks.get(scope) === mark);
  if (!same) marks = next;
}

function notify(): void {
  recomputeStranded();
  recomputeMarks();
  for (const listener of listeners) listener();
}

function entryFor(nodeId: string, scope: string = draftScope()): Entry {
  const key = draftKey(scope, nodeId);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      scope,
      nodeId,
      pending: null,
      read: null,
      inflight: null,
      settling: null,
      timer: null,
      attempts: 0,
      unloadSent: null,
      saved: null,
      savedFrom: null,
      base: null,
      observed: null,
      generation: 0,
      sent: null,
      errorCode: null,
      recovery: [],
      status: CLEAN,
      remote: isRemoteKey(scope)
        ? { persisted: 0, record: null, base: null, ids: new Map(), busy: null, net: null, submitQueued: false }
        : null,
      captured: null,
    };
    entries.set(key, entry);
  }
  return entry;
}

/** One node's draft in one repository, or undefined. */
function entryAt(nodeId: string, scope: string = draftScope()): Entry | undefined {
  return entries.get(draftKey(scope, nodeId));
}

function publish(
  entry: Entry,
  state: SaveState,
  error: string | null = null,
  reseed = false,
  extra: { detail?: string | null; hold?: RemoteDraftHold['reason'] | null } = {},
): void {
  const previous = entry.status;
  const next: DraftStatus = {
    state,
    // An unresolved recovery copy is text the reader typed that is not on
    // disk, whatever the live draft is doing. A migrated graph's copies are
    // on disk — in the durable record — so only memory-only typing counts.
    pending: entry.remote !== null ? hasText(entry) : hasText(entry) || entry.recovery.length > 0,
    error,
    revision: previous.revision + (reseed ? 1 : 0),
    ...(entry.remote !== null ? { detail: extra.detail ?? null, hold: extra.hold ?? null } : {}),
  };
  // Typing republishes 'dirty' on every keystroke; identical statuses must
  // not churn subscriber identity or the panel re-renders per character.
  if (
    next.state === previous.state &&
    next.pending === previous.pending &&
    next.error === previous.error &&
    next.revision === previous.revision &&
    (next.detail ?? null) === (previous.detail ?? null) &&
    (next.hold ?? null) === (previous.hold ?? null)
  ) {
    return;
  }
  entry.status = next;
  notify();
}

function arm(entry: Entry, ms: number): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void flushDraft(entry.nodeId, entry.scope);
  }, ms);
}

function disarm(entry: Entry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/**
 * The user typed. Coalesced: the save fires once the keystrokes stop, and the
 * document is only serialized when that happens rather than per keystroke.
 */
export function noteEdit(nodeId: string, read: () => string): void {
  const entry = entryFor(nodeId);
  entry.read = read;
  entry.pending = null;
  entry.attempts = 0;
  // A new edit, so a save already out is answering for an older one.
  entry.generation += 1;
  if (isHeld(entry)) {
    publish(entry, 'held', entry.status.error);
    return;
  }
  publish(entry, 'dirty');
  arm(entry, SAVE_DEBOUNCE_MS);
}

/**
 * Take the text out of the document as the view holding it goes away, so a
 * closed panel leaves a plain string behind rather than a retained CodeMirror
 * document.
 */
export function materializeDraft(nodeId: string, at?: string): void {
  const entry = entryAt(nodeId, at);
  if (entry) materialize(entry);
}

async function runSave(entry: Entry, text: string): Promise<void> {
  if (entry.remote !== null) return runRemoteSave(entry, text);
  // The version this text was written against. Absent means nothing ever told
  // this entry what body it started from, which the editor cannot happen
  // through — observeBody runs before the first keystroke — and which must
  // never become "save unconditionally".
  const base = entry.base;
  if (base === null) {
    publish(entry, 'error', 'this editor does not know which body it is replacing — reopen the node');
    return;
  }
  // Which edit this save is for. The answer acknowledges *this* generation:
  // anything the reader typed after it is a newer edit that this save's
  // success says nothing about (specification `01M21RJYQP`, decision 5).
  const generation = entry.generation;
  entry.inflight = text;
  entry.sent = generation;
  publish(entry, 'saving');
  try {
    if (!saver) throw new Error('no connection to the daemon');
    const committed = await saver(entry.scope, entry.nodeId, text, base);
    const stored = docText(committed.body);
    // Two guards, and they answer different questions. `sent` says whether
    // this is still the save this entry is waiting on — a late answer from an
    // abandoned one must mark nothing, in this repository or any other, since
    // every entry is its own object under its own registration. `inflight`
    // says whether the text it carried is still the text that was sent.
    if (entry.sent !== generation || entry.inflight !== text) return;
    entry.inflight = null;
    entry.sent = null;
    entry.attempts = 0;
    entry.errorCode = null;
    // The committed version is what the next save from this draft replaces.
    entry.base = committed.bodyVersion;
    // Remember what landed until the graph reflects it; observeBody retires it.
    entry.saved = stored;
    entry.savedFrom = entry.observed;
    if (hasText(entry) && materialize(entry) !== stored) {
      // Typed again while the save was in flight: the newer text is unsaved.
      // The acknowledgement was for `generation`, and the reader has moved on.
      if (isHeld(entry)) return;
      publish(entry, 'dirty');
      arm(entry, SAVE_DEBOUNCE_MS);
      return;
    }
    // Landed. A hold (see holdDraft) is moot once the text is durable.
    entry.pending = null;
    entry.read = null;
    entry.unloadSent = null;
    publish(entry, 'saved');
  } catch (err) {
    if (entry.sent !== generation || entry.inflight !== text) return;
    entry.inflight = null;
    entry.sent = null;
    entry.attempts += 1;
    if (isHeld(entry)) return; // froze mid-flight; keep the hold
    const code = (err as { code?: string }).code;
    const message = reasonFor(code, err);
    entry.errorCode = code ?? null;
    // A conflict is not a failure of the connection or of the text — it is
    // somebody else's edit, and the refusal carries it. Reconcile against it
    // here rather than waiting for the graph to catch up: the competing text
    // arrived with the refusal, and one round trip later it could have moved
    // again (`01M21W87H9`).
    if (code === 'ORK_BODY_CONFLICT') {
      const details = bodyConflictDetails(err);
      if (details !== null) {
        reconcile(entry, details.body, details.bodyVersion, message, code);
        return;
      }
    }
    publish(entry, 'error', message);
    if (!code || !PERMANENT.has(code)) {
      arm(entry, Math.min(RETRY_BASE_MS * 2 ** (entry.attempts - 1), RETRY_MAX_MS));
    }
  }
}


// ── migrated graphs: the durable record is the draft ─────────────────────

/**
 * Why a migrated graph's draft is held, in the reader's terms. The record
 * keeps the code; this is what the pane says beside the text it is holding.
 */
const HOLD_REASONS: Readonly<Record<RemoteDraftHold['reason'], string>> = {
  conflict:
    'this node was edited elsewhere — your text is kept here, unsaved; choose whether to keep it or use the current text',
  'base-changed':
    'this node changed on the service since you started — your text is kept here, unsaved; choose whether to keep it or use the current text',
  'generation-changed':
    "the service's authority changed (a restore or transfer) — your text is kept here and nothing was resent; reconcile it against the current body",
  frozen: 'this node is frozen and no longer accepts edits — your text is kept here until you copy or discard it',
  missing: 'this node is no longer in the graph — your text is kept here until you copy or discard it',
  suspended: 'this graph is suspended on the service — your text is kept here and will be sent once access returns',
  access: 'this device has no working access to the service (missing or revoked key) — your text is kept here, not discarded',
  refused: 'the service refused this text — it is kept here until you copy or discard it',
};

/** What a migrated graph's copy is called on its row. */
const COPY_REASONS: Readonly<Record<string, string>> = {
  'stale-writer': 'saved over by another window or the CLI while you typed — kept as a recovery copy',
  conflict: 'refused because the node was edited elsewhere — kept as a recovery copy',
  'base-changed': 'the node changed on the service before this could be sent — kept as a recovery copy',
  'generation-changed': "the service's authority changed before this could be sent — kept as a recovery copy",
  'unresolved-send': 'a save whose outcome was never settled — kept, with its operation ID, as a recovery copy',
  replaced: 'replaced during reconciliation — kept as a recovery copy',
};

const REMOTE_RETRY_BASE_MS = 2000;
const REMOTE_RETRY_MAX_MS = 30_000;

/** Wire the store to a migrated graph's durable drafts. Null disconnects it. */
export function setRemoteDraftPort(next: RemoteDraftPort | null): void {
  remotePort = next;
}

/** Take the record the bridge answered as this entry's truth, and its copies as rows. */
function adoptRecord(entry: Entry, view: RemoteDraftView): void {
  const remote = entry.remote!;
  // An older answer never replaces a newer record this window has already seen.
  if (view.revision < remote.persisted) return;
  remote.persisted = view.revision;
  remote.record = view.record;
  const record = view.record;
  if (record === null) {
    entry.recovery = [];
    return;
  }
  entry.base = record.base.bodyVersion;
  entry.recovery = record.recoveries.map((copy) => {
    let id = remote.ids.get(copy.id);
    if (id === undefined) {
      id = nextRecoveryId++;
      remote.ids.set(copy.id, id);
    }
    return {
      id,
      text: copy.text,
      reason: COPY_REASONS[copy.reason] ?? `kept as a recovery copy (${copy.reason})`,
      code: null,
      displacedBy: record.hold?.current?.body ?? record.base.body,
      remoteId: copy.id,
    };
  });
}

/** Say what the record says. Memory-only typing comes first: it is not saved anywhere yet. */
function publishRemote(entry: Entry, note: string | null = null, reseed = false): void {
  const record = entry.remote!.record;
  const latest = latestRecovery(entry);
  if (hasText(entry)) {
    publish(entry, entry.status.state === 'error' ? 'error' : 'dirty', entry.status.state === 'error' ? entry.status.error : null, reseed);
    return;
  }
  if (record === null) {
    publish(entry, latest === null ? 'clean' : 'recovered', latest?.reason ?? null, reseed);
    return;
  }
  if (record.hold !== null) {
    publish(entry, 'held', HOLD_REASONS[record.hold.reason] ?? record.hold.message, reseed, {
      detail: `${record.hold.code}: ${record.hold.message}`,
      hold: record.hold.reason,
    });
    return;
  }
  if (record.inFlight !== null) {
    const { operationId } = record.inFlight;
    if (record.inFlight.state === 'unknown') {
      publish(entry, 'unknown', `the outcome of save ${operationId} is unknown — it is settled by its receipt, never resent under a new ID`, reseed, {
        detail: `operation ${operationId}`,
      });
    } else {
      publish(entry, 'saving', null, reseed, { detail: `operation ${operationId}` });
    }
    return;
  }
  if (record.pending !== null) {
    publish(entry, 'local', null, reseed, { detail: note ?? 'saved on this device — not yet accepted by the service' });
    return;
  }
  if (latest !== null) {
    publish(entry, 'recovered', latest.reason, reseed);
    return;
  }
  publish(entry, record.acceptedLocalRevision > 0 ? 'accepted' : 'clean', null, reseed, {
    detail: record.acceptedLocalRevision > 0 ? 'accepted by the service' : null,
  });
}

/** Queue a step behind the one in `slot`, and keep the slot pointing at the newest. */
function queued(remote: RemoteEntry, slot: 'busy' | 'net', step: () => Promise<void>): Promise<void> {
  const run = (remote[slot] ?? Promise.resolve()).then(step, step);
  const settled = run.catch(() => {});
  remote[slot] = settled;
  void settled.then(() => {
    if (remote[slot] === settled) remote[slot] = null;
  });
  return run;
}

/**
 * One local durable step at a time per draft. Only local writes go here, so
 * what a node switch, a close or a quit waits for is this device's disk —
 * never a send that may take its full request timeout to answer.
 */
function chain(entry: Entry, step: () => Promise<void>): Promise<void> {
  return queued(entry.remote!, 'busy', step);
}

/** One network step at a time per draft (send, reconcile, rebase), beside the local queue. */
function netChain(entry: Entry, step: () => Promise<void>): Promise<void> {
  return queued(entry.remote!, 'net', step);
}

function remoteBackoff(entry: Entry): number {
  return Math.min(REMOTE_RETRY_BASE_MS * 2 ** Math.max(0, entry.attempts - 1), REMOTE_RETRY_MAX_MS);
}

/** Come back to an unsettled draft later — reconcile settles it by receipt; it never sends under a new ID. */
function armReconcile(entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void reconcileRemoteDraft(entry.nodeId, entry.scope);
  }, remoteBackoff(entry));
}

/**
 * Make `text` durable on this device, then send it.
 *
 * Resolves once the text is durable (or the durable save failed): that is
 * what a node switch, a close or a quit must wait for. The send goes on in
 * the background through the same chain, under an operation ID recorded in
 * the draft before the request leaves.
 */
async function runRemoteSave(entry: Entry, text: string): Promise<void> {
  const remote = entry.remote!;
  const port = remotePort;
  const edit = entry.generation;
  entry.inflight = text;
  entry.sent = edit;
  if (port === null) {
    entry.inflight = null;
    entry.sent = null;
    publish(entry, 'error', 'this window has no bridge to the service — your text is kept here, unsaved');
    return;
  }
  let durable = false;
  await chain(entry, async () => {
    try {
      const record = remote.record;
      const settled = record !== null && record.pending === null && record.inFlight === null && record.hold === null;
      if (remote.persisted === 0 || (settled && remote.base !== null && record!.base.bodyVersion !== remote.base.bodyVersion)) {
        // The server state this text was started from: a new record, or a settled one fast-forwarded to it.
        if (remote.base === null) throw Object.assign(new Error('this editor does not know which body it is replacing — reopen the node'), { code: 'ORK_DRAFT_NO_BASE' });
        adoptRecord(entry, (await port.recordBase(entry.scope, entry.nodeId, remote.base)).view);
      }
      // A send of this draft may be out on the network queue meanwhile; its own
      // steps advance the revision without being another writer.
      const saved = await saveDurably(port, entry.scope, entry.nodeId, text, remote.record, remote.persisted);
      adoptRecord(entry, saved.view);
      entry.inflight = null;
      entry.sent = null;
      entry.attempts = 0;
      entry.errorCode = null;
      if (saved.outcome === 'stale') {
        // Another window or the CLI saved this draft first. Its text stands;
        // this text is a recovery copy in the record now, and the editor reloads.
        if (entry.generation === edit) {
          entry.pending = null;
          entry.read = null;
        }
        publishRemote(entry, null, true);
        return;
      }
      durable = true;
      if (entry.generation === edit) {
        entry.pending = null;
        entry.read = null;
        entry.unloadSent = null;
      }
      publishRemote(entry);
    } catch (err) {
      entry.inflight = null;
      entry.sent = null;
      entry.attempts += 1;
      const code = (err as { code?: string }).code ?? null;
      entry.errorCode = code;
      // Nothing was saved on this device: say so, keep the text in memory, try again.
      publish(entry, 'error', `not saved on this device (${(err as Error).message}) — your text is kept here, unsaved`);
      if (code !== 'ORK_DRAFT_NO_BASE') arm(entry, remoteBackoff(entry));
    }
  });
  if (!durable) return;
  if (hasText(entry)) {
    // Typed again while the save ran: that text is still only in memory.
    publish(entry, 'dirty');
    arm(entry, SAVE_DEBOUNCE_MS);
  }
  void submitRemote(entry);
}

/**
 * Send what the record holds, and settle the record from the answer — on the
 * network queue. A send already waiting there picks up whatever is pending
 * when it runs, so a second one is not queued.
 */
function submitRemote(entry: Entry): Promise<void> {
  const remote = entry.remote!;
  if (remote.submitQueued) return remote.net ?? Promise.resolve();
  remote.submitQueued = true;
  return netChain(entry, () => {
    remote.submitQueued = false;
    return remoteStep(entry, 'submit');
  });
}

async function remoteStep(entry: Entry, kind: 'submit' | 'reconcile'): Promise<void> {
  const port = remotePort;
  if (port === null) return;
  let outcome: RemoteSaveOutcome;
  try {
    outcome = kind === 'submit' ? await port.submit(entry.scope, entry.nodeId) : await port.reconcile(entry.scope, entry.nodeId);
  } catch (err) {
    // The bridge itself failed. Whatever was recorded before the send is in
    // the record; read it rather than guess.
    try {
      adoptRecord(entry, await port.view(entry.scope, entry.nodeId));
    } catch {
      /* the record is unreadable from here right now; it is still on disk */
    }
    entry.attempts += 1;
    publishRemote(entry, `saved on this device — could not reach the service (${(err as Error).message})`);
    armReconcile(entry);
    return;
  }
  adoptRecord(entry, outcome.view);
  switch (outcome.outcome) {
    case 'accepted': {
      entry.attempts = 0;
      const record = outcome.view.record;
      if (record !== null) {
        // What the service committed, held until the stream shows it — and the
        // base the next text is written against, never the older body on screen.
        entry.saved = record.base.body;
        entry.savedFrom = entry.observed;
        entry.remote!.base = { ...record.base };
      }
      publishRemote(entry);
      // Newer text was saved while this one was out: it goes next, under its own new ID.
      if (outcome.newerPending) void submitRemote(entry);
      return;
    }
    case 'local':
      if (outcome.reason === 'offline') {
        entry.attempts += 1;
        publishRemote(entry, 'saved on this device — the service could not be reached; it is sent when the connection returns');
        armReconcile(entry);
      } else publishRemote(entry);
      return;
    case 'pending':
    case 'unknown':
      entry.attempts += 1;
      publishRemote(entry);
      armReconcile(entry);
      return;
    case 'conflict':
    case 'held':
      entry.attempts = 0;
      publishRemote(entry);
      return;
  }
}

/**
 * Reconnect for one draft: its in-flight save settled by its original
 * receipt, the base compared with the current body, and only a
 * same-generation, unmoved draft sent. Never a fresh ID for an uncertain save.
 */
export function reconcileRemoteDraft(nodeId: string, at?: string): Promise<void> {
  const entry = entryAt(nodeId, at);
  if (entry === undefined || entry.remote === null || entry.remote.record === null) return Promise.resolve();
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  return netChain(entry, () => remoteStep(entry, 'reconcile'));
}

/**
 * The window opened a migrated graph: bring back every draft this device holds
 * for it — pending text, uncertain saves, holds and recovery copies — before
 * anything is drawn over defaults.
 */
export async function loadRemoteDrafts(scope: string): Promise<void> {
  const port = remotePort;
  if (port === null || !isRemoteKey(scope)) return;
  const stored = await port.list(scope);
  for (const { revision, record } of stored) {
    const entry = entryFor(record.nodeId, scope);
    adoptRecord(entry, { revision, record, status: 'none' });
    entry.observed ??= record.base.body;
    entry.remote!.base ??= { ...record.base };
    publishRemote(entry, null, true);
  }
  notify();
}

/** The graph is live again: reconcile every draft of it that is not settled. */
export function reconcileRemoteScope(scope: string): Promise<void> {
  const unsettled = [...entries.values()].filter((entry) => {
    const record = entry.remote?.record ?? null;
    return entry.scope === scope && record !== null && (record.pending !== null || record.inFlight !== null || record.hold !== null);
  });
  return Promise.all(unsettled.map((entry) => reconcileRemoteDraft(entry.nodeId, entry.scope))).then(() => {});
}

/**
 * Explicit reconciliation of a held draft. `theirs` moves the draft onto the
 * current server body and keeps this text as a recovery copy; `mine` moves it
 * onto the current base and keeps this text pending, to be sent against it.
 * Nothing is lost either way, and nothing happens without the reader asking.
 */
export async function rebaseRemoteDraft(nodeId: string, choice: 'theirs' | 'mine', at?: string): Promise<void> {
  const entry = entryAt(nodeId, at);
  const port = remotePort;
  if (entry === undefined || entry.remote === null || port === null) return;
  disarm(entry);
  // An explicit reconciliation reads the service, so it runs on the network queue.
  await netChain(entry, async () => {
    try {
      if (choice === 'mine') {
        adoptRecord(entry, await port.rebase(entry.scope, entry.nodeId));
      } else {
        const current = entry.remote!.record?.hold?.current?.body ?? entry.observed ?? undefined;
        let view = await port.rebase(entry.scope, entry.nodeId, current);
        adoptRecord(entry, view);
        // The service moved again before the rebase read it: what is pending now is
        // an older server text, not anything the reader typed — drop it.
        if (view.record?.pending && current !== undefined && view.record.pending.text === current) {
          view = (await port.edit(entry.scope, entry.nodeId, view.record.base.body, view.revision)).view;
          adoptRecord(entry, view);
        }
      }
      entry.attempts = 0;
      entry.saved = null;
      entry.savedFrom = null;
      const rebased = entry.remote!.record;
      if (rebased !== null) entry.remote!.base = { ...rebased.base };
      publishRemote(entry, null, true);
    } catch (err) {
      publish(entry, 'held', `could not reconcile this draft (${(err as Error).message}) — your text is kept here`, false, {
        detail: (err as { code?: string }).code ?? null,
        hold: entry.remote!.record?.hold?.reason ?? null,
      });
    }
  });
  if (choice === 'mine') void submitRemote(entry);
}

/**
 * What comparing a draft with the stored body decides.
 *
 * "After conflict/reconnect, compare canonical representations: stored text
 * equal to draft means saved; stored version equal to base allows conditional
 * autosave; otherwise display current stored text and retain the old draft
 * behind Copy / Discard" (specification `01M21RJYQP`, decision 5).
 */
export type ReconcileOutcome =
  /** The stored text *is* the draft: somebody stored it, so it is saved. */
  | 'saved'
  /** Nothing has moved past this draft's base: a conditional save can resume. */
  | 'resume'
  /** The stored text is newer and different: it is shown, the draft is kept. */
  | 'recovered'
  /** Nothing to reconcile — no text here. */
  | 'clean';

/**
 * Put one draft beside what the graph actually stores, and decide.
 *
 * The comparison is over canonical representations on both sides (`docText`),
 * because that is the representation the version is computed over: text that
 * differs only by a trailing newline is the same body, and telling the reader
 * they lost an edit to it would be a lie.
 */
function reconcile(
  entry: Entry,
  storedBody: string,
  storedVersion: string,
  reason: string,
  code: string | null,
): ReconcileOutcome {
  const body = docText(storedBody);
  const text = materialize(entry);
  const displaced = entry.observed;
  entry.observed = body;
  if (text === null) {
    // Nothing typed here. Adopt what is stored, so the next draft is written
    // against it.
    entry.base = storedVersion;
    return 'clean';
  }
  if (text === body) {
    // The stored text is this draft. However it got there — our own save whose
    // answer was lost, an identical edit elsewhere — the text the reader typed
    // is on disk, and calling it unsaved would send them looking for an edit
    // they have not lost.
    disarm(entry);
    entry.pending = null;
    entry.read = null;
    entry.inflight = null;
    entry.sent = null;
    entry.unloadSent = null;
    entry.attempts = 0;
    entry.errorCode = null;
    entry.base = storedVersion;
    entry.saved = body;
    entry.savedFrom = displaced;
    publish(entry, 'saved');
    return 'saved';
  }
  if (storedVersion === entry.base) {
    // The stored body is still exactly what this draft was written against, so
    // the precondition it names is current again and an ordinary conditional
    // autosave can carry it. Nothing is displaced and nothing is shown.
    entry.attempts = 0;
    entry.errorCode = null;
    publish(entry, 'dirty');
    arm(entry, SAVE_DEBOUNCE_MS);
    return 'resume';
  }
  // The node moved somewhere this draft cannot be saved onto without throwing
  // away the edit that got there first. Show that edit and keep this text —
  // beside any copy already waiting, never in its place: a draft typed on the
  // stored text and displaced again is a second loss, not a replacement of the
  // first, and only Discard takes a copy away.
  disarm(entry);
  if (latestRecovery(entry)?.text !== text) {
    entry.recovery.push({ id: nextRecoveryId++, text, reason, code, displacedBy: body });
  }
  entry.pending = null;
  entry.read = null;
  entry.inflight = null;
  entry.sent = null;
  entry.unloadSent = null;
  entry.attempts = 0;
  entry.errorCode = null;
  entry.base = storedVersion;
  // The stored body is what a (re)mounting editor seeds from until the graph
  // broadcast catches up — the conflict's own reply is ahead of it.
  entry.saved = body;
  entry.savedFrom = displaced;
  publish(entry, 'recovered', reason, true);
  return 'recovered';
}

/**
 * Reconcile one draft against a body the caller has in hand.
 *
 * The two callers are the conflict — which arrives carrying the competing body
 * — and a fresh snapshot, which is how a reconnect gets here.
 */
export function reconcileDraft(
  nodeId: string,
  stored: { body: string; bodyVersion: string },
  at?: string,
): ReconcileOutcome {
  const entry = entryAt(nodeId, at);
  if (!entry) return 'clean';
  return reconcile(
    entry,
    stored.body,
    stored.bodyVersion,
    REASONS.ORK_BODY_CONFLICT!,
    'ORK_BODY_CONFLICT',
  );
}

/**
 * Reconcile a repository's stranded drafts against a fresh snapshot.
 *
 * This is the reconnect half of decision 5's rule, and it is driven from the
 * snapshot rather than from the editor because the draft that needs it is
 * usually not the one on screen: "reconnect creates a new session, reacquires
 * each subscribed repository, and takes new snapshots" (decision 4), and the
 * text left stranded by whatever the disconnect interrupted may belong to a
 * node in another tab, or in a repository the reader is not looking at.
 *
 * Only drafts the app has stopped saving are reconciled. A draft still being
 * typed is never touched by an arriving body — that rule predates this one and
 * is what stops a broadcast overwriting a half-written sentence.
 */
export function reconcileFromSnapshot(registration: string, snapshot: GraphSnapshot): void {
  // A migrated graph's drafts reconcile through their durable records (`reconcileRemoteScope`).
  if (isRemoteKey(registration)) return;
  const stuck = [...entries.values()].filter(
    (entry) =>
      entry.scope === registration &&
      entry.status.state === 'error' &&
      // Only a draft the graph has already refused *for this reason*. A draft
      // stranded by a freeze or a deletion has no competing text to be
      // reconciled with, and a transient failure retries on its own — and its
      // retry, naming the same base, either commits or arrives here as a
      // conflict. Reconciling those from every snapshot would re-arm a save
      // the daemon has already answered.
      entry.errorCode === 'ORK_BODY_CONFLICT' &&
      hasText(entry),
  );
  if (stuck.length === 0) return;
  const byId = new Map(snapshot.nodes.map((node) => [node.fm.id, node]));
  for (const entry of stuck) {
    const node = byId.get(entry.nodeId);
    // A node that is not in the snapshot is not a reconciliation: there is no
    // stored text to compare with, and the draft keeps saying so.
    if (node === undefined) continue;
    reconcile(entry, node.body, node.bodyVersion, REASONS.ORK_BODY_CONFLICT!, 'ORK_BODY_CONFLICT');
  }
}

/**
 * Save now instead of waiting out the debounce — node switch, panel close, or
 * an explicit retry. Never rejects and never drops the text: a failed save
 * leaves it here, to be retried or shown to the user. Resolves when the node
 * is settled, including when the wait is on a save already in flight, so
 * callers that must not race the process going away can await it.
 */
export function flushDraft(nodeId: string, at?: string): Promise<void> {
  const entry = entryAt(nodeId, at);
  if (!entry) return Promise.resolve();
  disarm(entry);
  if (entry.settling) return entry.settling;
  const text = materialize(entry);
  if (text === null) {
    // A migrated graph's text already durable on this device: send it, without holding anyone up.
    if (entry.remote !== null && entry.remote.record?.pending && !entry.remote.record.hold && !entry.remote.record.inFlight) {
      void submitRemote(entry);
    }
    return Promise.resolve();
  }
  if (isHeld(entry) && entry.remote === null) return Promise.resolve();
  const settling = runSave(entry, text).finally(() => {
    entry.settling = null;
  });
  entry.settling = settling;
  return settling;
}

/**
 * Save everything outstanding and resolve once it has settled — the desktop
 * shell awaits this before it lets the window go. Two passes: the first
 * drains any save already in flight, the second catches text typed while that
 * one was running. Bounded on purpose; a wedged daemon must not hold quit.
 */
export async function flushAllDrafts(at?: string): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    const outstanding = [...entries.values()].filter(
      (entry) =>
        // A migrated graph's held text is still made durable: holding stops the send, not the save.
        hasText(entry) && (!isHeld(entry) || entry.remote !== null) && (at === undefined || entry.scope === at),
    );
    if (outstanding.length === 0) return;
    await Promise.all(outstanding.map((entry) => flushDraft(entry.nodeId, entry.scope)));
  }
}

/**
 * What one repository still has unsaved, as the words a close failure is
 * reported with — or null when it has nothing.
 *
 * "Closing a repository first flushes its drafts and pending view state.
 * Failure keeps it open with Retry and the specific problem" (specification
 * `01M21RJYQP`, decision 7). This is that specific problem: a draft that is
 * held or errored, or text that is simply still unsaved after the flush.
 */
export function unsavedIn(at: string): string | null {
  let mine = [...entries.values()].filter((entry) => entry.scope === at);
  if (isRemoteKey(at)) {
    // A migrated graph's durable text and recovery copies are on this device and
    // come back on reopen; only typing that never became durable is unsaved.
    const memory = mine.filter((entry) => hasText(entry));
    if (memory.length === 0) return null;
    const failed = memory.find((entry) => entry.status.state === 'error');
    if (failed !== undefined) return failed.status.error;
    return memory.length === 1 ? 'one draft is not yet saved on this device' : `${memory.length} drafts are not yet saved on this device`;
  }
  // An unresolved recovery copy is unsaved text too, and it is the one kind a
  // flush can never clear: "unresolved recovery copies count as unsaved during
  // close" (specification `01M21RJYQP`, decision 5). It is reported first
  // because it is the one the reader has to answer by hand.
  // Text the handover flushed to this device, unchanged since, is saved there.
  const capturedNow = (entry: Entry): boolean => entry.captured !== null && entry.captured === bufferSignature(entry);
  mine = mine.filter((entry) => !capturedNow(entry));
  const recovering = mine.flatMap((entry) => entry.recovery);
  if (recovering.length > 0) {
    return recovering.length === 1
      ? `${recovering[0]!.reason} — copy it or discard it before closing`
      : `${recovering.length} drafts are waiting to be copied or discarded`;
  }
  const outstanding = mine.filter((entry) => hasText(entry));
  if (outstanding.length === 0) return null;
  const failed = outstanding.find((entry) => entry.status.error !== null);
  if (failed !== undefined) return failed.status.error;
  return outstanding.length === 1
    ? 'one draft is still unsaved'
    : `${outstanding.length} drafts are still unsaved`;
}

// ── the stopped-service handover ────────────────────────────────────────

/**
 * One legacy window buffer, as the handover flushes it to this device
 * (specification `01M44SZ5ZZ` §8: "Flush current in-memory drafts through
 * the new persistence interface before closing the old application").
 *
 * Every non-migrated entry holding anything the reader typed — pending text
 * (materialized from the live document), held or errored text, and every
 * in-memory recovery copy. `base` is the body the text was typed against,
 * where this window knows it; the flush re-derives its version and records
 * none rather than a wrong one.
 */
export interface LegacyBuffer {
  scope: string;
  nodeId: string;
  text: string | null;
  base: { body: string; bodyVersion: string } | null;
  recoveries: Array<{ text: string; reason: string; code: string | null }>;
  status: string;
  /** What exactly was read, so a later keystroke makes it unsaved again. */
  signature: string;
}

function bufferSignature(entry: Entry): string {
  return JSON.stringify([entry.read !== null ? entry.read() : entry.pending, entry.recovery.map((r) => [r.id, r.text])]);
}

/** Every legacy buffer this window holds work in, text materialized. */
export function legacyBuffers(): LegacyBuffer[] {
  const out: LegacyBuffer[] = [];
  for (const entry of entries.values()) {
    if (entry.remote !== null || isRemoteKey(entry.scope)) continue;
    const text = materialize(entry);
    if (text === null && entry.recovery.length === 0) continue;
    const body = entry.saved ?? entry.observed;
    out.push({
      scope: entry.scope,
      nodeId: entry.nodeId,
      text,
      base: body !== null && entry.base !== null ? { body, bodyVersion: entry.base } : null,
      recoveries: entry.recovery.map((r) => ({ text: r.text, reason: r.reason, code: r.code })),
      status: entry.status.state,
      signature: bufferSignature(entry),
    });
  }
  return out;
}

/** Record that exactly this buffer is durable on this device now. */
export function markCaptured(scope: string, nodeId: string, signature: string): void {
  const entry = entries.get(draftKey(scope, nodeId));
  if (entry === undefined) return;
  entry.captured = signature;
}

/** The newest recovery copy one node is holding in one repository, if any. */
export function recoveryOf(nodeId: string, at?: string): RecoveryCopy | null {
  const entry = entryAt(nodeId, at);
  return entry === undefined ? null : latestRecovery(entry);
}

/** Every recovery copy one node is holding in one repository, oldest first. */
export function recoveriesOf(nodeId: string, at?: string): readonly RecoveryCopy[] {
  return entryAt(nodeId, at)?.recovery ?? [];
}

/**
 * Drop a recovery copy — the explicit half of Copy / Discard.
 *
 * Copy has no counterpart here on purpose: "Copy leaves recovery text
 * available; Discard explicitly removes it" (specification `01M21RJYQP`,
 * decision 5). Putting the text on the clipboard is not a decision about the
 * text, and a Copy that also cleared it would lose it for anyone who copied to
 * read it somewhere else and then changed their mind.
 *
 * `id` names the copy, as the banner's rows do. Without one, every copy the
 * node holds goes: that is the shape a caller with one copy has always used,
 * and a caller with several says which.
 */
export function discardRecovery(nodeId: string, at?: string, id?: number): void {
  const entry = entryAt(nodeId, at);
  if (!entry || entry.recovery.length === 0) return;
  if (entry.remote !== null) {
    const port = remotePort;
    const targets = entry.recovery.filter((copy) => id === undefined || copy.id === id);
    if (port === null) return;
    void chain(entry, async () => {
      for (const copy of targets) {
        if (copy.remoteId === undefined) continue;
        try {
          adoptRecord(entry, await port.discardRecovery(entry.scope, entry.nodeId, copy.remoteId));
        } catch (err) {
          publish(entry, entry.status.state, `could not discard the copy (${(err as Error).message}) — it is still kept`);
          return;
        }
      }
      publishRemote(entry);
    });
    return;
  }
  entry.recovery = id === undefined ? [] : entry.recovery.filter((copy) => copy.id !== id);
  // The state was only 'recovered' because of a copy. With none left it is
  // clean; anything else — a new draft typed on top of the stored text, a
  // fresh failure — is its own news and keeps saying what it says.
  if (entry.status.state === 'recovered' && entry.recovery.length === 0) {
    publish(entry, 'clean', null);
  }
  // The row goes whether or not the state moved, so the lists are recomputed
  // either way.
  notify();
}

/** Which edit this node's draft is on. The save that answers names one. */
export function draftGeneration(nodeId: string, at?: string): number {
  return entryAt(nodeId, at)?.generation ?? 0;
}

/**
 * Forget one repository's drafts, once its close has succeeded. Everything
 * here is saved by then — a close with anything outstanding does not get this
 * far — and a draft with no repository to save through would be text nothing
 * could ever land.
 */
export function forgetDrafts(at: string): void {
  for (const [key, entry] of entries) {
    if (entry.scope !== at) continue;
    disarm(entry);
    entries.delete(key);
  }
  notify();
}

/**
 * Suspend saving for a node while keeping its text. Used when a node turns
 * read-only mid-edit: pushing the draft would only earn an ORK_FROZEN, so the
 * draft waits, visible, until the user discards it or the node reopens.
 */
export function holdDraft(nodeId: string, reason: string, at?: string): void {
  const entry = entryAt(nodeId, at);
  if (!entry || !hasText(entry)) return;
  disarm(entry);
  publish(entry, 'held', reason);
  // A migrated graph's text goes to this device's record now; the service's
  // own answer (frozen) is what then holds it there.
  if (entry.remote !== null) void flushDraft(nodeId, at);
}

/** The holds a reader can resolve by reconciling against the current body. */
export function reconcilable(hold: RemoteDraftHold['reason'] | null | undefined): boolean {
  return hold === 'conflict' || hold === 'base-changed' || hold === 'generation-changed';
}

/** The node is writable again — resume the draft that was held for it. */
export function resumeDraft(nodeId: string, at?: string): void {
  const entry = entryAt(nodeId, at);
  if (!entry || !isHeld(entry) || !hasText(entry)) return;
  publish(entry, 'dirty');
  arm(entry, SAVE_DEBOUNCE_MS);
}

/**
 * The only path that destroys typed text, and it is always a deliberate user
 * action. Bumps the revision so the editor re-seeds from the node's body.
 */
export function discardDraft(nodeId: string, at?: string): void {
  const entry = entryAt(nodeId, at);
  if (!entry) return;
  disarm(entry);
  if (entry.remote !== null) {
    discardRemoteDraft(entry);
    return;
  }
  entry.pending = null;
  entry.read = null;
  entry.inflight = null;
  entry.sent = null;
  entry.errorCode = null;
  entry.unloadSent = null;
  entry.saved = null;
  entry.savedFrom = null;
  // A recovery copy is not touched: it is its own row with its own Discard,
  // and dropping the draft typed *on top of* the stored text is not a decision
  // about the older text that was displaced to make room for it.
  const latest = latestRecovery(entry);
  publish(entry, latest === null ? 'clean' : 'recovered', latest?.reason ?? null, true);
}

/**
 * A migrated graph's explicit Discard: the memory text goes, and the durable
 * pending text is put back to the base — locally where nothing is held, and
 * through an explicit reconciliation (its text then discarded as a copy) where
 * the draft is held. A save already in flight cannot be discarded: its outcome
 * is settled first.
 */
function discardRemoteDraft(entry: Entry): void {
  const port = remotePort;
  entry.pending = null;
  entry.read = null;
  entry.inflight = null;
  entry.sent = null;
  entry.errorCode = null;
  entry.unloadSent = null;
  entry.saved = null;
  entry.savedFrom = null;
  const record = entry.remote!.record;
  if (port === null || record === null || record.pending === null) {
    publishRemote(entry, null, true);
    return;
  }
  if (record.inFlight !== null) {
    publish(entry, entry.status.state, 'a save of this draft is still out — its outcome is settled before anything can be discarded', true);
    return;
  }
  const discarded = record.pending.text;
  // Unheld, the discard is a local save of the base text; held, it is an explicit rebase, which reads the service.
  const queue = record.hold === null ? chain : netChain;
  void queue(entry, async () => {
    try {
      if (record.hold === null) {
        const remote = entry.remote!;
        adoptRecord(entry, (await saveDurably(port, entry.scope, entry.nodeId, record.base.body, remote.record, remote.persisted)).view);
      } else {
        const current = record.hold.current?.body ?? entry.observed ?? undefined;
        adoptRecord(entry, await port.rebase(entry.scope, entry.nodeId, current));
        const copy = entry.remote!.record?.recoveries.find((r) => r.text === discarded && r.reason === 'replaced');
        if (copy !== undefined) adoptRecord(entry, await port.discardRecovery(entry.scope, entry.nodeId, copy.id));
      }
      publishRemote(entry, null, true);
    } catch (err) {
      publish(entry, 'held', `could not discard this draft (${(err as Error).message}) — it is still kept`, true, {
        hold: entry.remote!.record?.hold?.reason ?? null,
      });
    }
  });
}

/** Unsaved text for a node, if any. */
export function draftText(nodeId: string, at?: string): string | null {
  const entry = entryAt(nodeId, at);
  return entry ? (materialize(entry) ?? remoteText(entry)) : null;
}

export function hasDraft(nodeId: string, at?: string): boolean {
  const entry = entryAt(nodeId, at);
  return !!entry && holdsWork(entry);
}

/**
 * The text a (re)mounting editor should start from: the unsaved draft, else
 * the text of a save the graph has not caught up with yet, else the body the
 * app was given.
 */
export function draftSeed(nodeId: string, body: string, at?: string): string {
  const entry = entryAt(nodeId, at);
  if (!entry) return docText(body);
  return materialize(entry) ?? remoteText(entry) ?? entry.saved ?? docText(body);
}

/**
 * Record what the graph says this node's body is, and answer with the text
 * the editor should show — or null to keep what it has.
 *
 * Three cases once we are holding a save the graph may not have caught up
 * with: the body matches it (the broadcast landed, stop holding), the body is
 * still exactly what we replaced (a pre-save snapshot — ours is newer, keep
 * it), or the body is neither, which means someone else wrote the node and
 * their text is authoritative.
 */
export function observeBody(nodeId: string, body: string, version: string): string | null {
  const text = docText(body);
  // Deliberately creates the entry: the body a node had *before* an edit is
  // what tells a stale broadcast apart from someone else's write, and the
  // first observation always lands before the first keystroke. An entry with
  // no text is inert — nothing iterating this map looks at it.
  const entry = entryFor(nodeId);
  entry.observed = text;
  if (hasText(entry)) return null; // mid-edit: never clobber
  // A migrated graph's durable text is newer than any body the stream shows.
  if (remoteText(entry) !== null) return null;
  if (entry.saved !== null) {
    if (text !== entry.saved && text === entry.savedFrom) return null;
    entry.saved = null;
    entry.savedFrom = null;
  }
  // Adopted, so this is the body the next draft will be written against. The
  // two paths that return null above leave `base` alone deliberately: a draft
  // mid-edit is written against what the user started from, and a pre-save
  // snapshot is older than the version the save already committed.
  entry.base = version;
  if (entry.remote !== null) {
    // The body, and the generation it was shown under, that a new draft is written against.
    const generation = remotePort?.generationOf(entry.scope) ?? null;
    entry.remote.base = generation === null ? null : { generation, body: text, bodyVersion: version };
  }
  return text;
}

export function draftStatus(nodeId: string, at?: string): DraftStatus {
  return entryAt(nodeId, at)?.status ?? CLEAN;
}

export function setDraftSaver(next: DraftSaver | null): void {
  saver = next;
}

/**
 * Best-effort push of everything still unsaved as the document goes away, for
 * the browser where there is no chance to await anything. `send` reports
 * whether the request was definitely queued; anything less is left unmarked
 * so the next unload event tries again. Re-sending is harmless — the second
 * send names the same base version, so it either commits identical text or is
 * refused as stale; neither can overwrite somebody else's edit.
 */
export function flushDraftsOnUnload(
  send: (
    registration: string,
    nodeId: string,
    body: string,
    expectBodyVersion: string,
  ) => boolean,
): void {
  for (const entry of entries.values()) {
    const text = materialize(entry);
    if (text === null || isHeld(entry)) continue;
    // No base, no send. The unload path cannot hear a refusal, so an
    // unconditional beacon here would be the one write in the app that could
    // overwrite a competing edit unseen.
    if (entry.base === null) continue;
    if (entry.unloadSent === text) continue;
    if (send(entry.scope, entry.nodeId, text, entry.base)) entry.unloadSent = text;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDraftStatus(nodeId: string, at?: string): DraftStatus {
  return useSyncExternalStore(subscribe, () => draftStatus(nodeId, at));
}

/** Drafts the user has to deal with: failed or unsaveable, text included. */
export function strandedDrafts(): StrandedDraft[] {
  return stranded;
}

export function useStrandedDrafts(): StrandedDraft[] {
  return useSyncExternalStore(subscribe, strandedDrafts);
}

/**
 * What each repository is holding, for the switcher.
 *
 * Keyed by registration, and only for the repositories with something to say —
 * which is what lets a marker stay visible for a repository whose canvas is
 * not on screen, "per-repository unsaved/error markers remain visible in the
 * switcher" (specification `01M21RJYQP`, decision 7).
 */
export function draftMarks(): ReadonlyMap<string, DraftMark> {
  return marks;
}

export function useDraftMarks(): ReadonlyMap<string, DraftMark> {
  return useSyncExternalStore(subscribe, draftMarks);
}

/**
 * Every registration this window is holding a draft for.
 *
 * The quit flush's question, and it is asked of the store rather than of the
 * open list on purpose: a draft outlives the canvas that produced it and is
 * keyed by the registration it was typed in, so what has to be saved before
 * the window goes is exactly this set — not whatever the switcher is showing.
 */
export function draftScopes(): string[] {
  return [...new Set([...entries.values()].map((entry) => entry.scope))];
}

/**
 * Wires the store to the daemon. Called once from the app shell so drafts
 * keep saving (and retrying) no matter which page or panel is mounted.
 *
 * The saver is re-registered whenever `rpc` changes identity — which it does
 * on every broadcast — so this deliberately holds no assumption about that
 * identity being stable; it only ever calls the latest one.
 */
export function useDraftTransport(): void {
  const { rpcOn, rpcOnUnload, graphs } = useOrk();

  /**
   * Every repository's graph, as it arrives, put beside the drafts a conflict
   * stranded (`01M21W87H9`).
   *
   * `graphs` takes a new identity on every snapshot and every event, which is
   * exactly the moment to compare: a reconnect "reacquires each subscribed
   * repository and takes new snapshots" (specification `01M21RJYQP`, decision
   * 4), and so does an ordinary broadcast of somebody else's write. It is
   * driven from the shell rather than from the editor because the stranded
   * draft is usually not the node on screen — it may be in another tab, or in
   * a repository this window is not showing — and from here rather than from
   * the connection because the store is wired *into* the connection and a
   * connection that imported it back would close the circle.
   */
  useEffect(() => {
    for (const [registration, graph] of graphs) {
      if (graph.snapshot !== null) reconcileFromSnapshot(registration, graph.snapshot);
    }
  }, [graphs]);

  useEffect(() => {
    // Through the registration the draft was typed in, never through the
    // selected one: a save that followed the selection would write one
    // repository's text onto another repository's node of the same ID.
    setDraftSaver(async (registration, nodeId, body, expectBodyVersion) => {
      const snapshot = await rpcOn<NodeSnapshot>(registration === '' ? null : registration, 'setBody', [
        nodeId,
        body,
        expectBodyVersion,
      ]);
      return { body: snapshot.body, bodyVersion: snapshot.bodyVersion };
    });
  }, [rpcOn]);

  useEffect(() => {
    const onUnload = () =>
      flushDraftsOnUnload((registration, nodeId, body, expectBodyVersion) =>
        rpcOnUnload(
          'setBody',
          [nodeId, body, expectBodyVersion],
          registration === '' ? null : registration,
        ),
      );
    // Browser only, and best effort: the desktop shell holds the window open
    // for a real flush instead (`state/quit.ts`). WKWebView dispatches
    // neither of these when the window is closed or the app quits.
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
    };
  }, [rpcOnUnload]);
}
