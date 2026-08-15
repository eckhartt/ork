import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ActivityDrawer } from './ActivityDrawer.js';
import { MaximizeButton } from './MaximizeButton.js';
import { MAXIMIZE_PANES, type MaximizePane, type Maximized, type PaneLayout } from './maximize.js';
import { OrkProvider } from '../data/connection.js';

/**
 * Four panes, one maximize — the surfaces, and the shape of the page under
 * them.
 *
 * `maximize.test.ts` next door settles what the feature DECIDES. This is about
 * the two things a decision cannot make true on its own: that all four regions
 * offer the reader a way in and a way back out, and that hiding one is a box
 * and never a mount. The second is the load-bearing half — a shell and its
 * socket, xyflow's provider and camera latch, an editor's unsaved draft and a
 * fetched activity log all live in the subtrees this feature hides, and none of
 * them survives being torn down and rebuilt.
 *
 * Two of the four chromes cannot be rendered here at all: the terminal's
 * imports want a browser (`@xterm/addon-fit` reaches for `self` at load), and
 * the node panel subscribes to the draft store, which has no server snapshot.
 * So the button they mount is rendered directly and the mounts themselves are
 * checked in the source — the same split `nodeMenuMounts.test.tsx` makes, and
 * for the same reason: what is being claimed is a property of the code's shape.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const PAGE = read('../pages/CanvasPage.tsx');
const TERMINAL = read('./TerminalPane.tsx');
const PANEL = read('../pages/NodePanel.tsx');
const DRAWER = read('./ActivityDrawer.tsx');
const RAIL = read('./FilterRail.tsx');
const CANVAS = read('./Canvas.tsx');
const PROMPTS = read('./Prompts.tsx');

// ── the button, and the three chromes that mount it ──────────────────────

const button = (pane: MaximizePane, maximized: Maximized) =>
  renderToStaticMarkup(
    createElement(MaximizeButton, { pane, maximized, onToggle: () => {} }),
  );

describe('the pane’s own maximize button', () => {
  it('names itself in both states, for every pane', () => {
    // Icon-only, at 14px, and the rail's rule applies everywhere: a glyph is
    // not a label. Each title says which pane, so three of them side by side
    // are three different sentences.
    for (const pane of MAXIMIZE_PANES) {
      for (const maximized of [null, pane] as const) {
        const markup = button(pane, maximized);
        expect(markup).toMatch(/\stitle="[^"]+"/);
        // No word inside it — the title is doing all the work.
        expect(markup.replace(/<[^>]*>/g, '')).toBe('');
      }
    }
  });

  it('reads the live state back, in its title and its pressed state', () => {
    expect(button('activity', null)).toContain('aria-pressed="false"');
    expect(button('activity', 'activity')).toContain('aria-pressed="true"');
    expect(button('activity', null)).toContain('maximize the activity feed');
    expect(button('activity', 'activity')).toContain('restore the feed');
    // Another pane holding the workspace does not make THIS button a restore.
    expect(button('activity', 'terminal')).toContain('maximize the activity feed');
  });

  it('draws a different glyph maximized — a mode has to be visible', () => {
    expect(button('panel', null)).not.toBe(button('panel', 'panel'));
    expect(button('panel', null)).toContain('aria-label="maximize this pane"');
    expect(button('panel', 'panel')).toContain('aria-label="restore this pane"');
  });
});

describe('all four chromes carry a maximize', () => {
  it('is ONE button, mounted in the three panes that have a header', () => {
    // One component, so the three cannot come to look different or say
    // different things. A fourth mount appearing somewhere is what this
    // watches for.
    for (const [what, source] of [
      ['the terminal', TERMINAL],
      ['the node panel', PANEL],
      ['the activity drawer', DRAWER],
    ] as const) {
      expect(`${what}: ${/<MaximizeButton\b/.test(source)}`).toBe(`${what}: true`);
    }
    expect(RAIL).not.toContain('<MaximizeButton');
  });

  it('is in the rail’s view group for the canvas, which has no header', () => {
    // Beside the other controls about how you are looking at the graph, and
    // in BOTH shapes — the rail stays put while anything is maximized, so this
    // is the only way back from a maximized canvas.
    expect(RAIL).toContain('maximize canvas');
    expect(RAIL).toContain('restore panes');
    expect(RAIL.match(/<MaximizeIcon\b/g)).toHaveLength(2);
    // The title comes from the same table the other three read.
    expect(RAIL).toContain("maximizeTitle('canvas'");
  });

  it('passes the whole state to each of them, never a boolean', () => {
    // The button says what pressing IT would do, which needs to know which
    // pane holds the workspace rather than merely whether one does.
    for (const source of [TERMINAL, PANEL, DRAWER]) {
      expect(source).toMatch(/maximized=\{maximized\}/);
    }
  });
});

// ── the drawer: the one chrome that renders here ─────────────────────────

const drawer = (layout: PaneLayout, maximized: Maximized) =>
  renderToStaticMarkup(
    createElement(
      OrkProvider,
      null,
      createElement(ActivityDrawer, {
        snapshot: { nodes: [], problems: [] },
        config: null,
        selectedId: null,
        onSelect: () => {},
        onClose: () => {},
        layout,
        maximized,
        onToggleMaximize: () => {},
      }),
    ),
  );

describe('the activity drawer, rendered', () => {
  it('offers the toggle beside its close, titled', () => {
    expect(drawer('resting', null)).toContain('maximize the activity feed');
    expect(drawer('fills', 'activity')).toContain('restore the feed');
  });

  it('is a box that changes and never a component that goes', () => {
    // Every layout still renders the drawer's whole chrome: hiding it is a
    // style, so the log it fetched and the subscription keeping it fresh are
    // still there when the reader comes back.
    for (const layout of ['resting', 'fills', 'hidden'] as const) {
      expect(drawer(layout, layout === 'fills' ? 'activity' : 'terminal')).toContain('Activity');
    }
  });

  it('keeps its own height at rest, takes the column maximized, has no box hidden', () => {
    // The fixed height at rest is what makes restoring exact — it is never
    // stored, never restored, and never written to by this feature.
    expect(drawer('resting', null)).toContain('height:264px');
    const filled = drawer('fills', 'activity');
    expect(filled).toContain('flex-1');
    expect(filled).not.toContain('height:264px');
    expect(drawer('hidden', 'canvas')).toContain('display:none');
  });
});

// ── the page: hidden, never unmounted ────────────────────────────────────

describe('the page hides regions and mounts nothing differently', () => {
  it('swallows the split row and the drawer, and nothing above them', () => {
    // The ruling: the rail stays while anything is maximized. The breadcrumb
    // and the applied cluster stay with it, as ONE rule for all four panes —
    // they say where you are and what is filtering the graph, and both are as
    // true of a maximized pane as of a split one. So the maximize area starts
    // below them and ends after the drawer.
    const area = PAGE.indexOf('The maximize area');
    expect(area).toBeGreaterThan(0);
    expect(PAGE.indexOf('<FilterRail')).toBeLessThan(area);
    expect(PAGE.indexOf('<AppliedStrip')).toBeLessThan(area);
    expect(PAGE.indexOf('<ActivityDrawer')).toBeGreaterThan(area);
  });

  it('routes all four regions through the one layout rule', () => {
    for (const pane of MAXIMIZE_PANES) {
      expect(PAGE).toContain(`paneLayout('${pane}', maximized)`);
    }
  });

  it('mounts the canvas and the terminal on exactly the conditions it always did', () => {
    // The canvas is unconditional and the terminal is open-or-shut. Neither
    // mount mentions the maximize, which is what makes "the shell survives"
    // and "the camera latch survives" structural rather than careful.
    expect(PAGE.match(/<Canvas\b/g)).toHaveLength(1);
    expect(PAGE.match(/<TerminalPane\b/g)).toHaveLength(1);
    expect(PAGE.match(/\{terminalOpen && \(/g)).toHaveLength(1);
    // No JSX conditional anywhere in the page is guarded by the maximize.
    expect(PAGE).not.toMatch(/\{\s*maximiz[^}]*&&\s*\(/);
    // And nothing is keyed by it: a changing key is an unmount with extra steps.
    expect(PAGE).not.toMatch(/key=\{[^}]*maximiz/i);
  });

  it('hides with the shared style, so no region can grow its own idea of hidden', () => {
    expect(PAGE).toContain('HIDDEN_PANE');
    expect(PAGE).toContain('PANE_STYLE[terminalLayout]');
    expect(PAGE).toContain('PANE_STYLE[panelLayout]');
  });

  it('writes no width, no height and no preference when maximizing', () => {
    // The exact-restore criterion, as a property of the code: the maximize
    // touches none of the three stored geometries, so restoring is the state
    // going back to null and nothing else happening at all.
    const setters = PAGE.match(/prefs\.set(PanelWidth|TerminalWidth)\b/g) ?? [];
    // The divider's commit and its double-click reset, per pane — and nothing
    // this feature added.
    expect(setters).toHaveLength(4);
    expect(PAGE).not.toMatch(/maximiz[\s\S]{0,80}sessionStorage/);
    expect(PAGE).not.toMatch(/writeLayout[\s\S]{0,40}maximiz/);
  });

  it('gives the camera’s refit string the maximize state', () => {
    // Every transition — in, out, and between two panes — changes the token,
    // so restoring re-frames what the canvas was showing through the path
    // every other region change already uses.
    expect(PAGE).toMatch(/refit=\{`[^`]*\$\{maximizeToken\(maximized\)\}`\}/);
  });

  it('leaves the rail’s width measurement alone while the canvas has no box', () => {
    // Otherwise maximizing the TERMINAL would collapse the rail to its strip
    // — a measurement of zero — and expand it again on restore.
    expect(PAGE).toContain('if (!ready || !canvasShown) return;');
  });

  it('holds a camera frame it cannot take, rather than taking it against nothing', () => {
    expect(CANVAS).toContain('region.width === 0 || region.height === 0');
    expect(CANVAS).toMatch(/drawingCurrent,\s*refit,/);
  });
});

// ── escape, and who owns it ──────────────────────────────────────────────

describe('escape belongs to whoever answered it first', () => {
  it('is consumed by every menu and prompt that closes on it', () => {
    // The page's restore listens on the window, after all of these, and
    // refuses a keystroke somebody has already answered. Without the
    // `preventDefault` here, one Escape over an open popover would close the
    // popover AND dismantle the layout behind it.
    for (const [what, source] of [
      ['the rail’s popovers', RAIL],
      ['the canvas’s prompts', PROMPTS],
      ['the panel’s kebab', PANEL],
    ] as const) {
      const consumed = /if \(event\.key !== 'Escape'\) return;\s*event\.preventDefault\(\);/.test(
        source,
      );
      expect(`${what}: ${consumed}`).toBe(`${what}: true`);
    }
  });

  it('reaches the page last, on the window, in the bubble phase', () => {
    // Capture would put it in FRONT of the menus — which is where Ctrl+` goes,
    // deliberately, and exactly what this must not do.
    expect(PAGE).toContain("window.addEventListener('keydown', onKey);");
    expect(PAGE).toContain('restoresOnEscape(chord, maximized)');
    expect(PAGE).toContain('takesTyping(event.target as HTMLElement | null)');
  });

  it('leaves ctrl-` a way back out of a maximized terminal', () => {
    // The terminal is the one pane Escape does not restore, so its other key
    // has to work: an element with no box cannot take focus, and "give the
    // canvas its keyboard back" would otherwise be a keystroke that quietly
    // does nothing. The pane still does not close — the split comes back.
    expect(PAGE).toMatch(/if \(maximized === 'terminal'\) \{\s*setMaximizeRequest\(null\);/);
  });
});

// ── closing a maximized pane ─────────────────────────────────────────────

describe('closing a maximized pane restores first', () => {
  it('goes through the one rule, from every way a pane closes', () => {
    // The panel's close button, the terminal's (and the rail's toggle, which
    // shares `showTerminal`), the drawer's (and the rail's, sharing
    // `showActivity`).
    for (const pane of ['terminal', 'panel', 'activity'] as const) {
      expect(PAGE).toContain(`closingPane(was, '${pane}')`);
    }
  });

  it('and a pane that goes away on its own is dropped by the derivation', () => {
    // A selected node can leave the graph under a maximized panel. Deriving
    // the effective maximize is what makes "the workspace given to a pane that
    // is not there" unreachable rather than merely unlikely.
    expect(PAGE).toContain('effectiveMaximized(maximizeRequest, {');
    expect(PAGE).toContain('panel: selected !== null,');
  });
});
