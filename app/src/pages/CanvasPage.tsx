import { useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import type { NodeSnapshot } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import { lineage, nodesById, ROOT } from '../data/graph.js';
import { Canvas } from '../canvas/Canvas.js';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
} from '../canvas/splitPane.js';
import { useCanvasPrefs } from '../canvas/useCanvasView.js';
import { NodePanel } from './NodePanel.js';

export function CanvasPage({ focusId, selectedId }: { focusId: string; selectedId: string | null }) {
  const { snapshot, status, error } = useOrk();
  const navigate = useNavigate();
  /**
   * The single writer of the `layout/` document lives at the page now, not in
   * the canvas: the split width is a layout key too, and a second hook
   * instance would carry its own copy of "the rest of the file" and clobber
   * the first one's keys a save at a time. The canvas gets the same object as
   * a prop.
   */
  const prefs = useCanvasPrefs();
  /** The panel region — the element the divider drag writes width onto. */
  const panelRef = useRef<HTMLDivElement | null>(null);

  if (!snapshot) {
    return (
      <div className="flex h-full items-center justify-center text-ink-400">
        {status === 'offline' ? `daemon offline${error ? ` — ${error}` : ''}` : 'connecting…'}
      </div>
    );
  }

  const byId = nodesById(snapshot);
  const focus = focusId === ROOT ? null : byId.get(focusId);
  const crumbs = lineage(snapshot, focusId);
  const selected: NodeSnapshot | null = selectedId ? (byId.get(selectedId) ?? null) : null;

  const go = (id: string, sel: string | null = null) =>
    void navigate({ to: '/n/$nodeId', params: { nodeId: id }, search: sel ? { sel } : {} });

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-ink-800 bg-ink-900 px-3 py-1.5 text-xs">
        <Link to="/n/$nodeId" params={{ nodeId: ROOT }} search={{}} className="text-ink-400 hover:text-ink-50">
          ⌂
        </Link>
        {crumbs.map((node) => (
          <span key={node.fm.id} className="flex items-center gap-1">
            <span className="text-ink-700">/</span>
            <Link
              to="/n/$nodeId"
              params={{ nodeId: node.fm.id }}
              search={{}}
              className={
                node.fm.id === focusId ? 'text-ink-50' : 'text-ink-400 hover:text-ink-50'
              }
            >
              {node.fm.title}
            </Link>
          </span>
        ))}
        {focusId !== ROOT && !focus && <span className="text-danger">unknown node {focusId}</span>}
        <span className="ml-auto text-ink-400">
          {snapshot.nodes.length} nodes
          {snapshot.problems.length > 0 && (
            <span className="text-danger"> · {snapshot.problems.length} parse problems</span>
          )}
        </span>
      </div>
      {/* A split, not an overlay: the canvas owns the left region entirely and
          the focused node the right, with a draggable divider between them.
          Nothing sits on top of the canvas, and nothing animates — the panel
          appears at its remembered width, statically. */}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1">
          <Canvas
            focusId={focusId}
            selectedId={selectedId}
            onSelect={(id) => go(focusId, id)}
            onDrillIn={(id) => go(id)}
            prefs={prefs}
            // The canvas's region changes shape exactly when the panel opens or
            // closes or the committed split moves — selecting a *different*
            // node changes neither, and the camera stays put.
            refit={selected ? prefs.panelWidth : 0}
          />
        </div>
        {selected && (
          <>
            <SplitDivider
              panel={panelRef}
              fallback={prefs.panelWidth}
              onCommit={prefs.setPanelWidth}
              onReset={() => prefs.setPanelWidth(DEFAULT_PANEL_WIDTH)}
            />
            {/* The CSS bounds mirror `clampPanelWidth`, for the sizes no drag
                chooses: a stored width wider than this window still leaves the
                canvas its minimum, and on a window too small for both minimums
                the panel keeps its floor (min-width wins over max-width). */}
            <div
              ref={panelRef}
              className="flex shrink-0"
              style={{
                width: prefs.panelWidth,
                minWidth: MIN_PANEL_WIDTH,
                maxWidth: `calc(100% - ${MIN_CANVAS_WIDTH}px)`,
              }}
            >
              {/* A relation link selects its target — the panel swaps to that
                  node, the canvas keeps its focus and camera. Ids the graph
                  does not know (a stale ULID quoted in a body) are inert
                  rather than a route to an empty page. */}
              <NodePanel
                node={selected}
                onClose={() => go(focusId)}
                onOpen={(id) => byId.has(id) && go(focusId, id)}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The draggable boundary between the two regions.
 *
 * The drag never goes through React: pointer capture on this element, a native
 * `pointermove` listener for the duration, and the clamped width written
 * straight onto the panel element's style — the canvas region is `flex-1`, so
 * both sides resize live at zero re-renders per pixel. React hears about it
 * exactly once, at release, when the width is committed to the prefs (which
 * persist it) and the canvas re-frames its region. Nothing here animates:
 * WKWebView, and the drag *is* the motion.
 */
function SplitDivider({
  panel,
  fallback,
  onCommit,
  onReset,
}: {
  panel: RefObject<HTMLDivElement | null>;
  fallback: number;
  onCommit: (width: number) => void;
  onReset: () => void;
}) {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Cancelling the pointer gesture is what keeps the drag from also
    // selecting every piece of text it sweeps across.
    event.preventDefault();
    const divider = event.currentTarget;
    const startX = event.clientX;
    const startWidth = panel.current?.offsetWidth ?? fallback;
    // The whole row, measured at the grab. The cards under the drag do not
    // move, so this stays true for as long as the drag lasts.
    const total = divider.parentElement?.clientWidth ?? window.innerWidth;
    let width = startWidth;
    divider.setPointerCapture(event.pointerId);
    const move = (ev: PointerEvent) => {
      // The divider sits left of the panel: dragging left grows the panel.
      width = clampPanelWidth(startWidth + (startX - ev.clientX), total);
      if (panel.current) panel.current.style.width = `${width}px`;
    };
    const done = () => {
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', done);
      divider.removeEventListener('pointercancel', done);
      onCommit(width);
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', done);
    divider.addEventListener('pointercancel', done);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title="drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className="w-1.5 shrink-0 cursor-col-resize touch-none bg-ink-800 hover:bg-ink-600 active:bg-ink-600"
    />
  );
}
