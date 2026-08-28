/**
 * The tab strip — the window's views over the one canvas, as a row.
 *
 * Under the header and above the outlet, per the ruling (`01m11eymwk`). It is
 * the only surface in the app that draws more than one tab, and it is
 * deliberately thin: what a tab is CALLED is `labels.ts`, and what opening,
 * closing or switching one DOES is `tabs.ts`. What is left here is the row.
 *
 * It subscribes to the store itself rather than taking the tabs as a prop, so
 * a camera raise or a filter edit re-renders this row and not the shell around
 * it — the shell holds the connection banner and the drafts transport, and
 * neither has anything to do with which tab is on screen.
 */

import { useMemo } from 'react';
import { useOrk } from '../data/connection.js';
import { ROOT, shortId } from '../data/graph.js';
import { subjectOf, tabLabels } from './labels.js';
import { useTabStore, useTabsState } from './useTabs.js';

/**
 * What a tab focused on the whole graph is called.
 *
 * The root is not a node and has no title — the breadcrumb draws it as a house
 * glyph and the rail's focus chip is simply absent for it — so the strip needs
 * a word of its own. "all" is the rail's word for the same thing: the count
 * anchor reads "showing N of M" against exactly this set.
 */
export const ROOT_TAB_TITLE = 'all';

export function TabStrip() {
  const store = useTabStore();
  const { tabs, activeId } = useTabsState();
  const { snapshot } = useOrk();

  /**
   * The focused nodes' titles, and only those.
   *
   * One pass over the snapshot per (snapshot, set-of-focuses) rather than a
   * whole id map: this row needs at most a handful of titles, and the map
   * `CanvasPage` builds for the canvas is not reachable from up here.
   *
   * Keyed on the focuses joined into a string, not on `tabs`, because the tab
   * array's identity changes on every camera raise and every keystroke in the
   * filter box. A space is a safe join — a focus is a ULID or `root`.
   */
  const focuses = tabs.map(subjectOf).join(' ');
  const titles = useMemo(() => {
    const wanted = new Set(focuses.split(' '));
    const found = new Map<string, string>();
    for (const node of snapshot?.nodes ?? []) {
      if (wanted.has(node.fm.id)) found.set(node.fm.id, node.fm.title);
    }
    return found;
    // `focuses` is the identity of the set of ids; `snapshot` is where titles
    // come from. Nothing else in the body varies.
  }, [focuses, snapshot]);

  const labels = tabLabels(tabs, (focus) =>
    focus === ROOT
      ? ROOT_TAB_TITLE
      : // A focus the snapshot does not have: a node archived out from under
        // this tab, or the first render of a window whose broadcast has not
        // landed. Its short id is what a person would use to go and look it up.
        (titles.get(focus) ?? shortId(focus)),
  );
  /** The last tab cannot close, so it is not drawn with a way to try. */
  const closable = tabs.length > 1;

  return (
    <div
      role="tablist"
      aria-label="canvas tabs"
      className="flex items-stretch gap-px border-b border-ink-800 bg-ink-900 px-2 text-xs"
    >
      {labels.map((label) => {
        const active = label.id === activeId;
        return (
          <div
            key={label.id}
            className={`flex items-center gap-1 rounded-t px-2 py-1 ${
              // Flat, on the ink scale, like every other surface in this
              // chrome: the active tab is the one that is lit, and there is no
              // accent colour in this app to spend on saying so.
              active ? 'bg-ink-800 text-ink-50' : 'text-ink-400 hover:bg-ink-850'
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => store.setActive(label.id)}
              title={label.hint ? `${label.title} (${label.hint})` : label.title}
              className="max-w-[14rem] truncate hover:text-ink-50"
            >
              {label.title}
              {label.hint && <span className="ml-1 text-ink-600">{label.hint}</span>}
            </button>
            {closable && (
              <button
                type="button"
                onClick={() => store.closeTab(label.id)}
                aria-label={`close ${label.title}`}
                title="close tab"
                className="text-ink-600 hover:text-ink-50"
              >
                ×
              </button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => store.openTab()}
        aria-label="new tab"
        title="a second view of what is on screen"
        className="px-2 py-1 text-ink-400 hover:text-ink-50"
      >
        +
      </button>
    </div>
  );
}
