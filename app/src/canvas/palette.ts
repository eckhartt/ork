import { STATUS_CATEGORIES, type StatusCategory } from '@ork/core/types';

/**
 * How the canvas colours the status axis.
 *
 * Keyed by **category**, never by status name. Names belong to a type's config
 * entry and differ across types — a decision is `ruled` where a feature is
 * `done` — so a name-keyed palette would leave a repo's renamed status drawing
 * a colourless dot, and would make two words for the same state look like two
 * different states. Categories are a closed set in core, so this map is total
 * and a new one cannot appear without breaking this build.
 *
 * The values are `var()` references rather than colours: `styles.css` owns the
 * paint, and `palette.test.ts` pins that every token named here is declared
 * there.
 */
export const CATEGORY_COLOR: Record<StatusCategory, string> = {
  todo: 'var(--color-status-todo)',
  active: 'var(--color-status-active)',
  done: 'var(--color-status-done)',
  dropped: 'var(--color-status-dropped)',
};

/**
 * The archived axis, which is not a category: an archived node still carries
 * whatever outcome it reached. Its own colour, so a count badge can show both
 * facts at once.
 */
export const ARCHIVED_COLOR = 'var(--color-status-archived)';

/** A status whose name its type does not declare — a node the validator has
 *  already reported. It is drawn, in the colour of "no answer", rather than
 *  left with an invisible dot. */
export const UNKNOWN_CATEGORY_COLOR = 'var(--color-ink-600)';

export function categoryColor(category: StatusCategory | undefined): string {
  return category ? CATEGORY_COLOR[category] : UNKNOWN_CATEGORY_COLOR;
}

/**
 * The type axis. Shared by the canvas cards and the node panel's header so the
 * two never disagree about what colour a `spike` is. Types are open (config
 * can declare new ones), so unlike the category map this one is not total —
 * `typeColor` falls back to the neutral ink a card already used for a type it
 * had never heard of.
 */
export const TYPE_COLOR: Record<string, string> = {
  feature: 'var(--color-type-feature)',
  bug: 'var(--color-type-bug)',
  spike: 'var(--color-type-spike)',
  doc: 'var(--color-type-doc)',
  research: 'var(--color-type-research)',
  session: 'var(--color-type-session)',
  group: 'var(--color-type-group)',
  decision: 'var(--color-type-decision)',
  diagram: 'var(--color-type-diagram)',
};

export function typeColor(type: string): string {
  return TYPE_COLOR[type] ?? 'var(--color-ink-400)';
}

/**
 * The order categories are drawn in, which is not the order core declares them
 * in: a count badge reads left to right in the order a person scans for, so
 * what is moving comes first and what has stopped comes last. Core's own order
 * is the lifecycle's, and is right for a config file and wrong for a badge.
 */
export const CATEGORY_ORDER: readonly StatusCategory[] = ['active', 'todo', 'done', 'dropped'];

/** Both orders hold the same categories — a category added to core would
 *  otherwise be silently uncounted here. Cheap enough to assert at module load
 *  rather than only in a test. */
if (CATEGORY_ORDER.length !== STATUS_CATEGORIES.length) {
  throw new Error('CATEGORY_ORDER does not cover every status category');
}
