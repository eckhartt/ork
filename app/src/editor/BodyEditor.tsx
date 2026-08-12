import { useEffect, useRef } from 'react';
import { Annotation, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { draftText, flushDraft, hasDraft, holdDraft, noteEdit, resumeDraft, useDraftStatus } from './drafts.js';

/** Marks programmatic doc replacements so the listener never treats them as edits. */
const External = Annotation.define<boolean>();
import { minimalSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';

const theme = EditorView.theme(
  {
    '&': { backgroundColor: 'transparent', fontSize: '12px', height: '100%' },
    '.cm-content': {
      fontFamily: 'ui-sans-serif, system-ui, sans-serif',
      lineHeight: '1.6',
      caretColor: 'var(--color-ink-50)',
      padding: '8px 0',
    },
    '.cm-line': { padding: '0 12px' },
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
  readOnly: boolean;
}

/** The store serializes bodies with one trailing newline; the doc has none. */
const docText = (body: string): string => body.replace(/\n$/, '');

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
export function BodyEditor({ nodeId, body, readOnly }: BodyEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latestRef = useRef({ nodeId, body, readOnly });
  latestRef.current = { nodeId, body, readOnly };
  // Discarding a draft re-seeds the doc from the node body; nothing else here
  // reads the status, the panel renders it.
  const { revision } = useDraftStatus(nodeId);

  // A node that turns read-only mid-edit (a freezeAtDone type reaching done)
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
      // Seed from the draft when one exists. The prop body is by definition
      // older than unsaved text, so preferring it here is how a freeze-driven
      // recreate used to silently revert the user's paragraph.
      doc: draftText(nodeId) ?? docText(latestRef.current.body),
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
          noteEdit(nodeId, update.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current! });
    viewRef.current = view;
    return () => {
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

  // External updates (broadcasts): apply only when there is no unsaved draft,
  // so a save's own echo never clobbers text typed since. Deliberately keyed
  // to `body` alone — running this when a draft clears would race a broadcast
  // that has not arrived yet and revert the doc to the pre-save body.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || hasDraft(nodeId)) return;
    const incoming = docText(body);
    const current = view.state.doc.toString();
    if (incoming !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: incoming },
        annotations: External.of(true),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body]);

  return <div ref={hostRef} className="h-full overflow-auto" />;
}
