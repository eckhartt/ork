import type { NavTarget } from './navigate.js';

/**
 * The follow debounce: attachment events in, at most one navigation out.
 *
 * "The UI debounces eligible attachments for 300 ms, the existing daemon-side
 * value relocated to the UI because the UI now owns Follow state, with
 * filter-then-debounce preserved; the UI cancels a pending attachment when
 * Follow turns off or the listener disconnects, and applies only the final
 * still-valid target" (specification `01M21RJYQP`, decision 8).
 *
 * **Why it moved.** The daemon used to hold this timer, which was fine while a
 * follow was a broadcast nobody could refuse. Follow is the window's now, and
 * two of the three things that cancel a pending follow — the toggle, and the
 * reader — are facts the daemon does not hold. A timer whose cancel conditions
 * live in another process is a timer that cannot be cancelled.
 *
 * **Filter, then debounce.** An attach that is not eligible is discarded
 * *before* the window: it neither opens one nor extends one. Follow being off
 * is the filter here — the daemon already dropped every attach with no tether
 * behind it — so flicking through sessions with Follow off costs nothing and,
 * more to the point, cannot delay the follow a reader who turns it back on is
 * owed.
 *
 * **Trailing, and sliding.** The last eligible attachment in a burst is the
 * one that lands, which is what makes cycling through the fleet in atc one tab
 * change rather than six.
 *
 * The *validity* half of "the final still-valid target" is not here. It is
 * `navigateTo`, which revalidates the repository and the node before it moves
 * anything: a target that went stale during the window is refused there, with
 * the reader's view left alone, rather than being screened out by a second
 * copy of the same check.
 */

/** The window this coalesces over — the daemon's old value, unchanged. */
export const FOLLOW_DEBOUNCE_MS = 300;

export interface FollowDebounceOptions {
  /** Whether Follow is on. Read at the moment an attachment arrives. */
  enabled: () => boolean;
  /** Perform the follow. Called with the last eligible target of the burst. */
  go: (target: NavTarget) => void;
  /** The window, overridable for a suite that does not want to spend it. */
  windowMs?: number;
  /** The timer, injected for the same reason. */
  schedule?: (run: () => void, ms: number) => () => void;
}

export class FollowDebounce {
  private pending: NavTarget | null = null;
  private cancelTimer: (() => void) | null = null;
  private readonly windowMs: number;
  private readonly schedule: (run: () => void, ms: number) => () => void;

  constructor(private readonly opts: FollowDebounceOptions) {
    this.windowMs = opts.windowMs ?? FOLLOW_DEBOUNCE_MS;
    this.schedule =
      opts.schedule ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
  }

  /** Is a follow waiting out its window? A test's question, and Retry's. */
  get waiting(): boolean {
    return this.pending !== null;
  }

  /**
   * One attachment event arrived.
   *
   * The filter is first and the window second, so an ineligible attach costs
   * nothing at all — not even the extension of a window somebody else's attach
   * opened.
   */
  offer(target: NavTarget): void {
    if (!this.opts.enabled()) return;
    this.pending = target;
    this.cancelTimer?.();
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null;
      const target = this.pending;
      this.pending = null;
      // Read again at the far end: the toggle may have gone off inside the
      // window through a path that did not call `cancel`, and a follow the
      // reader switched off a moment ago is not one they want.
      if (target !== null && this.opts.enabled()) this.opts.go(target);
    }, this.windowMs);
  }

  /**
   * Drop whatever is waiting.
   *
   * Three callers, and each is a rule: Follow turning off, the atc listener
   * disconnecting (an attachment nobody can still vouch for), and an explicit
   * zoom — "explicit zoom cancels a pending older automatic follow; later real
   * attachments can follow normally", which is why this clears the pending
   * target and not the debounce itself.
   */
  cancel(): void {
    this.pending = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }
}
