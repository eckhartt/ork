import { ToolbarButton } from './FilterBar.js';
import type { CanvasView, TreeDirection, ViewMode } from './viewMode.js';

/**
 * How the canvas is drawn, and which way a tree runs.
 *
 * Its own bar rather than a corner of the filter bar, and the reason is what
 * each writes. Every control in `FilterBar` is workspace state that dies with
 * the reload; both of these are remembered on the data branch, because how you
 * like to look at a map is a thing about the map rather than about this
 * session. Two kinds of control that behave differently are worth two places.
 */

const MODE_LABEL: Record<ViewMode, string> = { nested: 'nested', tree: 'tree' };

const MODE_TITLE: Record<ViewMode, string> = {
  nested: 'containment as boxes inside boxes',
  tree: 'containment as edges between plain cards, laid out flat',
};

const DIRECTION_LABEL: Record<TreeDirection, string> = { RIGHT: '→', DOWN: '↓' };

const DIRECTION_TITLE: Record<TreeDirection, string> = {
  RIGHT: 'grow left to right — siblings stack down the screen',
  DOWN: 'grow top to bottom — siblings spread across it',
};

export function ViewBar({
  view,
  onChange,
}: {
  view: CanvasView;
  onChange: (next: CanvasView) => void;
}) {
  return (
    <div className="flex items-center gap-1 text-[11px]">
      {(['nested', 'tree'] as const).map((mode) => (
        <ToolbarButton
          key={mode}
          onClick={() => onChange({ ...view, mode })}
          active={view.mode === mode}
          title={MODE_TITLE[mode]}
        >
          {MODE_LABEL[mode]}
        </ToolbarButton>
      ))}
      {/* Only in tree mode, because nesting has no direction to run in and a
          control that does nothing where it is drawn is worse than one that is
          not there. */}
      {view.mode === 'tree' &&
        (['RIGHT', 'DOWN'] as const).map((direction) => (
          <ToolbarButton
            key={direction}
            onClick={() => onChange({ ...view, direction })}
            active={view.direction === direction}
            title={DIRECTION_TITLE[direction]}
          >
            {DIRECTION_LABEL[direction]}
          </ToolbarButton>
        ))}
    </div>
  );
}
