/**
 * Endpoint profiles and graph associations — the device's record of which
 * service a migrated graph lives on (specification `01M44SZ5ZZ`,
 * Implementation Decisions §8).
 *
 * A **profile** names one service: the service ID it must answer as, the
 * HTTPS origin it is reached at, and a *reference* into the OS credential
 * store under which its key is kept. It never holds the key. The key is
 * looked up by the native side (CLI or desktop bridge) at request time and
 * goes only into the `Authorization` header of a request to this origin —
 * never into a URL, a profile document, an export or a diagnostic.
 *
 * An **association** maps a local checkout hint, or an explicit selection, to
 * the profile, service ID and graph ID that address the graph. A path is a
 * hint and nothing more: two associations can never be told apart by
 * guessing, a Git remote URL never creates one, and a changed DNS name or a
 * matching node ID never rebinds one — the expected service ID is checked on
 * every connection and a different answer refuses.
 *
 * Pure shapes and readers, browser-safe: the same validators serve the CLI's
 * private records and a later desktop settings surface.
 */

import { ContractError } from './schema.js';
import { GRAPH_ID_RE, SERVICE_ID_RE } from './contract.js';

/** The current profile and association document version. */
export const REMOTE_PROFILE_VERSION = 1;

/** Profile IDs are short local labels, chosen by the person configuring them. */
export const PROFILE_ID_RE = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * A credential-store account name: a label, never a key. Named keys look like
 * `ork1.<credentialId>.<secret>`; a reference may not contain a dot, so a
 * pasted key can never be stored as one.
 */
export const CREDENTIAL_ACCOUNT_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The OS credential store's service name every Ork key is filed under. */
export const CREDENTIAL_SERVICE = 'ork';

/** Where a profile's key lives: the OS credential store, under one account. */
export interface CredentialRef {
  store: 'os';
  service: typeof CREDENTIAL_SERVICE;
  account: string;
}

export interface EndpointProfile {
  v: typeof REMOTE_PROFILE_VERSION;
  profileId: string;
  /** The service ID this profile accepts. Any other answer refuses; it is never rebound silently. */
  serviceId: string;
  /** `https://host[:port]` — no path, query, fragment or credentials. */
  origin: string;
  credential: CredentialRef;
}

/** A graph selected on a service, by stable identity. */
export interface GraphSelection {
  profileId: string;
  serviceId: string;
  graphId: string;
}

export interface GraphAssociation extends GraphSelection {
  v: typeof REMOTE_PROFILE_VERSION;
  /** The checkout hint, as an absolute real path. */
  checkout: string;
  /** When the service last confirmed this graph, ISO 8601. */
  verifiedAt: string;
}

function refuse(message: string, field: string): never {
  throw new ContractError(message, 'ORK_VALIDATION', { field });
}

/**
 * The canonical form of an endpoint origin, or a refusal. HTTPS only: the
 * product boundary is the HTTPS ingress, and there is no option here to
 * relax that — a test that needs a loopback listener supplies its own
 * transport to the client instead.
 */
export function canonicalOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return refuse(`'${input}' is not a URL`, 'origin');
  }
  if (url.protocol !== 'https:') refuse('an endpoint origin must be https://', 'origin');
  if (url.username !== '' || url.password !== '') refuse('an endpoint origin never carries credentials', 'origin');
  if (url.search !== '' || url.hash !== '' || input.includes('?') || input.includes('#')) {
    refuse('an endpoint origin has no query or fragment', 'origin');
  }
  if (url.pathname !== '/' && url.pathname !== '') refuse('an endpoint origin has no path', 'origin');
  return url.origin;
}

export function checkCredentialAccount(account: string): string {
  if (!CREDENTIAL_ACCOUNT_RE.test(account)) {
    refuse('a credential reference is a label of letters, digits, - and _ — never the key itself', 'credential');
  }
  return account;
}

export function makeProfile(input: { profileId: string; serviceId: string; origin: string; account: string }): EndpointProfile {
  if (!PROFILE_ID_RE.test(input.profileId)) refuse('a profile ID is lowercase letters, digits and -', 'profileId');
  if (!SERVICE_ID_RE.test(input.serviceId)) refuse('a service ID is 16–128 letters, digits, - or _', 'serviceId');
  return {
    v: REMOTE_PROFILE_VERSION,
    profileId: input.profileId,
    serviceId: input.serviceId,
    origin: canonicalOrigin(input.origin),
    credential: { store: 'os', service: CREDENTIAL_SERVICE, account: checkCredentialAccount(input.account) },
  };
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): string | null {
  const extra = Object.keys(value).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !Object.hasOwn(value, k));
  if (extra.length > 0) return `unexpected ${extra.join(', ')}`;
  if (missing.length > 0) return `missing ${missing.join(', ')}`;
  return null;
}

/**
 * Read a stored profile. Exact: an unknown key (a later build's field, or a
 * key somebody pasted into the document) refuses rather than being carried
 * along unseen.
 */
export function readProfile(value: unknown): Read<EndpointProfile> {
  if (!isObject(value)) return { ok: false, reason: 'a profile is an object' };
  const shape = exactKeys(value, ['v', 'profileId', 'serviceId', 'origin', 'credential']);
  if (shape !== null) return { ok: false, reason: shape };
  if (value.v !== REMOTE_PROFILE_VERSION) return { ok: false, reason: `profile version ${String(value.v)} is not ${REMOTE_PROFILE_VERSION}` };
  const credential = value.credential;
  if (!isObject(credential) || exactKeys(credential, ['store', 'service', 'account']) !== null) {
    return { ok: false, reason: 'credential must be { store, service, account }' };
  }
  if (credential.store !== 'os' || credential.service !== CREDENTIAL_SERVICE) return { ok: false, reason: 'unsupported credential store' };
  try {
    const profile = makeProfile({
      profileId: String(value.profileId),
      serviceId: String(value.serviceId),
      origin: String(value.origin),
      account: String(credential.account),
    });
    if (profile.origin !== value.origin) return { ok: false, reason: 'origin is not canonical' };
    return { ok: true, value: profile };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

export function readAssociation(value: unknown): Read<GraphAssociation> {
  if (!isObject(value)) return { ok: false, reason: 'an association is an object' };
  const shape = exactKeys(value, ['v', 'profileId', 'serviceId', 'graphId', 'checkout', 'verifiedAt']);
  if (shape !== null) return { ok: false, reason: shape };
  if (value.v !== REMOTE_PROFILE_VERSION) return { ok: false, reason: `association version ${String(value.v)} is not ${REMOTE_PROFILE_VERSION}` };
  if (typeof value.profileId !== 'string' || !PROFILE_ID_RE.test(value.profileId)) return { ok: false, reason: 'bad profileId' };
  if (typeof value.serviceId !== 'string' || !SERVICE_ID_RE.test(value.serviceId)) return { ok: false, reason: 'bad serviceId' };
  if (typeof value.graphId !== 'string' || !GRAPH_ID_RE.test(value.graphId)) return { ok: false, reason: 'bad graphId' };
  if (typeof value.checkout !== 'string' || !value.checkout.startsWith('/')) return { ok: false, reason: 'checkout must be an absolute path' };
  if (typeof value.verifiedAt !== 'string' || Number.isNaN(Date.parse(value.verifiedAt))) return { ok: false, reason: 'bad verifiedAt' };
  return { ok: true, value: value as unknown as GraphAssociation };
}

/**
 * Parse an explicit `<profileId>:<graphId>` selection. Both halves are
 * identities; neither is a name, URL or path to be looked up.
 */
export function parseGraphSelector(input: string): { profileId: string; graphId: string } {
  const colon = input.indexOf(':');
  const profileId = colon === -1 ? '' : input.slice(0, colon);
  const graphId = colon === -1 ? '' : input.slice(colon + 1);
  if (!PROFILE_ID_RE.test(profileId) || !GRAPH_ID_RE.test(graphId)) {
    refuse(`--graph expects <profile>:<graphId> (a profile ID and a full graph ULID), got '${input}'`, 'graph');
  }
  return { profileId, graphId };
}
