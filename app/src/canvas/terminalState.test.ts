import { describe, expect, it } from 'vitest';
import {
  TERMINAL_OPEN_KEY,
  readTerminalFrame,
  readTerminalOpen,
  terminalOpenKey,
  terminalShortcut,
  writeTerminalOpen,
  type TerminalChord,
  type TerminalFocus,
} from './terminalState.js';

const chord = (over: Partial<TerminalChord> = {}): TerminalChord => ({
  key: '`',
  code: 'Backquote',
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  ...over,
});

const pane = (over: Partial<TerminalFocus> = {}): TerminalFocus => ({
  open: true,
  focused: false,
  ...over,
});

/**
 * Ctrl+` moves the KEYBOARD, and only opening also moves the pane.
 *
 * The third outcome is the one worth pinning: a second press hands the canvas
 * its keyboard back and leaves the terminal open. A plain open/close toggle
 * would make "put the focus back" cost you the shell you were reading, which
 * defeats the reason for having the two side by side in the first place.
 */
describe('the terminal shortcut', () => {
  it('opens a closed pane and takes the keyboard with it', () => {
    expect(terminalShortcut(chord(), pane({ open: false }))).toBe('open');
    expect(terminalShortcut(chord(), pane({ open: false, focused: true }))).toBe('open');
  });

  it('takes the keyboard when the pane is open and something else has it', () => {
    expect(terminalShortcut(chord(), pane({ focused: false }))).toBe('focus');
  });

  it('gives the keyboard back without closing the pane', () => {
    expect(terminalShortcut(chord(), pane({ focused: true }))).toBe('release');
  });

  it('answers to the physical key even where the layout puts something else on it', () => {
    expect(terminalShortcut(chord({ key: '§' }), pane())).toBe('focus');
    expect(terminalShortcut(chord({ code: 'IntlBackslash' }), pane())).toBe('focus');
  });

  it('is not interested in the key without ctrl', () => {
    expect(terminalShortcut(chord({ ctrlKey: false }), pane())).toBeNull();
  });

  it('leaves cmd-` and alt-` to whoever owns them', () => {
    expect(terminalShortcut(chord({ metaKey: true }), pane())).toBeNull();
    expect(terminalShortcut(chord({ altKey: true }), pane())).toBeNull();
  });

  it('ignores every other keystroke, including the rail’s own', () => {
    expect(terminalShortcut(chord({ key: '/', code: 'Slash' }), pane())).toBeNull();
    expect(terminalShortcut(chord({ key: 'c', code: 'KeyC' }), pane())).toBeNull();
    expect(terminalShortcut(chord({ key: '1', code: 'Digit1' }), pane())).toBeNull();
  });
});

describe('control frames from the chassis', () => {
  it('reads an exit note', () => {
    expect(readTerminalFrame('{"exit":{"note":"the shell exited (1)"}}')).toEqual({
      kind: 'exit',
      note: 'the shell exited (1)',
    });
  });

  it('says something rather than nothing when the note is missing or empty', () => {
    expect(readTerminalFrame('{"exit":{}}')).toEqual({ kind: 'exit', note: 'the shell is gone' });
    expect(readTerminalFrame('{"exit":{"note":""}}')).toEqual({
      kind: 'exit',
      note: 'the shell is gone',
    });
    expect(readTerminalFrame('{"exit":{"note":7}}')).toEqual({
      kind: 'exit',
      note: 'the shell is gone',
    });
  });

  it('reads a respawn, with what the new shell is', () => {
    expect(readTerminalFrame('{"respawned":{"shell":"tmux","note":null}}')).toEqual({
      kind: 'respawned',
      shell: 'tmux',
      note: null,
    });
    expect(
      readTerminalFrame(
        '{"respawned":{"shell":"plain","note":"tmux is not installed on PATH — this is a plain shell"}}',
      ),
    ).toEqual({
      kind: 'respawned',
      shell: 'plain',
      note: 'tmux is not installed on PATH — this is a plain shell',
    });
    // A chassis from before the shell had a name: still a respawn.
    expect(readTerminalFrame('{"respawned":{}}')).toEqual({ kind: 'respawned', shell: null, note: null });
    expect(readTerminalFrame('{"respawned":{"shell":"zellij","note":""}}')).toEqual({
      kind: 'respawned',
      shell: null,
      note: null,
    });
  });

  /**
   * Never throws, on anything. This runs on every text frame off a live
   * socket, and an unreadable one is a reason to ignore a message — not to
   * take down the pane that is showing somebody their shell.
   */
  it('shrugs at anything it does not understand', () => {
    expect(readTerminalFrame('not json at all').kind).toBe('unknown');
    expect(readTerminalFrame('').kind).toBe('unknown');
    expect(readTerminalFrame('null').kind).toBe('unknown');
    expect(readTerminalFrame('42').kind).toBe('unknown');
    expect(readTerminalFrame('"a string"').kind).toBe('unknown');
    expect(readTerminalFrame('[1,2,3]').kind).toBe('unknown');
    expect(readTerminalFrame('{"something-later":{}}').kind).toBe('unknown');
    expect(readTerminalFrame('{"exit":null}').kind).toBe('unknown');
  });
});

describe('whether the pane comes back', () => {
  const REPO = '/work/ork';
  const store = (initial?: string, key: string = terminalOpenKey(REPO)) => {
    const held = new Map<string, string>();
    if (initial !== undefined) held.set(key, initial);
    return {
      held,
      getItem: (name: string) => held.get(name) ?? null,
      setItem: (name: string, value: string) => void held.set(name, value),
    };
  };

  it('is shut until this session says otherwise', () => {
    expect(readTerminalOpen(store(), REPO)).toBe(false);
    expect(readTerminalOpen(store('shut'), REPO)).toBe(false);
  });

  /** The whole point: the shell survived the reload, so the pane must too. */
  it('comes back open when the session left it open', () => {
    expect(readTerminalOpen(store('open'), REPO)).toBe(true);
  });

  it('round-trips through the store', () => {
    const held = store();
    writeTerminalOpen(held, REPO, true);
    expect(readTerminalOpen(held, REPO)).toBe(true);
    writeTerminalOpen(held, REPO, false);
    expect(readTerminalOpen(held, REPO)).toBe(false);
  });

  it('opens shut rather than not at all when there is no storage', () => {
    expect(readTerminalOpen(undefined, REPO)).toBe(false);
    expect(readTerminalOpen(null, REPO)).toBe(false);
    expect(() => writeTerminalOpen(undefined, REPO, true)).not.toThrow();
  });

  it('survives a webview that has denied storage', () => {
    const denied = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(readTerminalOpen(denied, REPO)).toBe(false);
    expect(() => writeTerminalOpen(denied, REPO, true)).not.toThrow();
  });
});

describe('the key one repo answers under', () => {
  const OTHER = '/work/other';

  /**
   * The requirement behind rule 5's fallout: web storage is per origin, and
   * this app is one origin however many repos are open in it. Unscoped, the
   * pane a reader opened in one repo would come back open in the next.
   */
  it('keeps two repos apart', () => {
    const held = new Map<string, string>();
    const store = {
      getItem: (name: string) => held.get(name) ?? null,
      setItem: (name: string, value: string) => void held.set(name, value),
    };
    writeTerminalOpen(store, '/work/ork', true);
    writeTerminalOpen(store, OTHER, false);
    expect(readTerminalOpen(store, '/work/ork')).toBe(true);
    expect(readTerminalOpen(store, OTHER)).toBe(false);
  });

  it('names the repo it belongs to', () => {
    expect(terminalOpenKey('/work/ork')).toBe(`${TERMINAL_OPEN_KEY}:/work/ork`);
  });

  /** Browser dev and the welcome page: one document, one repo or none, and a
   *  suffix would only be a suffix. */
  it('is the bare key when there is no repo', () => {
    expect(terminalOpenKey(null)).toBe(TERMINAL_OPEN_KEY);
  });
});
