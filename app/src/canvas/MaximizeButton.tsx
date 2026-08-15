import { MaximizeIcon } from './railIcons.js';
import { maximizeTitle, type Maximized, type MaximizePane } from './maximize.js';

/**
 * The maximize toggle a pane carries in its own header chrome.
 *
 * ONE button, mounted three times — the terminal's header, the node panel's,
 * the activity drawer's — so the three cannot come to look different, say
 * different things or read their state back differently. The canvas's toggle
 * is the fourth of the set and is deliberately not this component: the canvas
 * has no header of its own, so its button lives in the rail's view group and
 * wears the rail's own button chrome.
 *
 * It names itself, like every other icon-only control in this app: the title
 * comes from `MAXIMIZE_TITLE`, reads the live state back, and says which pane
 * it is about rather than restating the gesture.
 */
export function MaximizeButton({
  pane,
  maximized,
  onToggle,
  bordered = true,
}: {
  pane: MaximizePane;
  /** The whole state, not a boolean: the title reads it back. */
  maximized: Maximized;
  onToggle: () => void;
  /**
   * The one thing the three headers genuinely differ on: the node panel's
   * buttons carry no border, and a bordered one beside its ✕ would read as a
   * different kind of control.
   */
  bordered?: boolean;
}) {
  const on = maximized === pane;
  return (
    <button
      type="button"
      onClick={onToggle}
      title={maximizeTitle(pane, maximized)}
      aria-pressed={on}
      className={`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] text-[11px] hover:text-ink-50 ${
        bordered ? 'border' : 'hover:bg-ink-800'
      }`}
      style={
        bordered
          ? {
              borderColor: on ? 'var(--color-ink-700)' : 'var(--color-ink-800)',
              background: on ? 'var(--color-ink-800)' : undefined,
              color: on ? 'var(--color-ink-50)' : 'var(--color-ink-400)',
            }
          : { color: on ? 'var(--color-ink-50)' : 'var(--color-ink-500)' }
      }
    >
      <MaximizeIcon maximized={on} />
    </button>
  );
}
