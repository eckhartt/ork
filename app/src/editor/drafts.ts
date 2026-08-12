import { useEffect, useSyncExternalStore } from 'react';
import { useOrk } from '../data/connection.js';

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
const PERMANENT = new Set(['ORK_FROZEN', 'ORK_NOT_FOUND', 'ORK_VALIDATION', 'ORK_AUTH', 'ORK_BAD_REQUEST']);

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
  /** The unsaved text; the only copy of it once the EditorView is gone. */
  pending: string | null;
  /** Text handed to an in-flight save, so a late resolve can tell if it is stale. */
  inflight: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  /** Text already pushed by an unload flush, so pagehide doesn't repeat beforeunload. */
  unloadSent: string | null;
  status: DraftStatus;
}

export type DraftSaver = (nodeId: string, body: string) => Promise<void>;

const CLEAN: DraftStatus = { state: 'clean', pending: false, error: null, revision: 0 };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let saver: DraftSaver | null = null;

/** Drafts needing the user's attention, cached so getSnapshot stays stable. */
export interface StrandedDraft {
  nodeId: string;
  state: SaveState;
  error: string | null;
}
let stranded: StrandedDraft[] = [];

function recomputeStranded(): void {
  const next: StrandedDraft[] = [];
  for (const [nodeId, entry] of entries) {
    const { state, error } = entry.status;
    if (state === 'error' || state === 'held') next.push({ nodeId, state, error });
  }
  const same =
    next.length === stranded.length &&
    next.every((d, i) => {
      const previous = stranded[i]!;
      return d.nodeId === previous.nodeId && d.state === previous.state && d.error === previous.error;
    });
  if (!same) stranded = next;
}

function notify(): void {
  recomputeStranded();
  for (const listener of listeners) listener();
}

function entryFor(nodeId: string): Entry {
  let entry = entries.get(nodeId);
  if (!entry) {
    entry = { pending: null, inflight: null, timer: null, attempts: 0, unloadSent: null, status: CLEAN };
    entries.set(nodeId, entry);
  }
  return entry;
}

function publish(entry: Entry, state: SaveState, error: string | null = null, reseed = false): void {
  const previous = entry.status;
  const next: DraftStatus = {
    state,
    pending: entry.pending !== null,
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

function arm(nodeId: string, entry: Entry, ms: number): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void flushDraft(nodeId);
  }, ms);
}

/** Read through the function: `status` is replaced under every await here. */
const isHeld = (entry: Entry): boolean => entry.status.state === 'held';

function disarm(entry: Entry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/** The user typed. Coalesced: the save fires once the keystrokes stop. */
export function noteEdit(nodeId: string, text: string): void {
  const entry = entryFor(nodeId);
  entry.pending = text;
  entry.attempts = 0;
  if (isHeld(entry)) {
    publish(entry, 'held', entry.status.error);
    return;
  }
  publish(entry, 'dirty');
  arm(nodeId, entry, SAVE_DEBOUNCE_MS);
}

/**
 * Save now instead of waiting out the debounce — node switch, panel close, or
 * an explicit retry. Never throws and never drops `pending`: a rejection
 * leaves the text here, to be retried or shown to the user.
 */
export async function flushDraft(nodeId: string): Promise<void> {
  const entry = entries.get(nodeId);
  if (!entry) return;
  disarm(entry);
  const text = entry.pending;
  if (text === null || isHeld(entry)) return;
  if (entry.inflight !== null) return; // in flight; its resolve re-arms if needed
  entry.inflight = text;
  publish(entry, 'saving');
  try {
    if (!saver) throw new Error('no connection to the daemon');
    await saver(nodeId, text);
    if (entry.inflight !== text) return; // discarded or superseded mid-flight
    entry.inflight = null;
    entry.attempts = 0;
    if (entry.pending !== text) {
      // Typed again while the save was in flight: the newer text is unsaved.
      if (isHeld(entry)) return;
      publish(entry, 'dirty');
      arm(nodeId, entry, SAVE_DEBOUNCE_MS);
      return;
    }
    // Landed. A hold (see holdDraft) is moot once the text is durable.
    entry.pending = null;
    entry.unloadSent = null;
    publish(entry, 'saved');
  } catch (err) {
    if (entry.inflight !== text) return;
    entry.inflight = null;
    entry.attempts += 1;
    if (isHeld(entry)) return; // froze mid-flight; keep the hold
    const message = (err as Error).message || 'save failed';
    const code = (err as { code?: string }).code;
    publish(entry, 'error', message);
    if (!code || !PERMANENT.has(code)) {
      arm(nodeId, entry, Math.min(RETRY_BASE_MS * 2 ** (entry.attempts - 1), RETRY_MAX_MS));
    }
  }
}

/**
 * Suspend saving for a node while keeping its text. Used when a node turns
 * read-only mid-edit: pushing the draft would only earn an ORK_FROZEN, so the
 * draft waits, visible, until the user discards it or the node reopens.
 */
export function holdDraft(nodeId: string, reason: string): void {
  const entry = entries.get(nodeId);
  if (!entry || entry.pending === null) return;
  disarm(entry);
  publish(entry, 'held', reason);
}

/** The node is writable again — resume the draft that was held for it. */
export function resumeDraft(nodeId: string): void {
  const entry = entries.get(nodeId);
  if (!entry || !isHeld(entry) || entry.pending === null) return;
  publish(entry, 'dirty');
  arm(nodeId, entry, SAVE_DEBOUNCE_MS);
}

/**
 * The only path that destroys typed text, and it is always a deliberate user
 * action. Bumps the revision so the editor re-seeds from the node's body.
 */
export function discardDraft(nodeId: string): void {
  const entry = entries.get(nodeId);
  if (!entry) return;
  disarm(entry);
  entry.pending = null;
  entry.inflight = null;
  entry.unloadSent = null;
  publish(entry, 'clean', null, true);
}

/** Unsaved text for a node, if any — what the editor seeds itself from. */
export function draftText(nodeId: string): string | null {
  return entries.get(nodeId)?.pending ?? null;
}

export function hasDraft(nodeId: string): boolean {
  return draftText(nodeId) !== null;
}

export function draftStatus(nodeId: string): DraftStatus {
  return entries.get(nodeId)?.status ?? CLEAN;
}

export function setDraftSaver(next: DraftSaver | null): void {
  saver = next;
}

/**
 * Best-effort push of everything still unsaved as the document goes away.
 * The send is fire-and-forget by necessity — unload handlers cannot await —
 * so this is a net under the debounce, not a save path anything relies on.
 */
export function flushDraftsOnUnload(send: (nodeId: string, body: string) => void): void {
  for (const [nodeId, entry] of entries) {
    if (entry.pending === null || isHeld(entry)) continue;
    if (entry.unloadSent === entry.pending) continue;
    entry.unloadSent = entry.pending;
    send(nodeId, entry.pending);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDraftStatus(nodeId: string): DraftStatus {
  return useSyncExternalStore(subscribe, () => draftStatus(nodeId));
}

export function useStrandedDrafts(): StrandedDraft[] {
  return useSyncExternalStore(subscribe, () => stranded);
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
  const { rpc, rpcOnUnload } = useOrk();

  useEffect(() => {
    setDraftSaver((nodeId, body) => rpc('setBody', [nodeId, body]).then(() => {}));
  }, [rpc]);

  useEffect(() => {
    const onUnload = () =>
      flushDraftsOnUnload((nodeId, body) => rpcOnUnload('setBody', [nodeId, body]));
    // Both events: beforeunload covers reload/quit, pagehide is the one
    // WKWebView reliably fires. Repeats are deduped by text.
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
    };
  }, [rpcOnUnload]);
}
