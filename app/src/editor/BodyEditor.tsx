import { useEffect, useRef, useState } from 'react';
import { Annotation, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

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

export type SaveState = 'clean' | 'dirty' | 'saving' | 'saved' | 'error';

export interface BodyEditorProps {
  /** Identity of the doc; changing it swaps the document and resets history. */
  nodeId: string;
  body: string;
  readOnly: boolean;
  onSave: (body: string) => Promise<void>;
  onState?: (state: SaveState) => void;
}

/**
 * The body is freely editable; saves are debounced and flushed on unmount
 * or node switch. Frontmatter never appears here — it renders as chrome and
 * is mutated only through the API (hand-edited YAML is the likeliest
 * corruption vector in the whole system).
 */
export function BodyEditor({ nodeId, body, readOnly, onSave, onState }: BodyEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef({ nodeId, body, readOnly, onSave, onState });
  latestRef.current = { nodeId, body, readOnly, onSave, onState };
  const [, setTick] = useState(0);

  const flush = async (): Promise<void> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const view = viewRef.current;
    if (!view || !dirtyRef.current) return;
    const { onSave: save, onState: report } = latestRef.current;
    const text = view.state.doc.toString();
    dirtyRef.current = false;
    report?.('saving');
    try {
      await save(text);
      report?.(dirtyRef.current ? 'dirty' : 'saved');
    } catch {
      dirtyRef.current = true;
      report?.('error');
    }
  };

  useEffect(() => {
    const state = EditorState.create({
      doc: latestRef.current.body,
      extensions: [
        minimalSetup,
        markdown({ codeLanguages: languages }),
        EditorView.lineWrapping,
        EditorView.editable.of(!latestRef.current.readOnly),
        EditorState.readOnly.of(latestRef.current.readOnly),
        theme,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.every((tr) => tr.annotation(External))) return;
          dirtyRef.current = true;
          latestRef.current.onState?.('dirty');
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => void flush(), 900);
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current! });
    viewRef.current = view;
    setTick((t) => t + 1);
    return () => {
      void flush();
      view.destroy();
      viewRef.current = null;
    };
    // Recreate wholesale on node switch or freeze change: new doc, new history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeId, readOnly]);

  // External updates (broadcasts): apply only when not mid-edit. The store
  // serializes bodies with one trailing newline; compare and insert without
  // it so a save's own echo never re-dirties the doc.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || dirtyRef.current) return;
    const incoming = body.replace(/\n$/, '');
    const current = view.state.doc.toString();
    if (incoming !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: incoming },
        annotations: External.of(true),
      });
    }
  }, [body]);

  return <div ref={hostRef} className="h-full overflow-auto" />;
}
