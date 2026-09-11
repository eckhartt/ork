import { useCallback, useEffect, useRef, useState } from 'react';
import type { GraphPresentation, PresentationPatch } from '@ork/core/types';
import { currentRepo } from '../launch/repoScope.js';
import {
  restoredPreferences,
  restoredPresentation,
  restoredState,
  savePreferences,
  savePresentation,
} from '../state/arrangement.js';
import { DEFAULT_VIEW, type CanvasView } from './viewMode.js';
import { NO_DEVIATIONS, sameVisibility, type VisibilityDeviations } from './visibility.js';
import { DEFAULT_PANEL_WIDTH } from './splitPane.js';
import { DEFAULT_ACTIVITY_OPEN } from './activityPrefs.js';
import { DEFAULT_RAIL_MODE, type RailMode } from './railPrefs.js';
import { DEFAULT_TERMINAL_SHELL, type TerminalShell } from './terminalShell.js';
import { DEFAULT_TERMINAL_WIDTH } from './terminalSplit.js';

/**
 * The canvas's persisted preferences, from local state rather than from a
 * `layout/` document on the data branch.
 *
 * Two stores, not one, because they are two different facts (specification
 * `01M21RJYQP`, decision 6):
 *
 * - **Global preferences** — terminal width, node-panel width, rail mode and
 *   activity-drawer visibility — belong to the *window*, and switching
 *   repository must not move the furniture.
 * - **Graph presentation** — view mode, tree direction and the visibility
 *   overrides — belongs to the *repository*, because how a graph is best drawn
 *   is a fact about that graph.
 *
 * Both are patched **field by field**. The old writer carried the whole layout
 * document and rewrote every key on every save, which meant two writers took
 * turns restoring each other's stale values; here what goes out is the field
 * that moved, and the daemon merges it into the row as it is now.
 *
 * And no save is a commit any more. "Presentation changes produce no Git
 * commits" (decision 7) — dragging a divider used to write a file on the data
 * branch, and the graph's history is for work.
 *
 * Reading does not happen here at all. The connection reads the application
 * state and each repository's view *before* the canvas can mount, and this
 * hook opens on those values: "never overwrite restored settings with defaults
 * before their read completes" is not a race to be won here, it is an ordering
 * the connection guarantees. `settled` is the belt to that braces — nothing is
 * written until the read this window started from has landed.
 */

/** How long a continuous pane gesture waits before it is stored. */
export interface CanvasPrefs {
  /** How this canvas is drawn. Per repository. */
  view: CanvasView;
  setView: (next: CanvasView) => void;
  /**
   * How this canvas deviates from default visibility. Per repository.
   * `NO_DEVIATIONS` — the config-computed default — until a stored value says
   * otherwise, which is also what an untouched canvas stores.
   */
  visibility: VisibilityDeviations;
  setVisibility: (next: VisibilityDeviations) => void;
  /** Where the canvas/panel divider sits — the panel's width in px. Global. */
  panelWidth: number;
  setPanelWidth: (next: number) => void;
  /** Whether the activity drawer is open along the bottom. Global. */
  activityOpen: boolean;
  setActivityOpen: (next: boolean) => void;
  /**
   * Whether the filter rail's shape is the region's width to decide (`auto`)
   * or pinned to the icon strip (`collapsed`). Global, and persisted for the
   * same reason the view mode is: it is a fact about how someone likes to look
   * at the graph, and a pin that came undone on every restart would not be a
   * pin.
   */
  railMode: RailMode;
  setRailMode: (next: RailMode) => void;
  /**
   * Where the canvas/terminal divider sits — the terminal pane's width in px.
   * Global, and remembered even while the pane is shut, so reopening it puts
   * the shell back exactly where it was rather than at a default nobody chose.
   */
  terminalWidth: number;
  setTerminalWidth: (next: number) => void;
  /**
   * What the terminal pane's shell is — plain, or inside the one tmux session
   * `ork`. Global: there is one window per Ork home and one shell in it. It
   * decides what the NEXT shell is; the pane's own button both stores it and
   * asks the chassis to switch the running one.
   */
  terminalShell: TerminalShell;
  setTerminalShell: (next: TerminalShell) => void;
}

function viewOf(presentation: GraphPresentation): CanvasView {
  return { mode: presentation.viewMode, direction: presentation.direction };
}

function visibilityOf(presentation: GraphPresentation): VisibilityDeviations {
  return { reveal: new Set(presentation.reveal), showArchived: presentation.showArchived };
}

export function useCanvasPrefs(): CanvasPrefs {
  // Read once, in a lazy initializer, so the first render is the reader's own
  // arrangement. A repository with nothing stored gets the specification's
  // defaults, which is what the constants below are.
  const registration = currentRepo();
  const [settled] = useState(() => restoredState() !== null);
  const [preferences] = useState(() => restoredPreferences());
  const [presentation] = useState(() => restoredPresentation(registration ?? ''));

  const [view, setViewState] = useState<CanvasView>(() =>
    settled ? viewOf(presentation) : DEFAULT_VIEW,
  );
  const [visibility, setVisibilityState] = useState<VisibilityDeviations>(() =>
    settled ? visibilityOf(presentation) : NO_DEVIATIONS,
  );
  const [panelWidth, setPanelWidthState] = useState(() =>
    settled ? preferences.panelWidth : DEFAULT_PANEL_WIDTH,
  );
  const [activityOpen, setActivityOpenState] = useState(() =>
    settled ? preferences.activityOpen : DEFAULT_ACTIVITY_OPEN,
  );
  const [terminalWidth, setTerminalWidthState] = useState(() =>
    settled ? preferences.terminalWidth : DEFAULT_TERMINAL_WIDTH,
  );
  const [railMode, setRailModeState] = useState<RailMode>(() =>
    settled ? preferences.railMode : DEFAULT_RAIL_MODE,
  );
  const [terminalShell, setTerminalShellState] = useState<TerminalShell>(() =>
    settled ? (preferences.terminalShell ?? DEFAULT_TERMINAL_SHELL) : DEFAULT_TERMINAL_SHELL,
  );

  /**
   * Whether this hook may write.
   *
   * A window whose read has not landed holds the defaults, and writing one of
   * them would store a default over whatever was there. The ref rather than
   * the state so the callbacks below stay stable in identity: every one of
   * them is passed to a control that would otherwise re-render on each change.
   */
  const writable = useRef(settled);
  useEffect(() => {
    if (!writable.current && restoredState() !== null) writable.current = true;
  });
  const repoRef = useRef(registration);
  repoRef.current = registration;

  /**
   * The presentation follows a repository switch, in the render that switches.
   *
   * The canvas page is not remounted by a switch — "do not reload the webview
   * on repository switch" (decision 7) — so the lazy initializers above do not
   * run again, and without this the second repository would be drawn with the
   * first's view mode. A render-phase adjustment rather than an effect: an
   * effect would paint one frame of the wrong mode before correcting it.
   */
  const drawn = useRef(registration);
  if (drawn.current !== registration) {
    drawn.current = registration;
    const next = restoredPresentation(registration ?? '');
    setViewState(viewOf(next));
    setVisibilityState(visibilityOf(next));
  }

  const patchPresentation = useCallback((patch: PresentationPatch) => {
    const repo = repoRef.current;
    if (!writable.current || repo === null) return;
    savePresentation(repo, patch);
  }, []);

  return {
    view,
    setView: useCallback(
      (next: CanvasView) => {
        setViewState(next);
        // A toggle: deliberate, rare, and committed without debounce.
        patchPresentation({ viewMode: next.mode, direction: next.direction });
      },
      [patchPresentation],
    ),
    visibility,
    // Identity is preserved when the value has not moved: the canvas re-derives
    // its deviations on every bar change, most of which touch neither axis, and
    // a fresh-but-equal object would re-run everything hanging off the filter.
    setVisibility: useCallback(
      (next: VisibilityDeviations) => {
        setVisibilityState((previous) => {
          if (sameVisibility(previous, next)) return previous;
          patchPresentation({ reveal: [...next.reveal], showArchived: next.showArchived });
          return next;
        });
      },
      [patchPresentation],
    ),
    panelWidth,
    setPanelWidth: useCallback((next: number) => {
      setPanelWidthState(next);
      // A divider drag raises a value per frame: one write, of where it stopped.
      if (writable.current) savePreferences({ panelWidth: next }, true);
    }, []),
    activityOpen,
    setActivityOpen: useCallback((next: boolean) => {
      setActivityOpenState(next);
      if (writable.current) savePreferences({ activityOpen: next }, false);
    }, []),
    terminalWidth,
    setTerminalWidth: useCallback((next: number) => {
      setTerminalWidthState(next);
      if (writable.current) savePreferences({ terminalWidth: next }, true);
    }, []),
    railMode,
    setRailMode: useCallback((next: RailMode) => {
      setRailModeState(next);
      if (writable.current) savePreferences({ railMode: next }, false);
    }, []),
    terminalShell,
    setTerminalShell: useCallback((next: TerminalShell) => {
      setTerminalShellState(next);
      if (writable.current) savePreferences({ terminalShell: next }, false);
    }, []),
  };
}
