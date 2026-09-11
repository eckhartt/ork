import net from 'node:net';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AtcWireState } from '@ork/core';

/**
 * The atc events listener: the ork daemon's one outbound socket client.
 *
 * atc exposes a read-only unix socket speaking NDJSON — one JSON object per
 * line, protocol field `v` (currently 3), event name in `ev`. On every
 * connect it replays the fleet as one `SessionAdded` line per member (dead
 * ones included, no boundary marker), then streams live events. This module
 * subscribes to that socket and maintains an in-memory session map keyed on
 * `agentSessionID` — the durable Claude Code session UUID — so the rest of
 * the daemon can answer "which atc session is this agent, and what state is
 * it in" without ever talking to atc itself.
 *
 * The listener is always on: it starts with the daemon and reconnects
 * forever. ork runs fully without atc; the listener is inert, not off.
 */

/** The protocol version this listener was written against. */
export const ATC_PROTOCOL_V = 3;

/** Reconnect backoff: initial delay, doubling to the cap, reset on success. */
export const ATC_BACKOFF_INITIAL_MS = 1000;
export const ATC_BACKOFF_CAP_MS = 30_000;

/** The next reconnect delay after a failure at `current`. */
export function nextAtcDelay(current: number, cap: number = ATC_BACKOFF_CAP_MS): number {
  return Math.min(current * 2, cap);
}

/**
 * Where atc's events socket lives.
 *
 * `ORK_ATC_EVENTS_SOCKET` trumps everything — the seam the test suite uses,
 * and honored in production for the day atc's path moves. Otherwise
 * `$XDG_RUNTIME_DIR/atc-events.sock` when that variable is set *and
 * non-empty*, else `$HOME/.local/state/atc/atc-events.sock`.
 *
 * This deliberately diverges from atc's own resolution, which uses `??` and
 * so treats an empty `XDG_RUNTIME_DIR` as set, yielding a junk cwd-relative
 * path; ork treats empty as unset. On macOS the variable is normally unset,
 * so the home-state fallback is the working path.
 */
export function atcEventsSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ORK_ATC_EVENTS_SOCKET;
  if (override !== undefined && override !== '') return override;
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== '') return join(runtime, 'atc-events.sock');
  return join(homedir(), '.local', 'state', 'atc', 'atc-events.sock');
}

/**
 * One fleet member, as the daemon tracks it. A projection of atc's session
 * descriptor down to the fields ork consumes; unknown fields are ignored by
 * contract.
 */
export interface AtcSession {
  /** The atc session id — minted fresh on every atc daemon start. */
  id: string;
  /** `running | needs_you | done | exited`; unrecognized values kept raw. */
  state: string;
  /**
   * The Claude Code session UUID — the durable key. Absent until the
   * session's SessionStart hook reports in.
   */
  agentSessionID?: string;
  /** The session's last message line, verbatim from atc. */
  lastMsg: string;
}

/**
 * `connected` / `lost` is a daemon-lifetime fact: `lost` means atc was here
 * and went away; `never` means it has not been seen this daemon run. A user
 * who does not run atc lives in `never` and is warned about nothing.
 *
 * An alias of the wire union on purpose: this state rides `TethersResult`
 * and the `presence` event verbatim, and two hand-kept copies could drift.
 */
export type AtcConnectionState = AtcWireState;

export interface AtcListenerOptions {
  socketPath: string;
  /** One line per state change lands here; defaults to stderr. */
  log?: (line: string) => void;
  /** Test seams only; production keeps the exported defaults. */
  backoffInitialMs?: number;
  backoffCapMs?: number;
}

/**
 * Events:
 * - `'attach'` `(session: AtcSession)` — a real `SessionAttached` arrived.
 *   Never synthesized: the snapshot carries no attach state and event gaps
 *   are undetectable, so nothing but the wire event fires this.
 * - `'change'` — the session map or connection state changed.
 */
export class AtcListener extends EventEmitter {
  private readonly socketPath: string;
  private readonly log: (line: string) => void;
  private readonly backoffInitialMs: number;
  private readonly backoffCapMs: number;

  private byId = new Map<string, AtcSession>();
  private byAgent = new Map<string, AtcSession>();
  private socket: net.Socket | null = null;
  private buffer = '';
  private delayMs: number;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private state: AtcConnectionState = 'never';
  /** Connections made, ever: the presence generation. */
  private connects = 0;
  private warnedVersions = new Set<string>();

  constructor(opts: AtcListenerOptions) {
    super();
    this.socketPath = opts.socketPath;
    this.log = opts.log ?? ((line) => process.stderr.write(line + '\n'));
    this.backoffInitialMs = opts.backoffInitialMs ?? ATC_BACKOFF_INITIAL_MS;
    this.backoffCapMs = opts.backoffCapMs ?? ATC_BACKOFF_CAP_MS;
    this.delayMs = this.backoffInitialMs;
  }

  get connection(): AtcConnectionState {
    return this.state;
  }

  /**
   * How many times this listener has connected to atc.
   *
   * Presence events carry it (specification `01M21RJYQP`, decision 4): a
   * reader that sees the generation change knows atc went away and came back
   * and that the fleet it is looking at is a fresh snapshot, which is a
   * different thing from having missed an event inside one connection. Zero
   * until the first connect, and never reused.
   */
  get generation(): number {
    return this.connects;
  }

  /** All sessions atc has reported, keyed on atc's own session id. */
  get sessions(): ReadonlyMap<string, AtcSession> {
    return this.byId;
  }

  /**
   * The session map the rest of the daemon consumes: keyed on
   * `agentSessionID`. Sessions whose hook has not reported in yet are absent
   * here (they live in `sessions` until their id arrives).
   */
  get agentSessions(): ReadonlyMap<string, AtcSession> {
    return this.byAgent;
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.socket?.destroy();
    this.socket = null;
  }

  // ── connection ──────────────────────────────────────────────────────

  private connect(): void {
    if (this.stopped) return;
    const socket = net.connect(this.socketPath);
    this.socket = socket;
    socket.on('connect', () => {
      if (this.socket !== socket) return;
      // Success resets the backoff and starts a fresh snapshot: the socket
      // replays the whole fleet as SessionAdded upserts, so clearing first
      // is the reconcile — anything the new snapshot does not restate is
      // gone with the connection that reported it.
      this.delayMs = this.backoffInitialMs;
      this.buffer = '';
      this.byId.clear();
      this.byAgent.clear();
      this.connects += 1;
      this.setState('connected', `atc: connected (${this.socketPath})`);
      this.emit('change');
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.ingest(chunk.toString('utf8'));
    });
    // 'close' always follows 'error'; reconnect is scheduled exactly once,
    // there. The error itself is expected traffic — ECONNREFUSED and ENOENT
    // are what "atc is not running" looks like — and logging it per attempt
    // is the noise this listener exists to avoid.
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.buffer = '';
      if (this.state === 'connected') {
        // Overflow of atc's per-subscriber queue, atc quitting, and crashes
        // all present as EOF; one recovery path.
        this.setState('lost', 'atc: connection lost, retrying');
        this.emit('change');
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, this.delayMs);
    this.timer.unref?.();
    this.delayMs = nextAtcDelay(this.delayMs, this.backoffCapMs);
  }

  private setState(next: AtcConnectionState, line: string): void {
    if (this.state === next) return;
    this.state = next;
    this.log(line);
  }

  // ── the wire ────────────────────────────────────────────────────────

  private ingest(text: string): void {
    this.buffer += text;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      this.handleLine(line);
    }
    // Whatever trails the last newline stays buffered; a mid-line disconnect
    // drops it with the connection (see 'close').
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return; // not ours to crash on
    }
    if (msg.v !== ATC_PROTOCOL_V) {
      const v = String(msg.v);
      if (!this.warnedVersions.has(v)) {
        this.warnedVersions.add(v);
        this.log(`atc: unrecognized protocol version ${v}; parsing best-effort`);
      }
      // Fall through: degrade to best-effort parsing, never a crash.
    }
    switch (msg.ev) {
      case 'SessionAdded':
      case 'SessionState': {
        // Session end is state:"exited", arriving as SessionState — the row
        // stays in the map, exited. Never keyed off SessionRemoved alone.
        this.upsert(msg.session);
        break;
      }
      case 'SessionAttached': {
        const session = this.upsert(msg.session);
        if (session) this.emit('attach', session);
        break;
      }
      case 'SessionRemoved': {
        // Fires only on a second kill of an already-dead row.
        if (typeof msg.s === 'string') this.remove(msg.s);
        break;
      }
      default:
        break; // unknown event names are ignored by contract
    }
  }

  private upsert(raw: unknown): AtcSession | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const desc = raw as Record<string, unknown>;
    if (typeof desc.id !== 'string' || desc.id.length === 0) return null;
    const session: AtcSession = {
      id: desc.id,
      state: typeof desc.state === 'string' ? desc.state : 'unknown',
      lastMsg: typeof desc.lastMsg === 'string' ? desc.lastMsg : '',
    };
    if (typeof desc.agentSessionID === 'string' && desc.agentSessionID.length > 0) {
      session.agentSessionID = desc.agentSessionID;
    }
    const previous = this.byId.get(session.id);
    if (previous?.agentSessionID && previous.agentSessionID !== session.agentSessionID) {
      this.byAgent.delete(previous.agentSessionID);
    }
    this.byId.set(session.id, session);
    if (session.agentSessionID) this.byAgent.set(session.agentSessionID, session);
    this.emit('change');
    return session;
  }

  private remove(id: string): void {
    const previous = this.byId.get(id);
    if (!previous) return;
    this.byId.delete(id);
    if (previous.agentSessionID) this.byAgent.delete(previous.agentSessionID);
    this.emit('change');
  }
}
