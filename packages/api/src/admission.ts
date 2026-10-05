import { Refusal } from './refusal.js';

/**
 * Bounded admission shared by every adapter (specification `01M44SZ5ZZ` §4:
 * "bounded per-principal admission"). One controller per service: the
 * service-wide in-flight bound and each principal's in-flight bound count
 * HTTP and MCP requests together, so a principal cannot double its share by
 * using both transports and the service-wide bound is one bound.
 *
 * A request enters before it authenticates (the service-wide bound), then
 * names its principal once authenticated (the per-principal bound), and
 * leaves exactly once whatever happened. Refusals are `ORK_LIMIT` with the
 * admission limit (429), raised before anything is dispatched.
 */

export interface AdmissionLimits {
  /** Requests in flight across the service, all adapters together. */
  maxInFlight: number;
  /** Requests in flight per principal (actor), all adapters together. */
  maxInFlightPerPrincipal: number;
}

/** One admitted request. `leave` is idempotent. */
export interface AdmissionTicket {
  /** Count this request against its principal too. Throws `ORK_LIMIT` (admission) when that principal is at its bound. */
  principal(actorId: string): void;
  leave(): void;
}

export class AdmissionController {
  private inFlight = 0;
  private readonly perPrincipal = new Map<string, number>();

  constructor(readonly limits: Readonly<AdmissionLimits>) {}

  /** Admit one request service-wide. Throws `ORK_LIMIT` (admission) at the bound. */
  enter(): AdmissionTicket {
    if (this.inFlight >= this.limits.maxInFlight) throw new Refusal('ORK_LIMIT', 'service-busy', 'admission');
    this.inFlight += 1;
    let principalKey: string | null = null;
    let left = false;
    return {
      principal: (actorId) => {
        if (left || principalKey !== null) return;
        const count = this.perPrincipal.get(actorId) ?? 0;
        if (count >= this.limits.maxInFlightPerPrincipal) throw new Refusal('ORK_LIMIT', 'principal-busy', 'admission');
        this.perPrincipal.set(actorId, count + 1);
        principalKey = actorId;
      },
      leave: () => {
        if (left) return;
        left = true;
        this.inFlight -= 1;
        if (principalKey !== null) {
          const remaining = (this.perPrincipal.get(principalKey) ?? 1) - 1;
          if (remaining <= 0) this.perPrincipal.delete(principalKey);
          else this.perPrincipal.set(principalKey, remaining);
        }
      },
    };
  }

  /** In flight now, for diagnostics and tests. */
  get counts(): { inFlight: number; principals: Record<string, number> } {
    return { inFlight: this.inFlight, principals: Object.fromEntries(this.perPrincipal) };
  }
}
