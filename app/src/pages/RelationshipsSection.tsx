import { typeColor } from '../canvas/palette.js';
import type { RelationshipEntry, RelationshipGroup } from './relationships.js';

/**
 * The panel's Relationships section: every relation the node has, both
 * directions, each row tagged with the target's type and named by title.
 *
 * The file is `RelationshipsSection.tsx` and not `Relationships.tsx` for a
 * boring reason worth writing down: `relationships.ts` sits beside it, and on
 * a case-insensitive filesystem — which is every Mac this is built on by
 * default — the two names are one module. The import silently resolves to the
 * wrong file and React renders `undefined`.
 *
 * It renders what `relationships()` decided and decides nothing itself beyond
 * paint. Two properties are load-bearing and are the ones the tests pin:
 *
 *  - a row is the panel's existing relation link — the same button, the same
 *    brightness-on-hover, the same `onOpen` — so following a relation from here
 *    is the one select-and-frame path the pane already had, not a second one;
 *  - a row whose target the graph does not know is not a link at all. A stale
 *    ULID in an edge is a fact worth showing and a route to nothing worth
 *    offering.
 */

/** The colour of "no answer" — an id the graph cannot resolve to a type. */
const UNKNOWN_COLOR = 'var(--color-ink-600)';

/**
 * The type column. A fixed minimum so titles line up under each other and a
 * reader can run an eye down either column; a type longer than the column
 * (config can declare any name) pushes its own title along and nothing else.
 */
const TAG_CLASS =
  'min-w-[58px] shrink-0 font-mono text-[9.5px] uppercase leading-[1.45] tracking-[0.08em]';

function Row({ entry, onOpen }: { entry: RelationshipEntry; onOpen: (id: string) => void }) {
  const color = entry.known ? typeColor(entry.type ?? '') : UNKNOWN_COLOR;
  const body = (
    <>
      {/* The type carries the colour so the title need not: a column of
          titles all in decision-magenta is a column nobody can read. */}
      <span className={TAG_CLASS} style={{ color }}>
        {entry.known ? (entry.type ?? '?') : '?'}
      </span>
      {/* Two lines, then clipped: a question-shaped title is the point of the
          row, and the tag column has already taken sixty pixels from it. */}
      <span
        className={`min-w-0 line-clamp-2 text-[12.5px] leading-[1.45] ${entry.known ? 'text-ink-200' : ''}`}
        style={entry.known ? undefined : { color }}
      >
        {entry.title}
      </span>
    </>
  );

  // Archived targets recede without leaving: still legible, plainly secondary,
  // and still their type's colour, because archiving did not change what they are.
  const row = (...extra: string[]): string =>
    [
      'flex w-full items-start gap-2 py-[3px] text-left',
      entry.archived ? 'opacity-55' : '',
      ...extra,
    ]
      .filter(Boolean)
      .join(' ');

  if (!entry.known) {
    return (
      <span className={row('cursor-default')} title={`${entry.id} — not on the graph`}>
        {body}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(entry.id)}
      title={entry.archived ? `open ${entry.title} — archived` : `open ${entry.title}`}
      className={row('cursor-pointer', 'hover:[filter:brightness(1.2)]')}
    >
      {body}
    </button>
  );
}

export function RelationshipsSection({
  groups,
  onOpen,
}: {
  groups: RelationshipGroup[];
  /**
   * The panel's own `onOpen` — select the target and frame it. Threaded
   * straight through so this section cannot grow a navigation of its own.
   */
  onOpen: (id: string) => void;
}) {
  return (
    <section className="mt-7 border-t border-ink-850 pt-4">
      <h2 className="font-mono text-[10px] uppercase tracking-[0.1em] text-ink-600">
        Relationships
      </h2>
      {groups.length === 0 ? (
        // One quiet line. A node with no relations is an ordinary node, not a
        // problem, and nothing here should suggest otherwise.
        <p className="mt-2.5 text-[12px] leading-[1.45] text-ink-600">No relations.</p>
      ) : (
        <div className="mt-3 flex flex-col gap-3.5">
          {groups.map((group) => (
            <div key={group.key} className="flex flex-col gap-px">
              <div className="mb-0.5 text-[11px] uppercase tracking-[0.06em] text-ink-600">
                {group.heading} <span className="text-ink-700">{group.count}</span>
              </div>
              {group.entries.map((entry) => (
                <Row key={`${group.key}:${entry.id}`} entry={entry} onOpen={onOpen} />
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
