import type { LocalState } from './state/localState.js';
import type { AppliedTether, StoredTether } from './state/tethers.js';

/**
 * The tether table as the daemon holds it: durable rows, runtime verification,
 * and the pins a verified tether takes on its repository.
 *
 * The rows live in local state (`state/tethers.ts`), keyed by agent-session
 * UUID and qualified by registration. What lives *here* is everything the
 * database deliberately does not store:
 *
 * - **Verification.** "Verification/presence is runtime state, not proof
 *   carried across restart" (specification `01M21RJYQP`, decision 6). A tether
 *   read back from the database is unverified. Only a **settled snapshot** —
 *   a connected atc listener that has been quiet for 250 ms — may say
 *   otherwise, because atc replays its fleet as upserts with no completeness
 *   marker and a half-replayed one is not a fleet.
 * - **The pin.** "A tether verified by a settled ATC snapshot pins its context,
 *   so an ATC reconnect can load tethered repositories; unverified tethers do
 *   not pin" (decision 3). The pin is what keeps a tethered repository's store,
 *   watcher and lock alive with nobody looking at it, and dropping it is what
 *   lets eviction proceed the moment a tether goes.
 * - **The reconcile that could not commit.** A live exit removes its tether in
 *   one transaction; if that transaction fails the tether is marked unverified,
 *   the failure is reported, and reconciliation is retried after storage
 *   recovery — never left presenting an exited session as valid presence.
 *
 * Three rules about *what may remove a row*, and they are the whole of the
 * reconcile's caution:
 *
 * 1. A **partial** snapshot removes nothing. Nothing here runs until the
 *    caller says the listener settled.
 * 2. A **disconnect** removes nothing. Entries are marked unverified and
 *    retained, and their pins are released — an unverified tether does not pin.
 * 3. A **settled** snapshot removes the sessions atc no longer has, or reports
 *    as exited, and nothing else.
 */

/** How long after a failed reconcile the daemon tries the removal again. */
export const TETHER_RECONCILE_RETRY_MS = 1_000;

/** One tether, with everything runtime knows about it. */
export interface TetherEntry extends StoredTether {
  /** The registration's display name — for a listing a human reads. */
  repo: string;
  /**
   * The checkout the registration last verified, or null.
   *
   * What lets a follow reach a repository this window does not have open: an
   * attachment names a registration and `repo.open` takes a path
   * (`01M21W893A`, and decision 8's "open/select the target repository").
   */
  checkout: string | null;
  /** A settled snapshot has seen this session alive. */
  verified: boolean;
  /**
   * Why this tether cannot be followed, or null.
   *
   * "Repository identity failures make tethers unusable for follow without
   * retargeting them" (decision 8). The row is retained either way: which node
   * a worker should be pointed at instead is the reader's call, and a daemon
   * that deleted the binding would have made it for them.
   */
  unusable: string | null;
}

/** What the atc listener knows about a session, as this module needs it. */
export interface SessionState {
  state: string;
  agentSessionID?: string;
}

export interface TethersOptions {
  /** This home's local state, or null while it is not open. */
  state: () => LocalState | null;
  /**
   * Pin a repository context by registration, building it if it is not live.
   *
   * Answers with the release, or null when this registration cannot be made
   * live — its directory is gone, it was replaced, or another home owns it.
   * That is the identity failure that makes a tether unusable for follow.
   */
  pin: (registration: string) => Promise<(() => void) | null>;
  /** One line per notable transition; defaults to stderr. */
  log?: (line: string) => void;
  /** The table changed in a way presence readers are owed. */
  onChange?: () => void;
  /** How long after a failed reconcile to retry it. */
  retryMs?: number;
  /** The retry clock, injected, so a suite fires it rather than waiting it out. */
  schedule?: (run: () => void, ms: number) => () => void;
}

export class Tethers {
  /** Every tether, by agent-session UUID — the primary key, here as there. */
  private rows = new Map<string, TetherEntry>();
  /** The pin each verified, usable tether holds on its repository. */
  private pins = new Map<string, () => void>();
  /**
   * Sessions whose removal could not be committed.
   *
   * They are unverified and pinless from the moment the failure is seen, so
   * nothing presents them as live presence, and the retry keeps trying to make
   * the rows agree with that.
   */
  private failed = new Set<string>();
  /** One reconcile at a time: pinning is async, and two would race their pins. */
  private working: Promise<void> = Promise.resolve();
  private retry: (() => void) | null = null;
  private stopped = false;

  private readonly state: () => LocalState | null;
  private readonly pinFor: (registration: string) => Promise<(() => void) | null>;
  private readonly log: (line: string) => void;
  private readonly onChange: () => void;
  private readonly retryMs: number;
  private readonly schedule: (run: () => void, ms: number) => () => void;

  constructor(opts: TethersOptions) {
    this.state = opts.state;
    this.pinFor = opts.pin;
    this.log = opts.log ?? ((line) => process.stderr.write(line + '\n'));
    this.onChange = opts.onChange ?? (() => {});
    this.retryMs = opts.retryMs ?? TETHER_RECONCILE_RETRY_MS;
    this.schedule =
      opts.schedule ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  /**
   * Read the durable table in, all of it unverified.
   *
   * "Tethers survive a daemon restart as unverified until a settled snapshot":
   * this is that sentence. Nothing is pinned here either — a pin follows
   * verification, and nothing has verified anything yet.
   */
  async load(): Promise<void> {
    const state = this.state();
    if (state === null) return;
    const stored = await state.tethers();
    this.rows = new Map(
      stored.map((row) => [
        row.agentSessionID,
        {
          agentSessionID: row.agentSessionID,
          registration: row.registration,
          node: row.node,
          createdAt: row.createdAt,
          repo: row.repo,
          checkout: row.checkout,
          verified: false,
          unusable: row.available ? null : 'this repository was replaced or is no longer available',
        } satisfies TetherEntry,
      ]),
    );
  }

  list(): TetherEntry[] {
    return [...this.rows.values()];
  }

  /** One session's tether, or undefined. */
  get(agentSessionID: string): TetherEntry | undefined {
    return this.rows.get(agentSessionID);
  }

  /** Every tether on one repository. */
  forRegistration(registration: string): TetherEntry[] {
    return this.list().filter((row) => row.registration === registration);
  }

  /**
   * Bind a session to a repository's node.
   *
   * `live` is whether the caller resolved this session against a *connected*
   * listener's session map, which every acquisition does — "new tether
   * acquisition requires a verified current session and a valid target node".
   * A tether taken that way starts verified and pins immediately; there is
   * nothing a settled snapshot could add that the resolution did not already
   * establish.
   */
  async tether(
    input: {
      agentSessionID: string;
      registration: string;
      node: string;
      retether: boolean;
      /** The checkout the caller's handle names, for a follow that must Open. */
      checkout?: string | null;
    },
    live: boolean,
  ): Promise<{ applied: AppliedTether; entry: TetherEntry }> {
    const state = this.requireState();
    const applied = await state.applyTether(input);
    const previous = this.rows.get(input.agentSessionID);
    if (previous !== undefined && !applied.noop) {
      // The binding moved: whatever the old one pinned is no longer tethered.
      this.unpin(input.agentSessionID);
    }
    const entry: TetherEntry = {
      ...applied.tether,
      repo: previous?.repo ?? input.registration,
      checkout: input.checkout ?? previous?.checkout ?? null,
      verified: applied.noop ? (previous?.verified ?? false) : false,
      unusable: applied.noop ? (previous?.unusable ?? null) : null,
    };
    this.rows.set(entry.agentSessionID, entry);
    if (live) {
      entry.verified = true;
      await this.verify(entry);
    }
    this.onChange();
    return { applied, entry: this.rows.get(entry.agentSessionID) ?? entry };
  }

  /**
   * Clear one repository's node tether, whoever holds it.
   *
   * Never touches a claim, and needs no atc connection: housekeeping must work
   * when the fleet is unreachable, because a close-out step that only worked
   * beside a live atc would be one a finished worker could not run.
   */
  async untether(registration: string, node: string): Promise<number> {
    const state = this.requireState();
    const removed = await state.removeTether(registration, node);
    for (const row of removed) {
      this.unpin(row.agentSessionID);
      this.rows.delete(row.agentSessionID);
      this.failed.delete(row.agentSessionID);
    }
    if (removed.length > 0) this.onChange();
    return removed.length;
  }

  /**
   * Reconcile against a **settled** snapshot: the caller owes the quiesce.
   *
   * Absent or exited sessions lose their tethers, in one transaction. Every
   * other tether is verified and pins its repository, which is how an atc
   * reconnect brings tethered repositories back up — a pin builds the context
   * if it is not live, so a repository nobody has opened this daemon run is
   * loaded by the tether alone.
   */
  settled(sessions: ReadonlyMap<string, SessionState>): Promise<void> {
    return this.enqueue(() => this.reconcile(sessions));
  }

  /**
   * atc went away: keep every row, verify none of them, hold no pin.
   *
   * "A transient disconnect marks entries unverified and retains them; do not
   * reconcile against a partial snapshot." Releasing the pins is the other
   * half of the same rule — an unverified tether does not pin, so a repository
   * held open only by a tether nobody can check becomes evictable again.
   */
  disconnected(): void {
    let changed = false;
    for (const entry of this.rows.values()) {
      if (entry.verified) changed = true;
      entry.verified = false;
      this.unpin(entry.agentSessionID);
    }
    if (changed) this.onChange();
  }

  /** Give every pin back. Called when the service stops. */
  stop(): void {
    this.stopped = true;
    if (this.retry !== null) {
      this.retry();
      this.retry = null;
    }
    for (const id of [...this.pins.keys()]) this.unpin(id);
  }

  /** True while a removal is owed to storage that refused it. */
  get reconcilePending(): boolean {
    return this.failed.size > 0;
  }

  // ── the reconcile ───────────────────────────────────────────────────

  private async reconcile(sessions: ReadonlyMap<string, SessionState>): Promise<void> {
    if (this.stopped) return;
    const gone: string[] = [];
    const alive: TetherEntry[] = [];
    for (const entry of this.rows.values()) {
      const session = sessions.get(entry.agentSessionID);
      if (session === undefined || session.state === 'exited') gone.push(entry.agentSessionID);
      else alive.push(entry);
    }
    // A session that exited is not presented as live presence for one moment
    // longer, whether or not the row can be deleted right now.
    let changed = false;
    for (const id of gone) {
      const entry = this.rows.get(id);
      if (entry !== undefined && entry.verified) changed = true;
      if (entry !== undefined) entry.verified = false;
      this.unpin(id);
    }
    if (gone.length > 0) changed = (await this.remove(gone)) || changed;
    for (const entry of alive) {
      if (!entry.verified) {
        entry.verified = true;
        changed = true;
      }
      changed = (await this.verify(entry)) || changed;
    }
    if (changed) this.onChange();
  }

  /**
   * Remove the named sessions' tethers, in one transaction.
   *
   * On failure the rows stay — there is nothing else they could do — but they
   * are already unverified and pinless, the failure is reported once, and a
   * retry is scheduled. "If that persistence fails, mark it unverified, report
   * the failure, and retry reconciliation after storage recovery; never keep
   * presenting exited presence as valid."
   */
  private async remove(agentSessionIDs: string[]): Promise<boolean> {
    const state = this.state();
    if (state === null) {
      this.hold(agentSessionIDs, 'this home has no local state open');
      return false;
    }
    try {
      await state.removeTethersFor(agentSessionIDs);
    } catch (err) {
      this.hold(agentSessionIDs, (err as Error).message);
      return false;
    }
    for (const id of agentSessionIDs) {
      this.rows.delete(id);
      this.failed.delete(id);
    }
    if (this.failed.size === 0 && this.retry !== null) {
      this.retry();
      this.retry = null;
    }
    return true;
  }

  /** Record a removal storage refused, report it once, and schedule the retry. */
  private hold(agentSessionIDs: string[], why: string): void {
    const fresh = agentSessionIDs.filter((id) => !this.failed.has(id));
    for (const id of agentSessionIDs) this.failed.add(id);
    if (fresh.length > 0) {
      this.log(
        `tethers: could not remove ${fresh.length} exited session tether(s) — ${why}; ` +
          'they are marked unverified and the removal will be retried',
      );
    }
    this.scheduleRetry();
  }

  /**
   * Try the owed removals again, on a timer.
   *
   * The retry is what "after storage recovery" means from in here: nothing
   * announces that SQLite is well again, so the reconcile asks. It reschedules
   * itself while anything is still owed, and stops the moment nothing is.
   */
  private scheduleRetry(): void {
    if (this.stopped || this.retry !== null) return;
    this.retry = this.schedule(() => {
      this.retry = null;
      if (this.failed.size === 0) return;
      void this.enqueue(async () => {
        const owed = [...this.failed].filter((id) => this.rows.has(id));
        if (owed.length === 0) {
          this.failed.clear();
          return;
        }
        if (await this.remove(owed)) this.onChange();
        else this.scheduleRetry();
      });
    }, this.retryMs);
  }

  /**
   * Take the pin a verified tether owes its repository, if it can.
   *
   * A registration that cannot be made live leaves the tether in place and
   * unusable, with the reason a reader can act on. Answers whether anything
   * a presence reader can see changed.
   */
  private async verify(entry: TetherEntry): Promise<boolean> {
    if (this.stopped) return false;
    if (!entry.verified) return false;
    if (this.pins.has(entry.agentSessionID)) return false;
    let release: (() => void) | null = null;
    let reason: string | null = null;
    try {
      release = await this.pinFor(entry.registration);
      if (release === null) reason = 'this repository is not available on this machine';
    } catch (err) {
      reason = (err as Error).message;
    }
    // The row may have been removed or re-pointed while the pin was being
    // taken; a pin on a repository nothing is tethered to any more is one
    // nobody would ever give back.
    const current = this.rows.get(entry.agentSessionID);
    if (current === undefined || current.registration !== entry.registration || this.stopped) {
      release?.();
      return false;
    }
    const before = current.unusable;
    if (release === null) {
      current.unusable = reason;
      return before !== current.unusable;
    }
    this.pins.set(entry.agentSessionID, release);
    current.unusable = null;
    return before !== null;
  }

  private unpin(agentSessionID: string): void {
    const release = this.pins.get(agentSessionID);
    if (release === undefined) return;
    this.pins.delete(agentSessionID);
    release();
  }

  /** Serialize the async work, so two reconciles cannot race their pins. */
  private enqueue(run: () => Promise<void>): Promise<void> {
    const next = this.working.then(run, run);
    this.working = next.catch((err: Error) => {
      this.log(`tethers: reconcile failed — ${err.message}`);
    });
    return this.working;
  }

  private requireState(): LocalState {
    const state = this.state();
    if (state === null) {
      throw new Error('this home has no local state open, so it cannot record a tether');
    }
    return state;
  }
}
