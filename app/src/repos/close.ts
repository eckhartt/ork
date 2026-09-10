/**
 * Closing a repository, in the order the specification puts it in.
 *
 * "Closing a repository first flushes its drafts and pending view state.
 * Failure keeps it open with Retry and the specific problem. Successful close
 * atomically removes it from the open list" (specification `01M21RJYQP`,
 * decision 7).
 *
 * The order is the whole of it, and it is why this is its own module rather
 * than a method on the connection: the flush belongs to the draft store, the
 * removal belongs to the connection, and neither of them may decide on its own
 * that unsaved text is acceptable to drop. Everything is injected, so what a
 * close does can be pinned without a daemon, a chassis or a DOM.
 *
 * Pending *view* state is not flushed here because there is none to flush yet:
 * tabs and the open list live in memory for this window's lifetime, and
 * writing them to local state is the next ticket (`01M21W86W9`). When it lands
 * its flush goes here, beside the draft flush and before the removal.
 */

export interface CloseSteps {
  /** Save everything outstanding in this registration, and settle. */
  flush: (registration: string) => Promise<void>;
  /** What is still unsaved there afterwards, or null. The close's verdict. */
  unsaved: (registration: string) => string | null;
  /** Drop the saved drafts of a repository that is going. */
  forget: (registration: string) => void;
  /** Unsubscribe, give the handle back, take the entry off the list. */
  close: (key: string) => Promise<void>;
  /** Keep it open, with the reason and a Retry. */
  failed: (key: string, reason: string) => void;
}

/** The repository being closed, as much of it as this needs. */
export interface Closing {
  key: string;
  /** Null for an entry whose Open never resolved: nothing was ever typed in
   *  it, and there is no registration to flush. */
  registration: string | null;
}

/**
 * Close it, or say why it stayed.
 *
 * Answers whether the repository went. A false answer has already recorded the
 * reason through `failed`, so the caller has nothing to report.
 */
export async function closeRepo(steps: CloseSteps, repo: Closing): Promise<boolean> {
  const { key, registration } = repo;
  if (registration !== null) {
    await steps.flush(registration);
    const unsaved = steps.unsaved(registration);
    if (unsaved !== null) {
      steps.failed(key, unsaved);
      return false;
    }
    // Everything is saved by here — a close with anything outstanding never
    // reaches this line — so the drafts go with the repository. Text with no
    // repository to save through is text nothing could ever land.
    steps.forget(registration);
  }
  await steps.close(key);
  return true;
}
