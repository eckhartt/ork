/**
 * The single serialized writer. Every mutation of the data branch flows
 * through one of these; there is exactly one path to a commit.
 */
export class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  get depth(): number {
    return this.pending;
  }

  run<T>(op: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const settle = () => {
      this.pending -= 1;
    };
    const next = this.tail.then(op, op);
    this.tail = next.then(settle, settle);
    return next;
  }

  /** Resolves once everything queued so far has settled. */
  async idle(): Promise<void> {
    while (this.pending > 0) {
      await this.tail.catch(() => {});
    }
  }
}
