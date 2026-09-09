import { useEffect, useRef } from 'react';
import { Annotation, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  draftSeed,
  flushDraft,
  holdDraft,
  materializeDraft,
  noteEdit,
  observeBody,
  resumeDraft,
  useDraftStatus,
} from './drafts.js';

/** Marks programmatic doc replacements so the listener never treats them as edits. */
const External = Annotation.define<boolean>();
import { minimalSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';

// The design's raw-source treatment: mono 12.5/1.7 in ink-200, inset 14px.
// The border, radius and ink-900 fill live on the panel's host element.
const theme = EditorView.theme(
  {
    '&': { backgroundColor: 'transparent', fontSize: '12.5px', height: '100%' },
    '.cm-content': {
      fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
      lineHeight: '1.7',
      color: 'var(--color-ink-200)',
      caretColor: 'var(--color-ink-50)',
      padding: '14px 0',
    },
    '.cm-line': { padding: '0 14px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor': { borderLeftColor: 'var(--color-ink-50)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
      backgroundColor: 'oklch(0.35 0.05 260 / 0.5)',
    },
  },
  { dark: true },
);

export interface BodyEditorProps {
  /** Identity of the doc; changing it swaps the document and resets history. */
  nodeId: string;
  body: string;
  /**
   * The version that body is at (`01M21W85DD`). Every save from this editor
   * names the version its text was written against, so the version has to
   * travel with the body rather than be looked up when the save fires — a
   * version fetched at write time is no precondition at all.
   */
  bodyVersion: string;
  readOnly: boolean;
  /** Focus on mount, caret at the start — the mode toggle's entry into edit. */
  autoFocus?: boolean;
}

/**
 * The body is freely editable; saves are debounced and flushed on unmount or
 * node switch. Frontmatter never appears here — it renders as chrome and is
 * mutated only through the API (hand-edited YAML is the likeliest corruption
 * vector in the whole system).
 *
 * This component owns the view, not the text: typed text goes straight to the
 * draft store (./drafts), which does the debouncing, saving and retrying. The
 * view can be destroyed at any moment — node switch, panel close, freeze — and
 * nothing typed is lost, because the buffer was never only in the view.
 */
export function BodyEditor({
  nodeId,
  body,
  bodyVersion,
  readOnly,
  autoFocus = false,
}: BodyEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latestRef = useRef({ nodeId, body, readOnly });
  latestRef.current = { nodeId, body, readOnly };
  // Mount-time only, deliberately not reactive: refocusing because a prop
  // changed identity would steal the caret mid-thought.
  const autoFocusRef = useRef(autoFocus);
  autoFocusRef.current = autoFocus;
  // Discarding a draft re-seeds the doc from the node body; nothing else here
  // reads the status, the panel renders it.
  const { revision } = useDraftStatus(nodeId);

  // A node that turns read-only mid-edit (a freezing type reaching a terminal
  // status — `done` or `dropped` in whatever words its type uses)
  // must not have its pending text pushed into the freeze: hold the draft
  // instead, and resume it if the node becomes writable again.
  useEffect(() => {
    if (readOnly) {
      holdDraft(nodeId, 'the node became read-only before this edit could be saved');
    } else {
      resumeDraft(nodeId);
    }
  }, [nodeId, readOnly]);

  useEffect(() => {
    const state = EditorState.create({
      // Never the raw prop: an unsaved draft, or a save the graph has not
      // broadcast back yet, is newer than the body this component was handed.
      // Seeding from the prop is how a freeze-driven recreate used to revert
      // the user's paragraph, and how a remount seconds after a save used to
      // resurrect the pre-save text and then write it back.
      doc: draftSeed(nodeId, latestRef.current.body),
      extensions: [
        minimalSetup,
        markdown({ codeLanguages: languages }),
        EditorView.lineWrapping,
        EditorView.editable.of(!readOnly),
        EditorState.readOnly.of(readOnly),
        theme,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.every((tr) => tr.annotation(External))) return;
          // The state is an immutable value, so handing over a getter costs
          // nothing per keystroke; the document is serialized once, when the
          // save actually fires.
          noteEdit(nodeId, () => update.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current! });
    viewRef.current = view;
    // Entering edit mode puts the caret at the start of the document — the
    // default selection of a fresh EditorState — ready to type.
    if (autoFocusRef.current && !readOnly) view.focus();
    return () => {
      // Take the text before letting the document go, so a closed panel
      // leaves a string behind rather than a retained CodeMirror doc.
      materializeDraft(nodeId);
      view.destroy();
      viewRef.current = null;
      // Save now rather than waiting out the debounce — a node switch or a
      // closed panel should not leave text sitting in a timer. Skipped when
      // the node has just gone read-only: latestRef already holds the new
      // props, and that save would land in the freeze. The draft survives
      // either way; this only makes the write prompt.
      if (!latestRef.current.readOnly) void flushDraft(nodeId);
    };
    // Recreate wholesale on node switch, freeze change, or discard: new doc,
    // new history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeId, readOnly, revision]);

  // External updates (broadcasts). The store decides whether this body is
  // authoritative: it declines while a draft is unsaved, and while the graph
  // is still serving a snapshot older than a save we just made. Deliberately
  // keyed to `body` alone — running it when a draft merely clears would race
  // the broadcast and revert the doc to the pre-save text.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const incoming = observeBody(nodeId, body, bodyVersion);
    if (incoming === null) return;
    const current = view.state.doc.toString();
    if (incoming !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: incoming },
        annotations: External.of(true),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body, bodyVersion]);

  return <div ref={hostRef} className="h-full overflow-auto" />;
}
