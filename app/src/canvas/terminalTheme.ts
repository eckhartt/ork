import type { ITerminalOptions, ITheme } from '@xterm/xterm';

/**
 * The terminal's look, derived from the chrome's own tokens.
 *
 * The pane used to carry four hex literals and xterm's stock ANSI palette,
 * on the grounds that a shell's colours are the shell's business. Two things
 * argued the other way. Stock xterm blue and bright-black are unreadable on
 * an ink ground — the two colours tools lean on hardest for paths and
 * comments — and the app already has a colour for each of the six ANSI hues:
 * a bug is red, a doc green, research yellow, a feature blue, a decision
 * magenta, a diagram cyan. So the terminal now speaks the app's palette: the
 * six chromatic slots come from the type tokens, black and white from the
 * ink scale, and the bright row is the same six lifted a step.
 *
 * Only the 16 ANSI slots and the defaults are touched. A tool that emits
 * 24-bit colour (`COLORTERM=truecolor` is set by the chassis) still paints
 * exactly what it asked for; `minimumContrastRatio` is the one thing that
 * reaches into those, and only to lift text that would otherwise vanish.
 *
 * Tokens are read as `oklch()` from `styles.css` and converted here, because
 * xterm parses hex and rgb but not oklch. Every conversion has a fallback:
 * a token that is missing or unparseable gets a constant that is the same
 * colour the token had when this file was written, so a terminal never opens
 * on xterm's defaults by accident.
 */

/** `--color-<name>` token values, as `getComputedStyle` hands them over. */
export type TokenReader = (name: string) => string;

/** The token behind each slot, and what to use when it cannot be read. */
const SLOTS = {
  background: ['ink-950', '#0f1117'],
  foreground: ['ink-50', '#f0f0f3'],
  cursor: ['ink-50', '#f0f0f3'],
  cursorAccent: ['ink-950', '#0f1117'],
  selectionBackground: ['ink-800', '#2b2e38'],
  selectionInactiveBackground: ['ink-850', '#232630'],
  // No scrollbar slots: xterm 5.5 has none, and the app's global scrollbar
  // rule in styles.css already draws the viewport's rail in ink.
  black: ['ink-900', '#191c23'],
  red: ['type-bug', '#ef6b70'],
  green: ['type-doc', '#7fbf9f'],
  yellow: ['type-research', '#d9b45c'],
  blue: ['type-feature', '#6ea6f2'],
  magenta: ['type-decision', '#c47fd8'],
  cyan: ['type-diagram', '#5fc2cb'],
  white: ['ink-200', '#c9cbd3'],
  brightBlack: ['ink-500', '#767a87'],
  brightWhite: ['ink-50', '#f0f0f3'],
} as const satisfies Partial<Record<keyof ITheme, readonly [string, string]>>;

/**
 * The six chromatic slots get a chroma floor. The type tokens were tuned for
 * a card badge beside its title, where a muted green is fine; in a terminal
 * a colour is often the whole message — a green tick, a red FAIL — at 13px,
 * and `doc`'s green at 0.10 read as grey-teal there. The hue is kept exactly.
 */
const CHROMA_FLOOR = 0.13;
const HUES = new Set(['red', 'green', 'yellow', 'blue', 'magenta', 'cyan']);

/** The bright row: the same six hues, lightness up a clear step. */
const BRIGHT = {
  brightRed: 'red',
  brightGreen: 'green',
  brightYellow: 'yellow',
  brightBlue: 'blue',
  brightMagenta: 'magenta',
  brightCyan: 'cyan',
} as const;
const BRIGHT_LIFT = 0.12;

const OKLCH = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*[\d.%]+)?\s*\)$/;

export interface Oklch {
  l: number;
  c: number;
  h: number;
}

/** `oklch(0.72 0.16 250)` → its parts, or null for anything else. */
export function parseOklch(value: string): Oklch | null {
  const match = OKLCH.exec(value.trim());
  if (!match) return null;
  const l = match[1]!.endsWith('%') ? Number(match[1]!.slice(0, -1)) / 100 : Number(match[1]);
  const c = Number(match[2]);
  const h = Number(match[3]);
  return [l, c, h].every(Number.isFinite) ? { l, c, h } : null;
}

/**
 * OKLCH → sRGB hex, clamped. The standard pipeline (Björn Ottosson's
 * matrices): oklch → oklab → LMS → linear sRGB → gamma. Out-of-gamut values
 * are clipped per channel, which is what a browser does too.
 */
export function oklchToHex({ l, c, h }: Oklch): string {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;

  const lin = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
  const gamma = (v: number) => {
    const x = Math.min(1, Math.max(0, v));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
  };
  return (
    '#' +
    lin.map((v) => Math.round(gamma(v) * 255).toString(16).padStart(2, '0')).join('')
  );
}

/** The colour behind `token`, or null when it cannot be read as oklch. */
function tokenColor(read: TokenReader, token: string): Oklch | null {
  try {
    return parseOklch(read(`--color-${token}`));
  } catch {
    return null;
  }
}

/** The theme for one set of tokens. Pure: tests hand it a map. */
export function terminalTheme(read: TokenReader): ITheme {
  const theme: Record<string, string> = {};
  const parsed: Record<string, Oklch | null> = {};
  for (const [slot, [token, fallback]] of Object.entries(SLOTS)) {
    const raw = tokenColor(read, token);
    const color = raw && HUES.has(slot) ? { ...raw, c: Math.max(raw.c, CHROMA_FLOOR) } : raw;
    parsed[slot] = color;
    theme[slot] = color ? oklchToHex(color) : fallback;
  }
  for (const [bright, base] of Object.entries(BRIGHT)) {
    const color = parsed[base];
    theme[bright] = color
      ? oklchToHex({ ...color, l: Math.min(1, color.l + BRIGHT_LIFT) })
      : liftHex(theme[base]!);
  }
  return theme as ITheme;
}

/** The bright fallback when the base was itself a fallback: a plain blend toward white. */
function liftHex(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const lift = (v: number) => Math.min(255, Math.round(v + (255 - v) * 0.25));
  const r = lift((n >> 16) & 0xff);
  const g = lift((n >> 8) & 0xff);
  const b = lift(n & 0xff);
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

/** Tokens as the live page has them. Null outside a document (a test). */
export function pageTokens(): TokenReader {
  if (typeof document === 'undefined') return () => '';
  const style = getComputedStyle(document.documentElement);
  return (name) => style.getPropertyValue(name);
}

/**
 * Everything about the terminal that is look rather than behaviour. Type is
 * a step up from the chrome's 12 — this is text that is read, not a label —
 * with the leading that SF Mono wants. An unfocused pane shows an outline
 * cursor so it reads as unfocused; a contrast floor of 3 lifts only what a
 * tool has painted invisible, and leaves everything else exactly as sent.
 */
export function terminalOptions(read: TokenReader = pageTokens()): ITerminalOptions {
  return {
    fontSize: 13,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontWeight: '400',
    fontWeightBold: '600',
    lineHeight: 1.2,
    letterSpacing: 0,
    cursorBlink: true,
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    minimumContrastRatio: 3,
    scrollback: 5_000,
    allowProposedApi: true,
    theme: terminalTheme(read),
  };
}
