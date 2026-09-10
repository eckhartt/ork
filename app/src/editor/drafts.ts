import { useEffect, useSyncExternalStore } from 'react';
import { canonicalBody, type NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { hasChassis, listenForThisWindow } from '../data/chassis.js';
import { currentRepo } from '../launch/repoScope.js';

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
]);

/**
 * The one representation both sides compare: canonical body text
 * (`01M21W85DD`). Bodies now arrive canonical from the graph, so this is
 * usually identity; it stays because a document the user is typing in is not,
 * and because "same text" has to mean the same thing here as it does in the
 * version the daemon computes.
 */
export const docText = (body: string): string => canonicalBody(body);

export type SaveState = 'clean' | 'dirty' | 'saving' | 'saved' | 'error' | 'held';

export interface DraftStatus {
  state: SaveState;
  /** True while text the user typed is not known to be on disk. */
  pending: boolean;
  error: string | null;
  /** Bumped when the view must be re-seeded from the node body (discard). */
  revision: number;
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
  status: DraftStatus;
}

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

/** Drafts needing the user's attention, cached so getSnapshot stays stable. */
export interface StrandedDraft {
  /** The registration the text belongs to, so the reader is offered the right
   *  repository's node and the retry goes back through the right handle. */
  scope: string;
  nodeId: string;
  state: SaveState;
  error: string | null;
  /** Carried so the text stays reachable even when the node is not. */
  text: string;
}
let stranded: StrandedDraft[] = [];

const hasText = (entry: Entry): boolean => entry.pending !== null || entry.read !== null;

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
    if (state !== 'error' && state !== 'held') continue;
    next.push({
      scope: entry.scope,
      nodeId: entry.nodeId,
      state,
      error,
      text: materialize(entry) ?? '',
    });
  }
  const same =
    next.length === stranded.length &&
    next.every((d, i) => {
      const previous = stranded[i]!;
      return (
        d.scope === previous.scope &&
        d.nodeId === previous.nodeId &&
        d.state === previous.state &&
        d.error === previous.error &&
        d.text === previous.text
      );
    });
  if (!same) stranded = next;
}

function notify(): void {
  recomputeStranded();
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
      status: CLEAN,
    };
    entries.set(key, entry);
  }
  return entry;
}

/** One node's draft in one repository, or undefined. */
function entryAt(nodeId: string, scope: string = draftScope()): Entry | undefined {
  return entries.get(draftKey(scope, nodeId));
}

function publish(entry: Entry, state: SaveState, error: string | null = null, reseed = false): void {
  const previous = entry.status;
  const next: DraftStatus = {
    state,
    pending: hasText(entry),
    error,
    revision: previous.revision + (reseed ? 1 : 0),
  };
  // Typing republishes 'dirty' on every keystroke; identical statuses must
  // not churn subscriber identity or the panel re-renders per character.
  if (
    next.state === previous.state &&
    next.pending === previous.pending &&
    next.error === previous.error &&
    next.revision === previous.revision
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
  // The version this text was written against. Absent means nothing ever told
  // this entry what body it started from, which the editor cannot happen
  // through — observeBody runs before the first keystroke — and which must
  // never become "save unconditionally".
  const base = entry.base;
  if (base === null) {
    publish(entry, 'error', 'this editor does not know which body it is replacing — reopen the node');
    return;
  }
  entry.inflight = text;
  publish(entry, 'saving');
  try {
    if (!saver) throw new Error('no connection to the daemon');
    const committed = await saver(entry.scope, entry.nodeId, text, base);
    const stored = docText(committed.body);
    if (entry.inflight !== text) return; // discarded or superseded mid-flight
    entry.inflight = null;
    entry.attempts = 0;
    // The committed version is what the next save from this draft replaces.
    entry.base = committed.bodyVersion;
    // Remember what landed until the graph reflects it; observeBody retires it.
    entry.saved = stored;
    entry.savedFrom = entry.observed;
    if (hasText(entry) && materialize(entry) !== text) {
      // Typed again while the save was in flight: the newer text is unsaved.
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
    if (entry.inflight !== text) return;
    entry.inflight = null;
    entry.attempts += 1;
    if (isHeld(entry)) return; // froze mid-flight; keep the hold
    const code = (err as { code?: string }).code;
    // A conflict is not a failure of the connection or of the text — it is
    // somebody else's edit, and the message has to say so, because the user's
    // next move is to look at what they wrote rather than to press Retry. The
    // recovery UI that offers their text back beside the current one is
    // `01M21W87H9`; until then the draft is kept and surfaced as stranded,
    // which is what makes the text recoverable at all.
    const message =
      code === 'ORK_BODY_CONFLICT'
        ? 'this node was edited elsewhere while you were typing — your text is kept here, ' +
          'unsaved, and the node now shows the other edit'
        : (err as Error).message || 'save failed';
    publish(entry, 'error', message);
    if (!code || !PERMANENT.has(code)) {
      arm(entry, Math.min(RETRY_BASE_MS * 2 ** (entry.attempts - 1), RETRY_MAX_MS));
    }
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
  if (text === null || isHeld(entry)) return Promise.resolve();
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
        hasText(entry) && !isHeld(entry) && (at === undefined || entry.scope === at),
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
  const outstanding = [...entries.values()].filter(
    (entry) => entry.scope === at && hasText(entry),
  );
  if (outstanding.length === 0) return null;
  const failed = outstanding.find((entry) => entry.status.error !== null);
  if (failed !== undefined) return failed.status.error;
  return outstanding.length === 1
    ? 'one draft is still unsaved'
    : `${outstanding.length} drafts are still unsaved`;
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
 * Why the chassis is asking for a flush: the app is quitting, or this window is
 * closing. Completion is reported back with the same purpose so the chassis
 * resolves the operation that asked, never the other one.
 *
 * There is no `switch` any more. Opening a repository no longer replaces the
 * one this window is showing — it adds it — so there is nothing to save first,
 * and "navigation switches immediately; pending drafts continue saving through
 * their original registration" (specification `01M21RJYQP`, decision 7) is the
 * rule that replaces the wait. What a *repository close* flushes is that
 * repository's drafts, and that is `repos/close.ts`, not a chassis ask.
 */
export type FlushPurpose = 'quit' | 'close';

/**
 * One chassis flush ask, one step below the Tauri surface so a test can stand
 * in for `invoke`: save everything, then report done for `purpose`. The report
 * goes out even when a save failed — the text is kept either way (see
 * flushDraft), and withholding the report would only spend the chassis's whole
 * grace period without saving anything more.
 */
export function flushForChassis(
  purpose: FlushPurpose,
  invoke: (cmd: string, args: { purpose: FlushPurpose }) => Promise<unknown>,
): Promise<void> {
  return flushAllDrafts().finally(() => {
    void invoke('drafts_flushed', { purpose }).catch(() => {});
  });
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
  entry.pending = null;
  entry.read = null;
  entry.inflight = null;
  entry.unloadSent = null;
  entry.saved = null;
  entry.savedFrom = null;
  publish(entry, 'clean', null, true);
}

/** Unsaved text for a node, if any. */
export function draftText(nodeId: string, at?: string): string | null {
  const entry = entryAt(nodeId, at);
  return entry ? materialize(entry) : null;
}

export function hasDraft(nodeId: string, at?: string): boolean {
  const entry = entryAt(nodeId, at);
  return !!entry && hasText(entry);
}

/**
 * The text a (re)mounting editor should start from: the unsaved draft, else
 * the text of a save the graph has not caught up with yet, else the body the
 * app was given.
 */
export function draftSeed(nodeId: string, body: string, at?: string): string {
  const entry = entryAt(nodeId, at);
  if (!entry) return docText(body);
  return materialize(entry) ?? entry.saved ?? docText(body);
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
 * Wires the store to the daemon. Called once from the app shell so drafts
 * keep saving (and retrying) no matter which page or panel is mounted.
 *
 * The saver is re-registered whenever `rpc` changes identity — which it does
 * on every broadcast — so this deliberately holds no assumption about that
 * identity being stable; it only ever calls the latest one.
 */
export function useDraftTransport(): void {
  const { rpcOn, rpcOnUnload } = useOrk();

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
    // for a real flush instead (see useDraftFlushOnClose). WKWebView dispatches
    // neither of these when the window is closed or the app quits.
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
    };
  }, [rpcOnUnload]);
}

/**
 * The desktop path. macOS deallocates the WKWebView on window close and on
 * Cmd-Q without dispatching beforeunload or pagehide, so the chassis holds
 * the close instead: it asks here, we save with ordinary RPC — the window is
 * still alive, so there is no beacon quota and we can wait for the daemon to
 * answer — and then tell it to proceed. The ask carries its purpose (a quit, a
 * repo switch, or this window closing) and the report echoes it back, so the
 * chassis knows which operation the saves have unblocked. The chassis caps the wait, so a slow or
 * dead daemon delays quit rather than preventing it.
 *
 * Mounted above the launch gate rather than beside the transport, because the
 * ask goes out whatever is on screen: the welcome page holds no drafts, and a
 * page that never answers costs every quit from it the chassis's full grace
 * period. What there is to save lives in this module, not in the connection,
 * so answering has never needed one.
 */
function useDraftFlushOnClose(): void {
  useEffect(() => {
    if (!hasChassis()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void (async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      // Scoped to this window: the ask names one workspace, and a page that
      // answered somebody else's would report saves for a window it is not.
      const stop = await listenForThisWindow<FlushPurpose>('ork:flush-drafts', (purpose) => {
        void flushForChassis(purpose, invoke);
      });
      if (disposed) stop();
      else unlisten = stop;
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}

/** `useDraftFlushOnClose`, as something main.tsx can mount. Draws nothing. */
export function DraftFlush(): null {
  useDraftFlushOnClose();
  return null;
}
