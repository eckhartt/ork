import { describe, expect, it } from 'vitest';
import { oklchToHex, parseOklch, terminalOptions, terminalTheme, type TokenReader } from './terminalTheme.js';

const TOKENS: Record<string, string> = {
  '--color-ink-950': 'oklch(0.16 0.01 260)',
  '--color-ink-50': 'oklch(0.95 0.005 260)',
  '--color-ink-800': 'oklch(0.28 0.016 260)',
  '--color-type-feature': 'oklch(0.72 0.16 250)',
  '--color-type-bug': 'oklch(0.68 0.19 10)',
  '--color-type-doc': 'oklch(0.75 0.1 160)',
};
const read: TokenReader = (name) => TOKENS[name] ?? '';

describe('oklch', () => {
  it('parses the token syntax styles.css uses, and rejects the rest', () => {
    expect(parseOklch('oklch(0.72 0.16 250)')).toEqual({ l: 0.72, c: 0.16, h: 250 });
    expect(parseOklch('  oklch(72% 0.16 250deg / 0.5) ')).toEqual({ l: 0.72, c: 0.16, h: 250 });
    expect(parseOklch('#123456')).toBeNull();
    expect(parseOklch('')).toBeNull();
    expect(parseOklch('oklch(x y z)')).toBeNull();
  });

  it('converts the corners of the space exactly', () => {
    expect(oklchToHex({ l: 0, c: 0, h: 0 })).toBe('#000000');
    expect(oklchToHex({ l: 1, c: 0, h: 0 })).toBe('#ffffff');
  });

  it('lands sRGB primaries within a rounding step', () => {
    // Reference values from the CSS Color 4 conversion of the primaries.
    const near = (hex: string, want: string) => {
      const ch = (s: string, i: number) => Number.parseInt(s.slice(1 + i * 2, 3 + i * 2), 16);
      for (const i of [0, 1, 2]) expect(Math.abs(ch(hex, i) - ch(want, i))).toBeLessThanOrEqual(2);
    };
    near(oklchToHex({ l: 0.6279554, c: 0.2576833, h: 29.2338851 }), '#ff0000');
    near(oklchToHex({ l: 0.8664396, c: 0.2948272, h: 142.4953389 }), '#00ff00');
    near(oklchToHex({ l: 0.4520137, c: 0.3132144, h: 264.0520206 }), '#0000ff');
  });

  it('clips what sRGB cannot show instead of overflowing a channel', () => {
    expect(oklchToHex({ l: 0.9, c: 0.4, h: 140 })).toMatch(/^#[0-9a-f]{6}$/);
    expect(oklchToHex({ l: 1.2, c: 0, h: 0 })).toBe('#ffffff');
  });
});

describe('terminalTheme', () => {
  const theme = terminalTheme(read);

  it('takes the ground and the chromatic slots from the tokens', () => {
    expect(theme.background).toBe(oklchToHex({ l: 0.16, c: 0.01, h: 260 }));
    expect(theme.blue).toBe(oklchToHex({ l: 0.72, c: 0.16, h: 250 }));
    expect(theme.red).toBe(oklchToHex({ l: 0.68, c: 0.19, h: 10 }));
    expect(theme.selectionBackground).toBe(oklchToHex({ l: 0.28, c: 0.016, h: 260 }));
  });

  it('makes the bright row the same hue a clear step lighter', () => {
    expect(theme.brightBlue).toBe(oklchToHex({ l: 0.84, c: 0.16, h: 250 }));
    expect(theme.brightRed).toBe(oklchToHex({ l: 0.8, c: 0.19, h: 10 }));
  });

  it('lifts a muted hue to the chroma floor, hue untouched', () => {
    expect(theme.green).toBe(oklchToHex({ l: 0.75, c: 0.13, h: 160 }));
    expect(theme.brightGreen).toBe(oklchToHex({ l: 0.87, c: 0.13, h: 160 }));
    // Already above the floor: unchanged.
    expect(theme.red).toBe(oklchToHex({ l: 0.68, c: 0.19, h: 10 }));
  });

  it('falls back to a constant, never to nothing, when a token is missing', () => {
    // yellow's token is absent from TOKENS above.
    expect(theme.yellow).toMatch(/^#[0-9a-f]{6}$/);
    expect(theme.brightYellow).toMatch(/^#[0-9a-f]{6}$/);
    expect(theme.brightYellow).not.toBe(theme.yellow);
    const bare = terminalTheme(() => '');
    for (const key of ['background', 'foreground', 'cursor', 'black', 'brightWhite', 'brightMagenta'] as const) {
      expect(bare[key]).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('survives a reader that throws', () => {
    const angry: TokenReader = () => {
      throw new Error('no document');
    };
    expect(terminalTheme(angry).background).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('fills every one of the sixteen ANSI slots', () => {
    const slots = [
      'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
    ] as const;
    for (const slot of slots) expect(theme[slot]).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('terminalOptions', () => {
  it('carries the theme and the reading settings', () => {
    const options = terminalOptions(read);
    expect(options.theme?.background).toBe(terminalTheme(read).background);
    expect(options.fontSize).toBe(13);
    expect(options.cursorInactiveStyle).toBe('outline');
    expect(options.minimumContrastRatio).toBe(3);
  });
});
