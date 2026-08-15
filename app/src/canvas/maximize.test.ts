import { describe, expect, it } from 'vitest';
import {
  HIDDEN_PANE,
  MAXIMIZE_PANES,
  MAXIMIZE_TITLE,
  PANE_STYLE,
  closingPane,
  effectiveMaximized,
  maximizeToken,
  maximizeTitle,
  paneLayout,
  restoresOnEscape,
  takesTyping,
  toggleMaximize,
  type MaximizePane,
  type Maximized,
} from './maximize.js';

/**
 * Maximize, decided.
 *
 * Everything the feature is easy to get wrong about is a question about state
 * — swapping without flashing through the split, an Escape two surfaces both
 * want, a maximize outliving the pane it names — and every one of them is
 * settled here rather than through a DOM. What the page does with the answers
 * is CSS, and `paneMaximize.test.ts` next door pins that it never becomes a
 * mount decision.
 */

/** Every state the page can be in, walked wherever a rule spans all of them. */
const STATES: readonly Maximized[] = [null, ...MAXIMIZE_PANES];

describe('the four panes', () => {
  it('are the domain every rule below is walked over', () => {
    expect([...MAXIMIZE_PANES]).toEqual(['terminal', 'panel', 'canvas', 'activity']);
  });
});

describe('the toggle', () => {
  it('maximizes from the split, and restores from itself', () => {
    for (const pane of MAXIMIZE_PANES) {
      expect(toggleMaximize(null, pane)).toBe(pane);
      expect(toggleMaximize(pane, pane)).toBeNull();
    }
  });

  it('SWAPS directly: maximizing B while A holds it never passes through the split', () => {
    // One state change, so there is no commit in which the split arrangement
    // is drawn again — that intermediate frame is the flash the ruling forbids.
    for (const from of MAXIMIZE_PANES) {
      for (const to of MAXIMIZE_PANES) {
        if (from === to) continue;
        expect(toggleMaximize(from, to)).toBe(to);
      }
    }
  });
});

describe('closing a pane', () => {
  it('restores first — a maximize never outlives what it is of', () => {
    for (const pane of MAXIMIZE_PANES) expect(closingPane(pane, pane)).toBeNull();
  });

  it('leaves another pane’s maximize exactly where it is', () => {
    // Closing the terminal from the rail while the panel is maximized is not a
    // gesture about the panel.
    for (const held of MAXIMIZE_PANES) {
      for (const closed of MAXIMIZE_PANES) {
        if (held === closed) continue;
        expect(closingPane(held, closed)).toBe(held);
      }
    }
    expect(closingPane(null, 'terminal')).toBeNull();
  });
});

describe('the maximize actually in force', () => {
  const all = { terminal: true, panel: true, activity: true };

  it('is the request itself while every pane it could name is open', () => {
    for (const state of STATES) expect(effectiveMaximized(state, all)).toBe(state);
  });

  it('drops a maximize whose pane is not on screen', () => {
    // The one that is not a close: a selected node can leave the graph under a
    // maximized panel, and the row must not be handed to nothing at all.
    expect(effectiveMaximized('panel', { ...all, panel: false })).toBeNull();
    expect(effectiveMaximized('terminal', { ...all, terminal: false })).toBeNull();
    expect(effectiveMaximized('activity', { ...all, activity: false })).toBeNull();
  });

  it('never drops the canvas, which is always there', () => {
    expect(effectiveMaximized('canvas', { terminal: false, panel: false, activity: false })).toBe(
      'canvas',
    );
  });
});

describe('what each region is doing', () => {
  it('is resting for all four while nothing is maximized', () => {
    for (const pane of MAXIMIZE_PANES) expect(paneLayout(pane, null)).toBe('resting');
  });

  it('is exactly one filling region and three hidden ones, in every maximize', () => {
    for (const maximized of MAXIMIZE_PANES) {
      const layouts = MAXIMIZE_PANES.map((pane) => paneLayout(pane, maximized));
      expect(layouts.filter((layout) => layout === 'fills')).toHaveLength(1);
      expect(layouts.filter((layout) => layout === 'hidden')).toHaveLength(3);
      expect(paneLayout(maximized, maximized)).toBe('fills');
    }
  });

  it('says nothing about mounting: hidden is a box, and the box is none', () => {
    // The whole feature rests on this. A shell and its socket, xyflow's
    // provider and camera latch, an editor's unsaved draft and a fetched
    // activity log are all in those subtrees, and none of them survives an
    // unmount — so the vocabulary has no word for one.
    expect(HIDDEN_PANE).toEqual({ display: 'none' });
    expect(PANE_STYLE.hidden).toBe(HIDDEN_PANE);
    expect(Object.keys(PANE_STYLE)).toEqual(['fills', 'hidden']);
  });

  it('lifts the maximized region’s width constraints, and writes no width back', () => {
    // `resting` is the region's own width the entire time — nothing here
    // stores or restores one, which is why the arrangement comes back exact.
    expect(PANE_STYLE.fills).toEqual({ width: '100%', minWidth: 0, maxWidth: 'none' });
  });
});

describe('the refit token', () => {
  it('is different in every state, so every transition re-frames the canvas', () => {
    const tokens = STATES.map(maximizeToken);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('names the split when there is one', () => {
    expect(maximizeToken(null)).toBe('split');
    expect(maximizeToken('terminal')).toBe('max:terminal');
  });
});

describe('escape', () => {
  const plain = { key: 'Escape', defaultPrevented: false, typing: false };

  it('restores the canvas, the panel and the feed', () => {
    for (const pane of ['panel', 'canvas', 'activity'] as const) {
      expect(restoresOnEscape(plain, pane)).toBe(true);
    }
  });

  it('never restores a maximized TERMINAL — escape there is the shell’s', () => {
    // xterm listens on a hidden textarea. vim, a pager and readline all want
    // this key, and a window that resized itself under them would be the pane
    // stealing a keystroke it does not own.
    expect(restoresOnEscape(plain, 'terminal')).toBe(false);
  });

  it('does nothing when nothing is maximized', () => {
    expect(restoresOnEscape(plain, null)).toBe(false);
  });

  it('refuses a keystroke a menu or prompt has already answered', () => {
    // Those surfaces call `preventDefault` when they close; the page's handler
    // runs last, on the window. One escape closes the popover OR restores the
    // layout, never both.
    expect(restoresOnEscape({ ...plain, defaultPrevented: true }, 'panel')).toBe(false);
  });

  it('refuses a keystroke typed into something', () => {
    expect(restoresOnEscape({ ...plain, typing: true }, 'panel')).toBe(false);
  });

  it('is only about escape', () => {
    for (const key of ['Enter', 'Esc', 'a', ' ']) {
      expect(restoresOnEscape({ ...plain, key }, 'canvas')).toBe(false);
    }
  });
});

describe('what counts as typing', () => {
  it('includes xterm’s textarea, which is why the shell keeps its keys', () => {
    expect(takesTyping({ tagName: 'TEXTAREA' })).toBe(true);
  });

  it('includes fields and the body editor’s contenteditable', () => {
    expect(takesTyping({ tagName: 'INPUT' })).toBe(true);
    expect(takesTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('is false for the canvas, a button, and nothing at all', () => {
    expect(takesTyping({ tagName: 'DIV', isContentEditable: false })).toBe(false);
    expect(takesTyping({ tagName: 'BUTTON' })).toBe(false);
    expect(takesTyping(null)).toBe(false);
    expect(takesTyping(undefined)).toBe(false);
  });
});

describe('the titles', () => {
  it('name the pane rather than the gesture, in both states, for all four', () => {
    for (const pane of MAXIMIZE_PANES) {
      const { maximize, restore } = MAXIMIZE_TITLE[pane];
      expect(maximize).not.toBe('');
      expect(restore).not.toBe('');
      expect(maximizeTitle(pane, null)).toBe(maximize);
      expect(maximizeTitle(pane, pane)).toBe(restore);
    }
  });

  it('offer a pane that is not the maximized one its maximize wording', () => {
    // Three of the four buttons are on screen beside the fourth's; each says
    // what pressing IT would do, not what the state happens to be.
    expect(maximizeTitle('panel', 'terminal')).toBe(MAXIMIZE_TITLE.panel.maximize);
  });

  it('promise the arrangement back, which is the property worth saying', () => {
    for (const pane of MAXIMIZE_PANES) {
      expect(MAXIMIZE_TITLE[pane].restore).toMatch(/restore/);
    }
  });

  it('mention escape everywhere it works, and nowhere it does not', () => {
    const escapes = (pane: MaximizePane) => MAXIMIZE_TITLE[pane].maximize.includes('esc or click');
    expect(escapes('terminal')).toBe(false);
    expect(MAXIMIZE_TITLE.terminal.maximize).toContain('esc stays the shell’s');
    for (const pane of ['panel', 'canvas', 'activity'] as const) expect(escapes(pane)).toBe(true);
  });
});
