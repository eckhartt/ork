import { useCallback, useEffect, useRef, useState } from 'react';
import { useOrk } from '../data/connection.js';
import {
  CANVAS_ID,
  DEFAULT_VIEW,
  readView,
  sameView,
  writeView,
  type CanvasView,
} from './viewMode.js';
import {
  NO_DEVIATIONS,
  readVisibility,
  sameVisibility,
  writeVisibility,
  type VisibilityDeviations,
} from './visibility.js';
import { DEFAULT_PANEL_WIDTH, readPanelWidth, writePanelWidth } from './splitPane.js';
import { DEFAULT_ACTIVITY_OPEN, readActivityOpen, writeActivityOpen } from './activityPrefs.js';
import { DEFAULT_RAIL_MODE, readRailMode, writeRailMode, type RailMode } from './railPrefs.js';
import {
  DEFAULT_TERMINAL_WIDTH,
  readTerminalWidth,
  writeTerminalWidth,
} from './terminalSplit.js';

/**
 * A toggle is deliberate and rare, and every save here is a commit on the data
 * branch — so this is short enough to feel immediate and long enough that
 * clicking twice to compare the two modes costs one commit rather than two.
 */
const SAVE_DEBOUNCE_MS = 600;

export interface CanvasPrefs {
  /** How this canvas is drawn. */
  view: CanvasView;
  setView: (next: CanvasView) => void;
  /**
   * How this canvas deviates from default visibility. `NO_DEVIATIONS` until
   * the stored layout has been read — which is also what an untouched canvas
   * stores, so the moments before the read land on the config's defaults.
   */
  visibility: VisibilityDeviations;
  setVisibility: (next: VisibilityDeviations) => void;
  /** Where the canvas/panel divider sits — the panel's width in px. */
  panelWidth: number;
  setPanelWidth: (next: number) => void;
  /** Whether the activity drawer is open along the bottom of the canvas region. */
  activityOpen: boolean;
  setActivityOpen: (next: boolean) => void;
  /**
   * Whether the filter rail's shape is the region's width to decide (`auto`)
   * or pinned to the icon strip (`collapsed`). Persisted for the same reason
   * the view mode is: it is a fact about how someone likes to look at the
   * graph, and a pin that came undone on every reload would not be a pin.
   */
  railMode: RailMode;
  setRailMode: (next: RailMode) => void;
  /**
   * Where the canvas/terminal divider sits — the terminal pane's width in px.
   * Remembered even while the pane is shut, so reopening it puts the shell
   * back exactly where it was rather than at a default nobody chose.
   */
  terminalWidth: number;
  setTerminalWidth: (next: number) => void;
}

/**
 * The canvas's persisted preferences — view mode, visibility deviations and
 * the split-pane divider — read from and written back to one `layout/`
 * document.
 *
 * One hook rather than one per key, because the write path is the whole
 * document: two writers each carrying their own copy of "the rest of the file"
 * would take turns restoring the other's stale key, one save at a time and
 * with a commit each. Here there is a single stored ref, and every save writes
 * both keys out of it.
 *
 * Reading waits for the daemon rather than firing on mount: `rpc` throws until
 * the socket is up, and the canvas mounts first. Writing waits for the read,
 * which is the part that matters — a save that went out before the stored
 * value had arrived would write the default over whatever was in the file, and
 * the setting would be quietly impossible to keep.
 */
export function useCanvasPrefs(): CanvasPrefs {
  const { rpc, status } = useOrk();
  const [view, setView] = useState<CanvasView>(DEFAULT_VIEW);
  const [visibility, setVisibility] = useState<VisibilityDeviations>(NO_DEVIATIONS);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [activityOpen, setActivityOpen] = useState(DEFAULT_ACTIVITY_OPEN);
  const [terminalWidth, setTerminalWidth] = useState(DEFAULT_TERMINAL_WIDTH);
  const [railMode, setRailMode] = useState<RailMode>(DEFAULT_RAIL_MODE);
  /** The whole layout document as last read or written. */
  const stored = useRef<unknown>(null);
  const loaded = useRef(false);
  /**
   * `rpc` takes a new identity on every broadcast, and neither effect below
   * wants to re-run on one: the read would repeat on every graph change, and
   * the save would restart its own debounce each time.
   */
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  });

  useEffect(() => {
    if (status !== 'online' || loaded.current) return;
    let cancelled = false;
    void rpcRef.current<unknown>('readLayout', [CANVAS_ID])
      .then((data) => {
        if (cancelled) return;
        stored.current = data;
        loaded.current = true;
        setView(readView(data));
        setVisibility(readVisibility(data));
        setPanelWidth(readPanelWidth(data));
        setActivityOpen(readActivityOpen(data));
        setTerminalWidth(readTerminalWidth(data));
        setRailMode(readRailMode(data));
      })
      .catch((err: unknown) => {
        // A canvas that cannot read its own preferences still opens, in the
        // state that is right when nothing is known: the defaults.
        console.warn('ork: could not read the canvas layout', err);
        if (!cancelled) loaded.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [status]);

  useEffect(() => {
    if (
      !loaded.current ||
      (sameView(view, readView(stored.current)) &&
        sameVisibility(visibility, readVisibility(stored.current)) &&
        panelWidth === readPanelWidth(stored.current) &&
        activityOpen === readActivityOpen(stored.current) &&
        terminalWidth === readTerminalWidth(stored.current) &&
        railMode === readRailMode(stored.current))
    ) {
      return;
    }
    const timer = setTimeout(() => {
      const next = writeRailMode(
        writeTerminalWidth(
          writeActivityOpen(
            writePanelWidth(
              writeVisibility(writeView(stored.current, view), visibility),
              panelWidth,
            ),
            activityOpen,
          ),
          terminalWidth,
        ),
        railMode,
      );
      stored.current = next;
      void rpcRef.current('writeLayout', [CANVAS_ID, next]).catch((err: unknown) => {
        // Not on the error banner: that is for writes a gesture asked for and
        // the daemon refused, and losing a preference is not that.
        console.warn('ork: could not save the canvas layout', err);
      });
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [view, visibility, panelWidth, activityOpen, terminalWidth, railMode]);

  return {
    view,
    setView: useCallback((next: CanvasView) => setView(next), []),
    visibility,
    // Identity is preserved when the value has not moved: the canvas re-derives
    // its deviations on every bar change, most of which touch neither axis, and
    // a fresh-but-equal object would re-run everything hanging off the filter.
    setVisibility: useCallback(
      (next: VisibilityDeviations) =>
        setVisibility((previous) => (sameVisibility(previous, next) ? previous : next)),
      [],
    ),
    panelWidth,
    setPanelWidth: useCallback((next: number) => setPanelWidth(next), []),
    activityOpen,
    setActivityOpen: useCallback((next: boolean) => setActivityOpen(next), []),
    terminalWidth,
    setTerminalWidth: useCallback((next: number) => setTerminalWidth(next), []),
    railMode,
    setRailMode: useCallback((next: RailMode) => setRailMode(next), []),
  };
}
