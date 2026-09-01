import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { XY } from './geometry.js';
import type { NodeMenuAction, NodeMenuItem } from './nodeMenu.js';
import {
  PRESENCE_DOT_COLOR,
  collapseState,
  useNodePresence,
} from './presence.js';

/**
 * The canvas asks its questions where the gesture happened — which type, which
 * relation, are you sure — rather than in a dialog in the middle of the screen.
 * These render outside the flow, above it, so no xyflow handler ever sees the
 * clicks that land in them.
 */

const MARGIN = 8;

export interface PromptShellProps {
  /** Where the gesture happened, in client coordinates. */
  at: XY;
  heading: string;
  error?: string | null;
  onDismiss: () => void;
  children: ReactNode;
}

export function PromptShell({ at, heading, error, onDismiss, children }: PromptShellProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState<XY | null>(null);

  // Measured, not guessed: a popover opened near the bottom edge has to know
  // its own height to stay on screen, and the height depends on the taxonomy.
  // The canvas frame is this element's offset parent, so the box to stay
  // inside comes from the DOM rather than from a prop that would have to be
  // kept in step with it.
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    const bounds = (ref.current?.offsetParent as HTMLElement | null)?.getBoundingClientRect();
    if (!box || !bounds) return;
    const x = Math.min(Math.max(at.x, bounds.left + MARGIN), bounds.right - box.width - MARGIN);
    const y = Math.min(Math.max(at.y, bounds.top + MARGIN), bounds.bottom - box.height - MARGIN);
    setOffset({ x: x - bounds.left, y: y - bounds.top });
    // `error` changes the height, so the clamp has to be redone when it appears.
  }, [at.x, at.y, error]);

  useEffect(() => {
    // Consumed, not merely observed: the page's maximize restore listens on the
    // window — after every document handler — and refuses a keystroke that has
    // already been answered. An open prompt owns Escape.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onDismiss();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onDismiss();
    };
    document.addEventListener('keydown', onKey);
    // Capture: a pointerdown on the pane is xyflow's to handle, and it would
    // otherwise pan the canvas out from under the question being asked.
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [onDismiss]);

  return (
    <div
      ref={ref}
      className="absolute z-20 w-60 rounded-md border border-ink-700 bg-ink-900 p-2 text-xs shadow-lg"
      style={{
        left: offset?.x ?? 0,
        top: offset?.y ?? 0,
        // Placed off-screen until it has been measured, so it never appears at
        // the wrong spot for a frame.
        visibility: offset ? 'visible' : 'hidden',
      }}
    >
      <div className="mb-1.5 flex items-start gap-1 text-[10px] uppercase tracking-wide text-ink-400">
        <span className="min-w-0 flex-1 truncate">{heading}</span>
        <button type="button" onClick={onDismiss} className="shrink-0 hover:text-ink-50" title="close">
          ✕
        </button>
      </div>
      {children}
      {error && (
        <div className="mt-1.5 border-t border-ink-800 pt-1.5 text-[11px]" style={{ color: 'var(--color-danger)' }}>
          {error}
        </div>
      )}
    </div>
  );
}

export function PromptButton({
  onClick,
  danger,
  children,
  title,
}: {
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="w-full rounded px-1.5 py-1 text-left text-ink-200 hover:bg-ink-800 hover:text-ink-50"
      style={danger ? { color: 'var(--color-danger)' } : undefined}
    >
      {children}
    </button>
  );
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

export function MenuBody({ items }: { items: readonly MenuItem[] }) {
  return (
    <div className="flex flex-col">
      {items.map((item) => (
        <PromptButton key={item.label} onClick={item.onSelect} danger={item.danger}>
          {item.label}
        </PromptButton>
      ))}
    </div>
  );
}

/**
 * THE node menu's rows — the second half of "identical by construction".
 *
 * `nodeMenuItems` makes both mounts agree on which items exist; this makes
 * them agree on what an item looks like, where the separators fall, and how
 * the submenu opens. The canvas's popover and the panel's kebab supply their
 * own chrome — one is placed at the pointer, the other hangs off a header
 * button — and then hand the whole list to this. There is no third place a
 * node-menu row is drawn.
 *
 * The submenu is an inline section rather than a flyout. A flyout needs
 * placement logic that knows about the surface it is on, and the two surfaces
 * here are a popover clamped to the canvas frame and a dropdown pinned to a
 * panel edge: one flyout, two placement rules, and the exact divergence this
 * component exists to prevent. Expanding in place needs none — both chromes
 * are already a box that grows downward.
 */
/**
 * The presence chip: the raw atc state string plus the session's lastMsg,
 * for the node the menu opened on. This is the ONE place the raw vocabulary
 * appears — the canvas's dot carries only the three-way collapse — and it
 * sits at the top of the menu because the menu is where the reader asked
 * about this node by name.
 *
 * Reads through the same store the dot does, so the two can never disagree:
 * no tether, or an atc connection that is down, and this renders nothing at
 * all — an unverified table shows no liveness anywhere.
 */
function PresenceMenuChip({ id }: { id: string | null }) {
  const presence = useNodePresence(id);
  if (!presence) return null;
  return (
    <div className="mb-1 flex items-center gap-1.5 rounded bg-ink-800 px-1.5 py-1 text-[11px]">
      <span
        aria-hidden
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ background: PRESENCE_DOT_COLOR[collapseState(presence.state)] }}
      />
      <span className="shrink-0 text-ink-200">{presence.state}</span>
      {presence.lastMsg && (
        <span className="truncate text-ink-400" title={presence.lastMsg}>
          {presence.lastMsg}
        </span>
      )}
    </div>
  );
}

export function NodeMenuBody({
  items,
  onPick,
  presenceId = null,
}: {
  items: readonly NodeMenuItem[];
  onPick: (action: NodeMenuAction) => void;
  /**
   * The node whose live-session chip to draw above the rows, when it has
   * one. Optional so a mount with no presence to show costs nothing; both
   * real mounts pass the same id they built the items from, and the chip
   * itself renders identically by construction — it lives only here.
   */
  presenceId?: string | null;
}) {
  /** The open submenu, by item key. One at a time; nothing is open at rest. */
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div className="flex flex-col">
      <PresenceMenuChip id={presenceId} />
      {items.map((item, index) => (
        <Fragment key={item.key}>
          {/* The ruled grouping, drawn wherever the band changes. Read off the
              items rather than counted out here, so a reordering in the
              builder moves the lines with it. */}
          {index > 0 && items[index - 1]!.group !== item.group && (
            <div className="my-1 border-t border-ink-800" />
          )}
          {item.submenu ? (
            <>
              <PromptButton
                onClick={() => setOpen((current) => (current === item.key ? null : item.key))}
              >
                <span className="flex items-center justify-between gap-2">
                  <span>{item.label}</span>
                  <span aria-hidden className="text-[10px] text-ink-500">
                    {open === item.key ? '▾' : '→'}
                  </span>
                </span>
              </PromptButton>
              {open === item.key && (
                <div className="ml-1.5 border-l border-ink-800 pl-1">
                  {item.submenu.map((entry) => (
                    <PromptButton key={entry.key} onClick={() => onPick(entry.action)}>
                      <span className="flex items-center justify-between gap-2">
                        <span>{entry.label}</span>
                        {/* Which one it already is. Picking it again is a write
                            the store simply accepts, so this is orientation
                            rather than a disabled state. */}
                        {entry.selected && (
                          <span aria-hidden className="text-[10px] text-ink-500">
                            ✓
                          </span>
                        )}
                      </span>
                    </PromptButton>
                  ))}
                </div>
              )}
            </>
          ) : (
            <PromptButton onClick={() => onPick(item.action)}>{item.label}</PromptButton>
          )}
        </Fragment>
      ))}
    </div>
  );
}

/** Something the canvas will not do, and why. Nothing to confirm. */
export function NoteBody({ text }: { text: string }) {
  return <div className="text-[11px] leading-snug text-ink-200">{text}</div>;
}

export function ConfirmBody({
  question,
  note,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  question: string;
  note?: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[11px] leading-snug text-ink-200">{question}</div>
      {note && <div className="text-[10px] text-ink-400">{note}</div>}
      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-400 hover:text-ink-50"
        >
          cancel
        </button>
        {/* Deliberately not autofocused: this is the destructive one, and the
            graph has no undo — a stray Return should not reach it. */}
        <button
          type="button"
          onClick={onConfirm}
          className="rounded border border-ink-700 px-1.5 py-0.5 text-[11px] hover:bg-ink-800"
          style={{ color: 'var(--color-danger)' }}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

export interface EdgeKind {
  name: string;
  /** The stroke the canvas draws this relation in — the picker shows the line
   *  you are about to get, not just its name. */
  color: string;
  dash?: string;
}

export function EdgeKindBody({
  kinds,
  onPick,
}: {
  kinds: readonly EdgeKind[];
  onPick: (kind: string) => void;
}) {
  return (
    <div className="flex flex-col">
      {kinds.map((kind) => (
        <PromptButton key={kind.name} onClick={() => onPick(kind.name)}>
          <span className="flex items-center gap-2">
            <svg width="22" height="6" viewBox="0 0 22 6" aria-hidden>
              <line
                x1="0"
                y1="3"
                x2="22"
                y2="3"
                stroke={kind.color}
                strokeWidth="2"
                strokeDasharray={kind.dash}
              />
            </svg>
            {kind.name}
          </span>
        </PromptButton>
      ))}
    </div>
  );
}

export interface CreateBodyProps {
  types: readonly string[];
  /**
   * Where a node of this type is born: its type's first declared status. Asked
   * per type rather than stated once, because each type declares its own words
   * — a new decision is `proposed` where a new feature is `todo` — and this
   * line is only worth drawing if it says what the store will actually write.
   */
  bornAt: (type: string) => string;
  onSubmit: (draft: { type: string; title: string }) => void;
  onCancel: () => void;
}

/**
 * Type and title, and nothing else: a new node's status is its type's own
 * opening word, and everything past that is the detail panel's job.
 */
export function CreateBody({ types, bornAt, onSubmit, onCancel }: CreateBodyProps) {
  const [type, setType] = useState(() => (types.includes('feature') ? 'feature' : (types[0] ?? '')));
  const [title, setTitle] = useState('');
  // The taxonomy arrives with the connection, so there is a moment where it is
  // not known — and a type picker with nothing in it would take a title and
  // then quietly do nothing with it.
  if (types.length === 0) return <NoteBody text="Waiting for the daemon's node types." />;
  return (
    <div className="flex flex-col gap-1.5">
      <select
        value={type}
        onChange={(event) => setType(event.target.value)}
        className="rounded border border-ink-700 bg-ink-850 px-1 py-0.5 text-[11px] text-ink-200"
      >
        {types.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      <input
        autoFocus
        value={title}
        placeholder="title"
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && title.trim()) onSubmit({ type, title });
          if (event.key === 'Escape') onCancel();
        }}
        className="rounded border border-ink-700 bg-ink-850 px-1.5 py-0.5 text-[11px] text-ink-50"
      />
      <div className="flex items-center justify-between text-[10px] text-ink-400">
        <span>status: {bornAt(type)}</span>
        <button
          type="button"
          onClick={() => onSubmit({ type, title })}
          disabled={!title.trim()}
          className="rounded border border-ink-700 px-1.5 py-0.5 text-ink-200 hover:text-ink-50 disabled:opacity-40"
        >
          create
        </button>
      </div>
    </div>
  );
}
