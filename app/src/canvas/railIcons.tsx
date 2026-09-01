/**
 * The rail's glyphs. The app has no icon set, and the design's placeholder
 * text glyphs (⌕ ⌗ ⌄ ◈ ☆ ⛭) render inconsistently at 30px on this platform —
 * so these are the smallest possible substitute: hand-drawn inline SVGs, one
 * module, `currentColor` throughout so the buttons' ink states paint them.
 * Nothing else in the app may import an icon from anywhere else; if a real
 * icon set ever arrives, this is the one file it replaces.
 */

import type { ReactNode } from 'react';

const SIZE = 14;

function Svg({ children, label }: { children: ReactNode; label: string }) {
  return (
    <svg
      width={SIZE}
      height={SIZE}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={label}
    >
      {children}
    </svg>
  );
}

/** A magnifier: the strip's search button. */
export function SearchIcon() {
  return (
    <Svg label="search">
      <circle cx="6.5" cy="6.5" r="4.5" />
      <path d="M10 10 L14 14" />
    </Svg>
  );
}

/** Boxes-in-a-box: the nested / tree layout switch. */
export function LayoutIcon() {
  return (
    <Svg label="layout mode">
      <rect x="1.5" y="1.5" width="13" height="13" rx="2" />
      <rect x="4.5" y="4.5" width="4" height="4" rx="1" />
      <rect x="8.5" y="8.5" width="4" height="4" rx="1" />
    </Svg>
  );
}

/** Chevrons folding together: collapse / expand all. */
export function CollapseIcon() {
  return (
    <Svg label="collapse and expand">
      <path d="M4 2.5 L8 6 L12 2.5" />
      <path d="M4 13.5 L8 10 L12 13.5" />
    </Svg>
  );
}

/**
 * A pane with a chevron: the rail's own collapse toggle.
 *
 * Two silhouettes rather than one glyph in two ink states — the divider sits
 * where the rail's edge will be and the chevron points the way it will travel,
 * so the button says which of the two shapes clicking asks for even at 14px
 * and even where the fill treatment is hard to read. Same reasoning as
 * `LockIcon`: a pinned rail is a mode, and a mode has to be visible.
 */
export function RailToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <Svg label={collapsed ? 'let the rail expand' : 'collapse the rail'}>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      {collapsed ? (
        <>
          <path d="M4.5 2.5 V13.5" />
          <path d="M8.6 5.8 L10.8 8 L8.6 10.2" />
        </>
      ) : (
        <>
          <path d="M6.5 2.5 V13.5" />
          <path d="M11.4 5.8 L9.2 8 L11.4 10.2" />
        </>
      )}
    </Svg>
  );
}

/** A diamond — the frontier accent's shape. */
export function FrontierIcon() {
  return (
    <Svg label="frontier">
      <path d="M8 1.8 L14.2 8 L8 14.2 L1.8 8 Z" />
    </Svg>
  );
}

/** A person: work flagged for one. */
export function NeedsYouIcon() {
  return (
    <Svg label="needs you">
      <circle cx="8" cy="5" r="2.6" />
      <path d="M2.8 14 C2.8 10.8 5 9.4 8 9.4 C11 9.4 13.2 10.8 13.2 14" />
    </Svg>
  );
}

/** A funnel: the applied-filters button. */
export function FilterIcon() {
  return (
    <Svg label="filters">
      <path d="M2 3 H14 L9.8 8.4 V13 L6.2 14.4 V8.4 Z" />
    </Svg>
  );
}

/**
 * A padlock: the camera lock. The shackle is drawn open when the lock is off,
 * so the button says which way it is even where the ink states are hard to
 * read — a suppressed camera is a mode, and a mode has to be visible.
 */
export function LockIcon({ locked }: { locked: boolean }) {
  return (
    <Svg label={locked ? 'camera locked' : 'camera unlocked'}>
      <rect x="3" y="7" width="10" height="7" rx="1.5" />
      {locked ? (
        <path d="M5.5 7 V4.6 A2.5 2.5 0 0 1 10.5 4.6 V7" />
      ) : (
        <path d="M5.5 7 V4.6 A2.5 2.5 0 0 1 10.5 4.6" />
      )}
    </Svg>
  );
}

/** A pulse trace: the activity feed toggle. */
export function ActivityIcon() {
  return (
    <Svg label="activity">
      <path d="M1.5 8 H4.5 L6.5 3.5 L9.5 12.5 L11.5 8 H14.5" />
    </Svg>
  );
}

/**
 * Four corner brackets: the maximize toggle, on all four panes.
 *
 * Two silhouettes rather than one glyph in two ink states — the corners point
 * out to say "this fills the workspace" and in to say "this goes back" — for
 * the reason `LockIcon` and `RailToggleIcon` give: a maximized pane is a mode,
 * and the way out of a mode has to be legible at 14px even where the fill
 * treatment is hard to read.
 */
export function MaximizeIcon({ maximized }: { maximized: boolean }) {
  return (
    <Svg label={maximized ? 'restore this pane' : 'maximize this pane'}>
      {maximized ? (
        <>
          <path d="M6.5 2 V6.5 H2" />
          <path d="M14 6.5 H9.5 V2" />
          <path d="M9.5 14 V9.5 H14" />
          <path d="M2 9.5 H6.5 V14" />
        </>
      ) : (
        <>
          <path d="M2 6 V2 H6" />
          <path d="M10 2 H14 V6" />
          <path d="M14 10 V14 H10" />
          <path d="M6 14 H2 V10" />
        </>
      )}
    </Svg>
  );
}

/**
 * A compass needle: the follow-atc toggle. Slashed when follow is off, for
 * the reason `LockIcon` draws its shackle open — a window that stopped
 * following the fleet is a mode, and a mode has to be visible at 14px even
 * where the fill treatment is hard to read.
 */
export function FollowIcon({ on }: { on: boolean }) {
  return (
    <Svg label={on ? 'following atc' : 'follow atc off'}>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M10.6 5.4 L9.2 9.2 L5.4 10.6 L6.8 6.8 Z" />
      {!on && <path d="M3.2 12.8 L12.8 3.2" />}
    </Svg>
  );
}

/** A prompt and a cursor rule: the terminal pane's toggle. */
export function TerminalIcon() {
  return (
    <Svg label="terminal">
      <path d="M2.5 4.5 L6 8 L2.5 11.5" />
      <path d="M8 11.5 H13.5" />
    </Svg>
  );
}
