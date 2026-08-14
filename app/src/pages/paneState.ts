import type { NodeSnapshot } from '@ork/core/types';
import type { SaveState } from '../editor/drafts.js';

/**
 * The node pane's decisions, kept out of the component so the risky ones are
 * testable without a DOM: which mode the pane is in, when leaving a mode must
 * flush the draft, and how the meta surface is derived from a snapshot.
 *
 * The draft buffer itself lives in `../editor/drafts.js` — nothing here holds
 * text. This module only answers "should a flush fire now, and for which
 * node", which is the seam the v1.1 flush defects lived on (unmount-flush,
 * Cmd-Q flush, node-switch relabeling): every exit decision is made against
 * the node the pane is *leaving*, never the one arriving.
 */

export type PaneMode = 'read' | 'edit';

/** A newly opened node always reads first; edit never survives a node switch. */
export const ENTRY_MODE: PaneMode = 'read';

/** How long the id copy-link says `copied` before reverting. */
export const COPY_RESET_MS = 1200;

/** Frozen and app-authored nodes have no edit mode to be in. */
export function resolveMode(requested: PaneMode, readOnly: boolean): PaneMode {
  return readOnly ? 'read' : requested;
}

/** What the pane was showing when an exit event fired. */
export interface PaneSnapshot {
  nodeId: string;
  mode: PaneMode;
  readOnly: boolean;
}

export type PaneExit =
  | { kind: 'toggle'; mode: PaneMode }
  | { kind: 'switch'; nodeId: string }
  | { kind: 'close' };

/**
 * The draft to flush for this transition, or null. One rule for all three
 * exits — toggle to read, node switch, pane close: leaving edit mode on a
 * writable node flushes that node's draft through the existing save path.
 * Read-only panes never flush (the store would only refuse the write), and
 * the id returned is always the *previous* node's — the relabeling bug was a
 * flush that fired against whichever node was arriving.
 */
export function flushForExit(prev: PaneSnapshot, exit: PaneExit): string | null {
  if (prev.mode !== 'edit' || prev.readOnly) return null;
  if (exit.kind === 'toggle' && exit.mode === 'edit') return null;
  if (exit.kind === 'switch' && exit.nodeId === prev.nodeId) return null;
  return prev.nodeId;
}

/** `01KZZH05M92DGYQDKQT0M7S26H` → `01KZZH05…S26H`, the meta line's middle cut. */
export function truncateId(id: string): string {
  if (id.length <= 13) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

export function relationCountLabel(count: number): string {
  return `${count} relation${count === 1 ? '' : 's'}`;
}

/** One value in the meta grid; `nodeRef` makes it a link to that node. */
export interface MetaValue {
  text: string;
  nodeRef?: string;
}

export interface MetaRow {
  key: string;
  values: MetaValue[];
}

/**
 * The expanded meta grid, in reading order: identity first (id, file), then
 * the relations grouped by edge type, then the graph facts a glance at the
 * body cannot supply (blocked, superseded), then the open surfaces (bindings,
 * meta.*). This grid is the extensible surface; the collapsed line is not.
 */
export function metaRows(node: NodeSnapshot): MetaRow[] {
  const rows: MetaRow[] = [
    { key: 'id', values: [{ text: node.fm.id }] },
    { key: 'file', values: [{ text: node.file }] },
  ];
  const byType = new Map<string, MetaValue[]>();
  for (const edge of node.fm.edges ?? []) {
    const values = byType.get(edge.type);
    const value = { text: edge.to, nodeRef: edge.to };
    if (values) values.push(value);
    else byType.set(edge.type, [value]);
  }
  for (const [key, values] of byType) rows.push({ key, values });
  if (node.derived.blocked) {
    rows.push({
      key: 'blocked',
      values: node.derived.blockers.map((id) => ({ text: id, nodeRef: id })),
    });
  }
  if (node.derived.superseded) {
    rows.push({
      key: 'superseded',
      values: node.derived.supersededBy.map((id) => ({ text: id, nodeRef: id })),
    });
  }
  for (const [key, value] of Object.entries(node.fm.bindings ?? {})) {
    rows.push({ key, values: [{ text: String(value) }] });
  }
  for (const [key, value] of Object.entries(node.fm.meta ?? {})) {
    rows.push({ key: `meta.${key}`, values: [{ text: JSON.stringify(value) }] });
  }
  return rows;
}

/** How many relations the collapsed line reports: the node's own edges. */
export function relationCount(node: NodeSnapshot): number {
  return (node.fm.edges ?? []).length;
}

export type SaveTone = 'quiet' | 'active' | 'danger';

export interface SaveLabel {
  text: string;
  tone: SaveTone;
}

/**
 * The footer's one line. Read mode is quiet (`saved`, ink-700); edit mode
 * says the draft store has the text; failures say so in the danger colour —
 * the detail and the retry live in the banner above the body, not here.
 */
export function saveLabel(state: SaveState, mode: PaneMode, readOnly: boolean): SaveLabel {
  if (readOnly) return { text: 'read only', tone: 'quiet' };
  switch (state) {
    case 'error':
      return { text: 'save failed', tone: 'danger' };
    case 'held':
      return { text: 'draft held', tone: 'danger' };
    case 'saving':
      return { text: 'saving…', tone: 'active' };
    case 'dirty':
      return mode === 'edit'
        ? { text: 'editing · draft held', tone: 'active' }
        : { text: 'unsaved', tone: 'active' };
    default:
      return mode === 'edit' ? { text: 'editing', tone: 'active' } : { text: 'saved', tone: 'quiet' };
  }
}

/**
 * Copy an id to the clipboard, reporting whether the clipboard took it — the
 * inline `copied` confirmation must not claim success the platform refused.
 */
export async function copyText(
  text: string,
  clipboard: { writeText(text: string): Promise<void> } | undefined = globalThis.navigator?.clipboard,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
