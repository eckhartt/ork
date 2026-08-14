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

/** A pulse trace: the activity feed toggle. */
export function ActivityIcon() {
  return (
    <Svg label="activity">
      <path d="M1.5 8 H4.5 L6.5 3.5 L9.5 12.5 L11.5 8 H14.5" />
    </Svg>
  );
}
