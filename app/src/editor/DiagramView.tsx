import { useCallback, useEffect, useRef } from 'react';

/**
 * The read-mode surface for `diagram` nodes: the body is a self-contained
 * HTML+SVG document, not markdown, and it renders inside a sandboxed iframe
 * rather than being parsed.
 *
 * This is the app's only HTML render path, and the sandbox attribute is the
 * whole defence. With the Tauri CSP at null, any script that reached the main
 * document would run with full webview context — so diagram bodies never touch
 * the main document (no `dangerouslySetInnerHTML` here or anywhere else), and
 * the sandbox carries `allow-same-origin` but never `allow-scripts`.
 * `allow-same-origin` alone cannot execute anything; it exists so the parent
 * can read the document's height and size the frame to its content. Wanting
 * script-bearing HTML some day is a new decision, not an edit to this list.
 */
export function DiagramView({ source }: { source: string }) {
  const frame = useRef<HTMLIFrameElement | null>(null);

  const size = useCallback(() => {
    const el = frame.current;
    if (!el) return;
    try {
      const height = el.contentDocument?.documentElement?.scrollHeight;
      if (height) el.style.height = `${Math.max(height, 120)}px`;
    } catch {
      // A cross-origin document (should not happen with srcdoc) keeps the
      // fallback height instead of throwing out of a render.
    }
  }, []);

  // The document reflows when the pane is resized — a split drag, a maximize
  // toggle — and the height measured at load is stale the moment it wraps.
  useEffect(() => {
    const el = frame.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(size);
    observer.observe(el);
    return () => observer.disconnect();
  }, [size]);

  if (!source.trim()) {
    return (
      <p className="pt-2 text-[12px] text-ink-500">
        No diagram yet — the body of this node is the HTML document to render.
      </p>
    );
  }

  return (
    <iframe
      ref={frame}
      title="diagram"
      sandbox="allow-same-origin"
      srcDoc={source}
      onLoad={size}
      className="block w-full rounded-md border border-ink-850"
      style={{ height: 320 }}
    />
  );
}
