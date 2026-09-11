/**
 * Whole-home work, as an observer sees it.
 *
 * Whole-home work — fresh initialization, a schema-only upgrade, initial
 * cutover staging — is the one place the driver's per-write yield is skipped,
 * because on this runtime it costs about a millisecond of timer floor per
 * contended write. What replaces it is a yield at every batch boundary,
 * "whether or not anything is waiting, so a health or stop request pending at
 * a boundary is answered before the next batch begins" (specification
 * `01M21RJYQP`, decision 6).
 *
 * That sentence is a claim about ordering, and this module is what makes it
 * checkable: the work counts its batches here, and the control-health handler
 * stamps the count it was answered at. A stamp between batch N and batch N+1
 * is the rule holding, observed rather than asserted.
 */
export const wholeHomeProgress = {
  /** Whole-home work is running right now. */
  active: false,
  /** Batches finished so far. */
  batch: 0,
  /** Batches expected, where the work knows; zero where it does not. */
  total: 0,
  /**
   * The batch count each control health was answered at, while whole-home work
   * was running. Bounded, because nothing consumes it in production.
   */
  healthAnsweredAt: [] as number[],
};

const STAMP_LIMIT = 64;

/** Called by the control-health handler, once per reply. */
export function noteControlHealth(): void {
  if (!wholeHomeProgress.active) return;
  if (wholeHomeProgress.healthAnsweredAt.length >= STAMP_LIMIT) return;
  wholeHomeProgress.healthAnsweredAt.push(wholeHomeProgress.batch);
}

/** Begin a run of whole-home work. Returns the finish. */
export function beginWholeHomeWork(total = 0): () => void {
  wholeHomeProgress.active = true;
  wholeHomeProgress.batch = 0;
  wholeHomeProgress.total = total;
  wholeHomeProgress.healthAnsweredAt = [];
  return () => {
    wholeHomeProgress.active = false;
  };
}

/** One batch is done. Called at every boundary, beside the yield. */
export function countBatch(): number {
  wholeHomeProgress.batch += 1;
  return wholeHomeProgress.batch;
}
