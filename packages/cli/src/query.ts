import { OrkError } from '@ork/core';

/**
 * Read-only graph queries the CLI answers client-side from one `snapshot()`.
 * Search, backlinks and the frontier need nothing the snapshot doesn't already
 * carry — bodies for the corpus, `fm.edges` for the inverse index, `derived`
 * for blocking, plus the config the shared status predicates read against — so
 * none of them is a client op. When the graph outgrows a whole-snapshot scan
 * these promote to indexed core ops without the command surface changing.
 */

/**
 * `--since` as an instant: everything touched at or after it survives.
 *
 * Two forms, and deliberately only two. `<n>d` is a rolling window measured
 * back from now — `7d` is the last seven times twenty-four hours, which is
 * what the canvas's `touched within` control means by 7d, so the two surfaces
 * cannot answer the same question differently. `YYYY-MM-DD` is a wall-clock
 * date, read as LOCAL midnight: somebody typing a date means their own day,
 * and `new Date('2026-08-01')` would have read it as UTC and quietly moved the
 * boundary by up to a day.
 *
 * A form outside those two is a usage error rather than a filter that silently
 * matches nothing — `--since yesterday` is a reasonable thing to try, and a
 * listing that came back empty would look like an answer.
 */
export function parseSince(value: string, now: number = Date.now()): number {
  const days = /^(\d+)d$/.exec(value);
  if (days) {
    const n = Number(days[1]);
    if (n > 0) return now - n * 24 * 60 * 60 * 1000;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const at = new Date(year, month - 1, day);
    // Read back, because the Date constructor does not reject: month 13 rolls
    // into the next year and 31 February lands in March, so `--since
    // 2026-13-01` would silently become a different question.
    if (at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day) {
      return at.getTime();
    }
  }
  throw new OrkError(
    `--since expects <n>d (7d, 30d, 90d) or YYYY-MM-DD, got '${value}'`,
    'ORK_USAGE',
  );
}

// The pure queries themselves — recency, search, backlinks, the frontier —
// are the shared query adapter's (`@ork/core/remote`), where the server
// answers the same questions from the same functions. Re-exported under the
// names the commands already import.
export {
  backlinksOf,
  frontierOf,
  searchNodes,
  touchedSince,
  type Backlink,
  type FrontierEntry,
  type FrontierOptions,
  type MatchField,
  type SearchHit,
} from '@ork/core/remote';
