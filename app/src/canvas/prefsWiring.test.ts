import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFERENCES, DEFAULT_PRESENTATION } from '@ork/core/types';
import { DEFAULT_ACTIVITY_OPEN } from './activityPrefs.js';
import { DEFAULT_RAIL_MODE } from './railPrefs.js';
import { DEFAULT_TERMINAL_SHELL } from './terminalShell.js';
import { DEFAULT_PANEL_WIDTH } from './splitPane.js';
import { DEFAULT_TERMINAL_WIDTH } from './terminalSplit.js';
import { DEFAULT_VIEW } from './viewMode.js';
import { NO_DEVIATIONS } from './visibility.js';

/**
 * Where the canvas's preferences are stored, and what a save costs
 * (`01M21W86W9`).
 *
 * Driving the hook would need a DOM, a router and a daemon; this app's renders
 * are static. So the two claims that matter are made the way this app makes
 * such claims: the defaults are checked by value against the specification's,
 * and the wiring is checked against the source.
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const src = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const HOOK = read('./useCanvasView.ts');

/** Every source file in the app, so a claim about "nowhere" can be made. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = `${dir}/${entry}`;
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}

describe('the defaults are the specification’s', () => {
  it('agrees with core, which is what the daemon stores when nothing is set', () => {
    // "Defaults are terminal width 600 px, node-panel width 416 px, rail auto,
    // activity closed, nested view mode, left-to-right tree direction, and no
    // visibility overrides" (specification `01M21RJYQP`, decision 6).
    expect(DEFAULT_TERMINAL_WIDTH).toBe(DEFAULT_PREFERENCES.terminalWidth);
    expect(DEFAULT_PANEL_WIDTH).toBe(DEFAULT_PREFERENCES.panelWidth);
    expect(DEFAULT_RAIL_MODE).toBe(DEFAULT_PREFERENCES.railMode);
    expect(DEFAULT_ACTIVITY_OPEN).toBe(DEFAULT_PREFERENCES.activityOpen);
    expect(DEFAULT_TERMINAL_SHELL).toBe(DEFAULT_PREFERENCES.terminalShell);
    expect(DEFAULT_VIEW).toEqual({
      mode: DEFAULT_PRESENTATION.viewMode,
      direction: DEFAULT_PRESENTATION.direction,
    });
    expect([...NO_DEVIATIONS.reveal]).toEqual(DEFAULT_PRESENTATION.reveal);
    expect(NO_DEVIATIONS.showArchived).toBe(DEFAULT_PRESENTATION.showArchived);
  });
});

describe('the hook opens on what was restored', () => {
  it('reads the stored values in lazy initializers, not in an effect', () => {
    // An effect would be a render too late: the window would paint the
    // defaults and then correct itself, which is exactly "overwrite restored
    // settings with defaults before their read completes" seen from the
    // reader's side.
    expect(HOOK).toContain('useState(() => restoredState() !== null)');
    expect(HOOK).toContain('useState(() => restoredPreferences())');
    expect(HOOK).toContain("useState(() => restoredPresentation(registration ?? ''))");
  });

  it('writes nothing until that read has landed', () => {
    expect(HOOK).toContain('const writable = useRef(settled);');
    expect(HOOK).toContain('if (writable.current) savePreferences(');
    expect(HOOK).toContain('if (!writable.current || repo === null) return;');
  });

  it('follows a repository switch, because presentation is per repository', () => {
    expect(HOOK).toContain('if (drawn.current !== registration) {');
  });
});

describe('what each gesture costs', () => {
  it('debounces the two drags and commits the toggles at once', () => {
    // "Debounce view snapshots and continuous pane gestures by 300 ms;
    // checkbox/toggle and open/close/select operations commit without
    // debounce" (decision 6). `true` is the debounce.
    expect(HOOK).toContain('savePreferences({ panelWidth: next }, true)');
    expect(HOOK).toContain('savePreferences({ terminalWidth: next }, true)');
    expect(HOOK).toContain('savePreferences({ activityOpen: next }, false)');
    expect(HOOK).toContain('savePreferences({ railMode: next }, false)');
    expect(HOOK).toContain('savePreferences({ terminalShell: next }, false)');
  });

  it('sends named fields rather than a whole document', () => {
    expect(HOOK).toContain('patchPresentation({ viewMode: next.mode, direction: next.direction })');
    expect(HOOK).toContain('patchPresentation({ reveal: [...next.reveal], showArchived: next.showArchived })');
  });
});

describe('a preference is no longer a commit', () => {
  it('nothing in the app reads or writes a layout document any more', () => {
    // "Presentation changes produce no Git commits" (decision 7), and
    // "layout-file preference writes are removed" (this ticket). Dragging a
    // divider used to write a file on the data branch.
    const offenders = sources(src).filter((path) => {
      const body = readFileSync(path, 'utf8');
      return body.includes("'writeLayout'") || body.includes("'readLayout'");
    });
    expect(offenders).toEqual([]);
  });

  it('leaves the canvas modules with their vocabulary and no storage', () => {
    for (const module of ['viewMode', 'visibility', 'splitPane', 'activityPrefs', 'terminalSplit', 'railPrefs']) {
      const body = readFileSync(`${here}${module}.ts`, 'utf8');
      expect(body, module).not.toMatch(/export function (read|write)[A-Z]/);
    }
  });
});
