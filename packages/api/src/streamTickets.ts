import { createHash, randomBytes } from 'node:crypto';
import { STREAM_TICKET_RE, STREAM_TICKET_TTL_MS, type StreamTicket } from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import type { Authorizer } from './access.js';
import type { Principal } from './credentials.js';

/**
 * Stream tickets (specification `01M44SZ5ZZ` §7): what a WebSocket upgrade
 * presents instead of a key.
 *
 * A ticket is 256 random bits, issued to an authenticated, authorized HTTPS
 * request and held **only in this process's memory**, under its SHA-256 —
 * never written to the metadata, a log or a backup. It is bound to the
 * key's principal (actor and credential), to the service epoch it was issued
 * in and to the request's `Origin`. It lives `STREAM_TICKET_TTL_MS` and is
 * consumed by its first redemption attempt, whether that attempt succeeds or
 * not: a ticket that reached the wrong place is spent rather than retried.
 * Redemption rechecks the principal's access as it stands then. A restart
 * forgets every ticket — they belonged to the old epoch anyway.
 */

export interface StreamTicketOptions {
  /** The epoch tickets are bound to: this service start's. */
  epoch: string;
  authorizer: Authorizer;
  ttlMs?: number;
  /** Test control: the clock. */
  now?: () => number;
  /** Outstanding tickets per principal before issuance refuses. */
  perPrincipal?: number;
  /** Outstanding tickets service-wide before issuance refuses. */
  maxOutstanding?: number;
}

interface Held {
  principal: Principal;
  origin: string;
  epoch: string;
  expiresAt: number;
}

const digest = (ticket: string): string => createHash('sha256').update(ticket).digest('hex');

/** A refusal at redemption: always the same code, whatever the reason, so a probe learns nothing. */
const unauthenticated = (): OrkError => new OrkError('the stream ticket is not valid', 'ORK_UNAUTHENTICATED');

export class StreamTickets {
  private readonly held = new Map<string, Held>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(private readonly options: StreamTicketOptions) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? STREAM_TICKET_TTL_MS;
  }

  /** How many tickets are held now (expired ones are swept first). */
  get outstanding(): number {
    this.sweep();
    return this.held.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, ticket] of this.held) if (ticket.expiresAt <= now) this.held.delete(key);
  }

  /**
   * Issue a ticket to a principal the caller authenticated and authorized,
   * for an allowed `Origin` the caller checked. Bounded per principal and in
   * all, so tickets cannot grow memory without limit.
   */
  mint(principal: Principal, origin: string): StreamTicket {
    this.sweep();
    const mine = [...this.held.values()].filter((t) => t.principal.credentialId === principal.credentialId).length;
    if (mine >= (this.options.perPrincipal ?? 8) || this.held.size >= (this.options.maxOutstanding ?? 1024)) {
      throw new OrkError('too many stream tickets are outstanding', 'ORK_LIMIT');
    }
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.ttlMs;
    this.held.set(digest(ticket), { principal, origin, epoch: this.options.epoch, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString(), epoch: this.options.epoch };
  }

  /**
   * Redeem once: the ticket is removed before anything is checked. It must
   * be unexpired, of this epoch and presented from the `Origin` it was
   * issued to; then its principal's access is rechecked now. Every refusal
   * is `ORK_UNAUTHENTICATED`, except a recheck's own (a narrowed key's
   * `ORK_SCOPE_DENIED`).
   */
  redeem(ticket: string | null, origin: string | null): Principal {
    if (ticket === null || !STREAM_TICKET_RE.test(ticket)) throw unauthenticated();
    const key = digest(ticket);
    const held = this.held.get(key);
    this.held.delete(key);
    if (held === undefined || held.expiresAt <= this.now() || held.epoch !== this.options.epoch) throw unauthenticated();
    if (origin === null || origin !== held.origin) throw unauthenticated();
    this.options.authorizer.recheck(held.principal, 'read');
    return held.principal;
  }

  /** Drop the tickets of revoked credentials at once (redemption would refuse them anyway). */
  dropRevoked(credentialIds: readonly string[]): void {
    const revoked = new Set(credentialIds);
    for (const [key, ticket] of this.held) if (revoked.has(ticket.principal.credentialId)) this.held.delete(key);
  }

  /** Forget every ticket (the service is stopping). */
  clear(): void {
    this.held.clear();
  }
}
