import { describe, expect, it, vi } from 'vitest';
import type { NodeSnapshot } from '@ork/core/types';
import {
  COPY_RESET_MS,
  ENTRY_MODE,
  copyText,
  flushForExit,
  metaRows,
  relationCount,
  relationCountLabel,
  resolveMode,
  saveLabel,
  truncateId,
  type PaneSnapshot,
} from './paneState.js';

const snap = (over: Partial<PaneSnapshot> = {}): PaneSnapshot => ({
  nodeId: 'A',
  mode: 'edit',
  readOnly: false,
  ...over,
});

describe('mode machine', () => {
  it('enters on read', () => {
    expect(ENTRY_MODE).toBe('read');
  });

  it('forces read on a frozen node no matter what was requested', () => {
    expect(resolveMode('edit', true)).toBe('read');
    expect(resolveMode('read', true)).toBe('read');
    expect(resolveMode('edit', false)).toBe('edit');
  });
});

describe('flush on exit', () => {
  it('fires on all three exits from edit mode', () => {
    expect(flushForExit(snap(), { kind: 'toggle', mode: 'read' })).toBe('A');
    expect(flushForExit(snap(), { kind: 'switch', nodeId: 'B' })).toBe('A');
    expect(flushForExit(snap(), { kind: 'close' })).toBe('A');
  });

  it('always names the node being left, never the one arriving', () => {
    // The node-switch relabeling defect: a flush that fired against the
    // incoming node paired old text with a new id.
    expect(flushForExit(snap({ nodeId: 'OLD' }), { kind: 'switch', nodeId: 'NEW' })).toBe('OLD');
  });

  it('does not fire when read mode is being left', () => {
    expect(flushForExit(snap({ mode: 'read' }), { kind: 'switch', nodeId: 'B' })).toBeNull();
    expect(flushForExit(snap({ mode: 'read' }), { kind: 'close' })).toBeNull();
  });

  it('does not fire entering edit, or on a same-node switch', () => {
    expect(flushForExit(snap({ mode: 'read' }), { kind: 'toggle', mode: 'edit' })).toBeNull();
    expect(flushForExit(snap(), { kind: 'toggle', mode: 'edit' })).toBeNull();
    expect(flushForExit(snap(), { kind: 'switch', nodeId: 'A' })).toBeNull();
  });

  it('never flushes a read-only pane — the store would refuse the write', () => {
    expect(flushForExit(snap({ readOnly: true }), { kind: 'close' })).toBeNull();
    expect(flushForExit(snap({ readOnly: true }), { kind: 'switch', nodeId: 'B' })).toBeNull();
  });
});

describe('meta derivation', () => {
  const node = {
    fm: {
      id: '01KZZH05M92DGYQDKQT0M7S26H',
      type: 'feature',
      title: 'editor pane rework',
      status: 'x',
      edges: [
        { to: '01KZZGV80B4QF1XW2YHM3NRT5C', type: 'relates' },
        { to: '01KZZGV80B4QF1XW2YHM3NRT5D', type: 'relates' },
        { to: '01KZZGV80B4QF1XW2YHM3NRT5E', type: 'blocks' },
      ],
      bindings: { pr: 35 },
      meta: { note: 'kept' },
    },
    body: '',
    file: 'nodes/01KZZH05M92DGYQDKQT0M7S26H-editor-pane-rework.md',
    derived: {
      category: undefined,
      archived: false,
      blocked: true,
      blockers: ['01KZZGV80B4QF1XW2YHM3NRT5F'],
      superseded: false,
      supersededBy: [],
    },
  } as unknown as NodeSnapshot;

  it('truncates the id middle for the collapsed line', () => {
    expect(truncateId('01KZZH05M92DGYQDKQT0M7S26H')).toBe('01KZZH05…S26H');
  });

  it('pluralizes the relation count', () => {
    expect(relationCountLabel(0)).toBe('0 relations');
    expect(relationCountLabel(1)).toBe('1 relation');
    expect(relationCountLabel(3)).toBe('3 relations');
  });

  it('counts the node’s own edges', () => {
    expect(relationCount(node)).toBe(3);
    expect(relationCount({ ...node, fm: { ...node.fm, edges: undefined } } as NodeSnapshot)).toBe(0);
  });

  it('derives the grid: identity, relations by type, graph facts, open surfaces', () => {
    const rows = metaRows(node);
    expect(rows.map((r) => r.key)).toEqual(['id', 'file', 'relates', 'blocks', 'blocked', 'pr', 'meta.note']);
    expect(rows[0]!.values).toEqual([{ text: '01KZZH05M92DGYQDKQT0M7S26H' }]);
    expect(rows[1]!.values[0]!.text).toContain('nodes/');
    // Relation ids link; scalar rows do not.
    expect(rows[2]!.values.map((v) => v.nodeRef)).toEqual([
      '01KZZGV80B4QF1XW2YHM3NRT5C',
      '01KZZGV80B4QF1XW2YHM3NRT5D',
    ]);
    expect(rows[4]!.values[0]!.nodeRef).toBe('01KZZGV80B4QF1XW2YHM3NRT5F');
    expect(rows[5]!.values).toEqual([{ text: '35' }]);
    expect(rows[6]!.values).toEqual([{ text: '"kept"' }]);
  });
});

describe('footer label', () => {
  it('says read only on a frozen pane regardless of draft state', () => {
    expect(saveLabel('clean', 'read', true)).toEqual({ text: 'read only', tone: 'quiet' });
    expect(saveLabel('error', 'read', true)).toEqual({ text: 'read only', tone: 'quiet' });
  });

  it('is quiet in read mode, alive in edit mode', () => {
    expect(saveLabel('clean', 'read', false)).toEqual({ text: 'saved', tone: 'quiet' });
    expect(saveLabel('saved', 'read', false)).toEqual({ text: 'saved', tone: 'quiet' });
    expect(saveLabel('dirty', 'edit', false)).toEqual({
      text: 'editing · draft held',
      tone: 'active',
    });
    expect(saveLabel('clean', 'edit', false)).toEqual({ text: 'editing', tone: 'active' });
  });

  it('surfaces failure in the danger tone', () => {
    expect(saveLabel('error', 'read', false).tone).toBe('danger');
    expect(saveLabel('held', 'edit', false).tone).toBe('danger');
  });
});

describe('copy link', () => {
  it('reports success only when the clipboard took the text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText('01K', { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('01K');
  });

  it('reports refusal without throwing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    expect(await copyText('01K', { writeText })).toBe(false);
    expect(await copyText('01K', undefined)).toBe(false);
  });

  it('reverts the confirmation on the spec’s clock', () => {
    expect(COPY_RESET_MS).toBe(1200);
  });
});
