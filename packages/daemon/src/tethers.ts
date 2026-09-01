import { readFile, rename, writeFile } from 'node:fs/promises';

/**
 * The tether table: which live atc session is working on which node.
 *
 * A tether is machine-local session state, so it lives with the daemon — an
 * in-memory map plus `tethers.json` beside the daemon socket, under the git
 * common dir. Nothing here ever touches node files: node frontmatter is
 * repo-truth, and this table is exactly the state that must never land on the
 * data branch.
 *
 * Keys are `agentSessionID` — the Claude Code session UUID, the durable id.
 * atc session ids are minted fresh on every atc daemon start, so they are
 * resolution input (see server.ts), never storage.
 *
 * Two rules, from the spec:
 * - **Session side, first-wins**: a session already tethered to a different
 *   node is refused (`ORK_TETHERED`) unless it says `--retether`. The guard
 *   exists because `$ATC_SESSION_ID` is inherited by Claude subagents, and a
 *   stray subagent tether must fail mechanically. Re-tethering the node
 *   already held is a no-op success, so restarts are safe.
 * - **Node side, last-wins**: a node holds at most one tether; a new session
 *   tethering it silently displaces the old holder, who is then free to
 *   tether elsewhere without `--retether`.
 */

/** Shape version of `tethers.json`; bump when keys change meaning. */
export const TETHERS_FILE_V = 1;

export interface Tether {
  agentSessionID: string;
  node: string;
  /** ISO 8601; when this tether was created (moving it re-stamps it). */
  createdAt: string;
}

/** The first-wins refusal, as a coded error the RPC layer can name. */
export class TetheredError extends Error {
  readonly code = 'ORK_TETHERED';
  constructor(
    message: string,
    readonly heldNode: string,
  ) {
    super(message);
    this.name = 'TetheredError';
  }
}

export class TetherTable {
  private byAgent = new Map<string, Tether>();
  /**
   * Writes are chained so two concurrent mutations cannot interleave their
   * write-then-rename pairs — the rename is what makes each write atomic, and
   * atomicity is per write, not across an overlap.
   */
  private writing: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {}

  /**
   * Load the persisted table. Tolerant on purpose: a missing file is the
   * fresh-daemon case, and a corrupt one must not stop the daemon — the table
   * starts empty and the next tether rewrites it whole. Entries are taken
   * individually, so one malformed row does not discard the rest.
   */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      return; // no file yet — nothing was ever tethered here
    }
    try {
      const doc = JSON.parse(text) as { tethers?: unknown };
      if (!Array.isArray(doc.tethers)) return;
      for (const raw of doc.tethers) {
        if (typeof raw !== 'object' || raw === null) continue;
        const entry = raw as Record<string, unknown>;
        if (typeof entry.agentSessionID !== 'string' || entry.agentSessionID === '') continue;
        if (typeof entry.node !== 'string' || entry.node === '') continue;
        this.byAgent.set(entry.agentSessionID, {
          agentSessionID: entry.agentSessionID,
          node: entry.node,
          createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
        });
      }
    } catch {
      // corrupt file: start empty; the next persist replaces it
    }
  }

  get(agentSessionID: string): Tether | undefined {
    return this.byAgent.get(agentSessionID);
  }

  list(): Tether[] {
    return [...this.byAgent.values()];
  }

  /**
   * Apply a tether for `agentSessionID` to `node`, under the two rules above.
   * Throws `TetheredError` on the first-wins refusal; the caller owns turning
   * the held node id into a message a human can act on.
   */
  async tether(
    agentSessionID: string,
    node: string,
    retether = false,
  ): Promise<{ tether: Tether; moved: boolean; noop: boolean }> {
    const existing = this.byAgent.get(agentSessionID);
    if (existing && existing.node === node) {
      return { tether: existing, moved: false, noop: true };
    }
    if (existing && !retether) {
      throw new TetheredError(
        `this session is already tethered to ${existing.node}; pass --retether to move it`,
        existing.node,
      );
    }
    // Node side, last-wins: whoever held this node is displaced.
    for (const [agent, held] of this.byAgent) {
      if (held.node === node && agent !== agentSessionID) this.byAgent.delete(agent);
    }
    const tether: Tether = { agentSessionID, node, createdAt: new Date().toISOString() };
    this.byAgent.set(agentSessionID, tether);
    await this.persist();
    return { tether, moved: existing !== undefined, noop: false };
  }

  /**
   * Clear `node`'s tether, whoever holds it. Idempotent — the worker's
   * close-out step must be safe to run against a node nothing holds.
   */
  async untether(node: string): Promise<number> {
    let cleared = 0;
    for (const [agent, held] of this.byAgent) {
      if (held.node === node) {
        this.byAgent.delete(agent);
        cleared += 1;
      }
    }
    if (cleared > 0) await this.persist();
    return cleared;
  }

  /**
   * Drop tethers whose session is absent from or exited in the given map.
   * Called against a settled atc snapshot only — reconciling against a
   * half-replayed one would drop live tethers, so the caller owes the quiesce.
   */
  async reconcile(agentSessions: ReadonlyMap<string, { state: string }>): Promise<boolean> {
    let changed = false;
    for (const [agent] of this.byAgent) {
      const session = agentSessions.get(agent);
      if (!session || session.state === 'exited') {
        this.byAgent.delete(agent);
        changed = true;
      }
    }
    if (changed) await this.persist();
    return changed;
  }

  /** Atomic write-then-rename of the whole document, serialized. */
  private persist(): Promise<void> {
    const doc = { v: TETHERS_FILE_V, tethers: this.list() };
    const text = JSON.stringify(doc, null, 2) + '\n';
    const write = this.writing.then(async () => {
      const tmp = this.path + '.tmp';
      await writeFile(tmp, text, 'utf8');
      await rename(tmp, this.path);
    });
    // A failed write fails ITS caller and nobody after it: the stored chain
    // swallows the rejection, so one transient FS error cannot poison every
    // persist for the rest of the daemon's life — the next write starts clean
    // and rewrites the whole document anyway.
    this.writing = write.catch(() => {});
    return write;
  }
}
