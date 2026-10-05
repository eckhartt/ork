import { randomBytes } from 'node:crypto';
import { OrkError } from '@ork/core/types';
import type { AdmissionController } from './admission.js';
import { boundedBody, DEFAULT_INGRESS_LIMITS, LOOPBACK, type IngressLimits } from './http.js';
import {
  backstopBodyBytes,
  createMcpHandler,
  MCP_PATH,
  type McpIngressOptions,
  type McpLogRecord,
  type PrincipalCarrier,
} from './mcp.js';
import { OAUTH_SCOPES, OAuthProtocolError, type OAuthConfig, type OAuthStore, type PendingView } from './oauth.js';

/**
 * The hosted connector ingress (specification `01M44SZ5ZZ` §3, §4; ticket
 * `01M44WQYCK`): Ork's own OAuth authorization server and the MCP resource
 * it protects, on one loopback listener behind the HTTPS tunnel.
 *
 * | Route | What it is |
 * | --- | --- |
 * | `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata: code flow, S256, public clients, `ork:read`/`ork:write`; no registration endpoint |
 * | `GET /.well-known/oauth-protected-resource[/mcp]` | RFC 9728 metadata for the `/mcp` resource |
 * | `GET /oauth/authorize` | validates the request and shows its login page |
 * | `POST /oauth/login` | the owner's approval code for that exact request |
 * | `POST /oauth/consent` | read, read/write (if requested) or deny, under that request's owner session |
 * | `POST /oauth/token` | code exchange and refresh rotation |
 * | `/mcp` | the MCP adapter, with the OAuth carrier |
 *
 * There is no `/register`: clients are registered by the administrator
 * only. The pages are connector protocol, not a management dashboard: they
 * show the request and take one code and one choice.
 *
 * Every request must name an allowed Host (the issuer's, or the bound
 * loopback authority). Browser posts must come from the issuer's own Origin;
 * the token endpoint accepts no Origin or a configured one; `null` never.
 * Logs carry the route template, status and a fixed outcome label — never a
 * query string, form field, cookie, code, token or header.
 */

export const ORK_SESSION_COOKIE = 'ork_oauth_session';

/** One sanitized line per OAuth request (MCP requests log through the adapter's record). */
export interface ConnectorLogRecord {
  requestId: string;
  at: string;
  method: 'GET' | 'POST' | 'OTHER';
  /** A fixed route template, or `unmatched`. Never the path or query. */
  route: string;
  status: number;
  /** An OAuth error code or `ORK_` code; never a description. */
  code?: string;
  durationMs: number;
}

export interface ConnectorIngressOptions extends Omit<McpIngressOptions, 'carrier' | 'allowedHosts' | 'hostname' | 'port' | 'log'> {
  /** Loopback only. */
  hostname?: string;
  port?: number;
  oauth: OAuthStore;
  /** Further Origins allowed to call the token endpoint and MCP (e.g. a browser-based client). */
  allowedOrigins?: readonly string[];
  admission?: AdmissionController;
  log?: (record: ConnectorLogRecord) => void;
  mcpLog?: (record: McpLogRecord) => void;
}

export interface ConnectorIngress {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  readonly config: OAuthConfig;
  readonly tools: readonly string[];
  stop(): Promise<void>;
}

/**
 * The OAuth carrier: an `Authorization: Bearer` access token this
 * connector issued, for this issuer and resource, under a current grant.
 * `hosted` is derived from the validated configuration, never declared.
 */
export function oauthCarrier(oauth: OAuthStore): PrincipalCarrier {
  const { config } = oauth;
  return {
    kind: 'oauth',
    hosted: config.hosted,
    challenge: `Bearer realm="ork", resource_metadata="${config.issuer}/.well-known/oauth-protected-resource${MCP_PATH}"`,
    authenticate(req) {
      if (!oauth.available) throw new OrkError('the OAuth state is not admitting credentials', 'ORK_UNAVAILABLE');
      const authorization = req.headers.get('authorization');
      const bearer = authorization !== null && /^Bearer [^\s]+$/.test(authorization) ? authorization.slice(7) : null;
      return oauth.authenticate(bearer);
    },
  };
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b;background:#fafafa}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{font-weight:600}dd{margin:0;word-break:break-all}
code{font:14px ui-monospace,monospace}input[type=text]{font:18px ui-monospace,monospace;width:100%;padding:.4rem;box-sizing:border-box}
button{font:inherit;padding:.4rem 1rem;margin:.5rem .5rem 0 0}.note{color:#555}`;

function page(title: string, body: string, formAction: string[] = ["'self'"]): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction.join(' ')}; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

function errorPage(status: number, message: string): Response {
  const res = page('Ork connector', `<h1>Ork connector</h1><p>${escapeHtml(message)}</p>`);
  return new Response(res.body, { status, headers: res.headers });
}

function requestList(p: PendingView): string {
  return `<dl>
<dt>Request</dt><dd><code>${escapeHtml(p.requestId)}</code></dd>
<dt>Client</dt><dd>${escapeHtml(p.clientName)} (<code>${escapeHtml(p.clientId)}</code>)</dd>
<dt>Redirect</dt><dd><code>${escapeHtml(p.redirectUri)}</code></dd>
<dt>Resource</dt><dd><code>${escapeHtml(p.resource)}</code></dd>
<dt>Scopes</dt><dd>${p.scopes.map((s) => `<code>${escapeHtml(s)}</code>`).join(' ')}</dd>
<dt>Expires</dt><dd>${escapeHtml(p.expiresAt)}</dd>
</dl>`;
}

function loginPage(p: PendingView, handle: string, refusal?: string): Response {
  return page(
    'Approve Ork connector',
    `<h1>Ork connector: owner approval</h1>
${requestList(p)}
<p>To continue, the Ork service owner runs, on the server:</p>
<p><code>ork admin oauth approve ${escapeHtml(p.requestId)}</code></p>
<p class="note">That prints a one-time approval code for this request only. It expires with the request.</p>
${refusal === undefined ? '' : `<p><strong>${escapeHtml(refusal)}</strong></p>`}
<form method="post" action="/oauth/login">
<input type="hidden" name="request" value="${escapeHtml(handle)}">
<label>Approval code <input type="text" name="approval_code" autocomplete="off" autocapitalize="characters" spellcheck="false" required></label>
<button type="submit">Sign in</button>
</form>`,
  );
}

function consentPage(p: PendingView, handle: string, csrf: string, redirectOrigin: string): Response {
  const write = p.scopes.includes('ork:write');
  return page(
    'Ork connector consent',
    `<h1>Allow ${escapeHtml(p.clientName)} to use Ork?</h1>
${requestList(p)}
<p>Access covers <strong>all current and future explicitly registered repositories</strong> on this Ork service.
It grants no administration and no execution: no keys, no registration, no source code, shell, deployment or ATC sessions.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${escapeHtml(handle)}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit" name="decision" value="read">Allow read-only</button>
${write ? '<button type="submit" name="decision" value="read-write">Allow read and write</button>' : ''}
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
    ["'self'", redirectOrigin],
  );
}

const redirectTo = (uri: string, params: Record<string, string>): Response => {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { location: url.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
};

const jsonResponse = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff', ...extra },
  });

const cookieOf = (req: Request, name: string): string | null => {
  const header = req.headers.get('cookie');
  if (header === null) return null;
  const found = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  return found.length === 1 ? found[0]!.slice(name.length + 1) : null;
};

class RouteRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function startConnectorIngress(options: ConnectorIngressOptions): ConnectorIngress {
  const hostname = options.hostname ?? '127.0.0.1';
  if (!LOOPBACK.has(hostname)) throw new OrkError(`the connector binds loopback only; ${hostname} is not loopback`, 'ORK_VALIDATION');
  const { oauth } = options;
  const config = oauth.config;
  const issuer = new URL(config.issuer);
  const carrier = oauthCarrier(oauth);
  const limits: IngressLimits = { ...DEFAULT_INGRESS_LIMITS, ...options.limits };
  const extraOrigins = new Set(options.allowedOrigins ?? []);
  if (extraOrigins.has('null')) throw new OrkError('the null origin is never allowed', 'ORK_VALIDATION');
  let allowedHosts: ReadonlySet<string> = new Set<string>();
  const mcp = createMcpHandler(
    { ...options, carrier, allowedOrigins: [config.issuer, ...extraOrigins], log: options.mcpLog },
    () => allowedHosts,
  );

  const log = (record: ConnectorLogRecord): void => {
    try {
      options.log?.(record);
    } catch {
      // Logging never changes an outcome.
    }
  };

  const asMetadata = {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/oauth/authorize`,
    token_endpoint: `${config.issuer}/oauth/token`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...OAUTH_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
  const prMetadata = {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Ork graph',
  };

  const form = async (req: Request): Promise<URLSearchParams> => {
    const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded') throw new RouteRefusal(415, 'unsupported-media-type');
    const declared = req.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 16 * 1024)) throw new RouteRefusal(413, 'ORK_LIMIT');
    let text: string;
    try {
      text = await boundedBody(req, 16 * 1024);
    } catch {
      throw new RouteRefusal(413, 'ORK_LIMIT');
    }
    return new URLSearchParams(text);
  };

  /** A browser post must come from the issuer's own page. */
  const sameOrigin = (req: Request): void => {
    if (req.headers.get('origin') !== config.issuer) throw new RouteRefusal(403, 'origin-not-allowed');
  };

  const sessionCookie = (value: string): string =>
    `${ORK_SESSION_COOKIE}=${value}; Path=/oauth; HttpOnly; SameSite=Strict; Max-Age=600${issuer.protocol === 'https:' ? '; Secure' : ''}`;
  const clearCookie = `${ORK_SESSION_COOKIE}=; Path=/oauth; HttpOnly; SameSite=Strict; Max-Age=0${issuer.protocol === 'https:' ? '; Secure' : ''}`;

  const oauthRoute = async (req: Request, path: string, url: URL): Promise<{ route: string; response: Response; code?: string }> => {
    const method = req.method;
    if (path === '/.well-known/oauth-authorization-server') {
      if (method !== 'GET' || url.search !== '') throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
      return { route: path, response: jsonResponse(200, asMetadata) };
    }
    if (path === '/.well-known/oauth-protected-resource' || path === `/.well-known/oauth-protected-resource${MCP_PATH}`) {
      if (method !== 'GET' || url.search !== '') throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
      return { route: '/.well-known/oauth-protected-resource', response: jsonResponse(200, prMetadata) };
    }
    if (path === '/oauth/authorize') {
      const route = path;
      if (method !== 'GET') throw new RouteRefusal(405, 'ORK_BAD_REQUEST');
      if (!oauth.available) return { route, response: errorPage(503, 'The Ork connector is unavailable.'), code: 'ORK_UNAVAILABLE' };
      const outcome = oauth.authorize(url.searchParams);
      if (outcome.ok) return { route, response: loginPage(outcome.pending, outcome.handle) };
      if (!outcome.redirect) return { route, response: errorPage(400, `This authorization request was refused: ${outcome.description}.`), code: outcome.error };
      return {
        route,
        response: redirectTo(outcome.redirectUri, {
          error: outcome.error,
          error_description: outcome.description,
          ...(outcome.state === null ? {} : { state: outcome.state }),
          iss: config.issuer,
        }),
        code: outcome.error,
      };
    }
    if (path === '/oauth/login') {
      const route = path;
      if (method !== 'POST') throw new RouteRefusal(405, 'ORK_BAD_REQUEST');
      if (url.search !== '') throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
      sameOrigin(req);
      const body = await form(req);
      const handle = body.get('request');
      try {
        const signed = oauth.signIn(handle, body.get('approval_code'));
        const res = consentPage(signed.pending, handle!, signed.csrf, new URL(signed.pending.redirectUri).origin);
        const headers = new Headers(res.headers);
        headers.append('set-cookie', sessionCookie(signed.session));
        return { route, response: new Response(res.body, { status: 200, headers }) };
      } catch (err) {
        if (err instanceof OAuthProtocolError) {
          return { route, response: errorPage(err.status, `Sign-in refused: ${err.description}.`), code: err.error };
        }
        throw err;
      }
    }
    if (path === '/oauth/consent') {
      const route = path;
      if (method !== 'POST') throw new RouteRefusal(405, 'ORK_BAD_REQUEST');
      if (url.search !== '') throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
      sameOrigin(req);
      const body = await form(req);
      try {
        const outcome = oauth.consent(body.get('request'), cookieOf(req, ORK_SESSION_COOKIE), body.get('csrf'), body.get('decision'));
        const res = redirectTo(outcome.redirectUri, outcome.params);
        res.headers.append('set-cookie', clearCookie);
        return { route, response: res, ...(outcome.params.error === undefined ? {} : { code: outcome.params.error }) };
      } catch (err) {
        if (err instanceof OAuthProtocolError) {
          return { route, response: errorPage(err.status, `Consent refused: ${err.description}.`), code: err.error };
        }
        throw err;
      }
    }
    if (path === '/oauth/token') {
      const route = path;
      if (method !== 'POST') throw new RouteRefusal(405, 'ORK_BAD_REQUEST');
      if (url.search !== '') throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
      const origin = req.headers.get('origin');
      if (origin !== null && origin !== config.issuer && !extraOrigins.has(origin)) throw new RouteRefusal(403, 'origin-not-allowed');
      if (!oauth.available) return { route, response: jsonResponse(503, { error: 'temporarily_unavailable' }), code: 'temporarily_unavailable' };
      let body: URLSearchParams;
      try {
        body = await form(req);
      } catch (err) {
        if (err instanceof RouteRefusal) return { route, response: jsonResponse(400, { error: 'invalid_request' }), code: 'invalid_request' };
        throw err;
      }
      try {
        return { route, response: jsonResponse(200, await oauth.token(body)) };
      } catch (err) {
        if (err instanceof OAuthProtocolError) {
          return {
            route,
            response: jsonResponse(err.status, { error: err.error, error_description: err.description }),
            code: err.error,
          };
        }
        return { route, response: jsonResponse(503, { error: 'temporarily_unavailable' }), code: 'temporarily_unavailable' };
      }
    }
    throw new RouteRefusal(404, 'ORK_NOT_FOUND');
  };

  const server = Bun.serve({
    hostname,
    port: options.port ?? 0,
    maxRequestBodySize: backstopBodyBytes(limits),
    development: false,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === MCP_PATH) return mcp.fetch(req);
      const started = performance.now();
      let route = 'unmatched';
      let outcome: { response: Response; code?: string };
      try {
        const host = (req.headers.get('host') ?? '').toLowerCase();
        if (!allowedHosts.has(host)) throw new RouteRefusal(400, 'host-not-allowed');
        if (req.headers.get('origin') === 'null') throw new RouteRefusal(403, 'origin-not-allowed');
        if (url.hash !== '' || req.url.includes('#')) throw new RouteRefusal(400, 'ORK_BAD_REQUEST');
        const answered = await oauthRoute(req, url.pathname, url);
        route = answered.route;
        outcome = answered;
      } catch (err) {
        const refusal = err instanceof RouteRefusal ? err : new RouteRefusal(503, 'ORK_UNAVAILABLE');
        outcome = { response: jsonResponse(refusal.status, { error: refusal.code }), code: refusal.code };
      }
      log({
        requestId: randomBytes(8).toString('hex'),
        at: new Date().toISOString(),
        method: req.method === 'GET' || req.method === 'POST' ? req.method : 'OTHER',
        route,
        status: outcome.response.status,
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        durationMs: Math.round(performance.now() - started),
      });
      return outcome.response;
    },
    error: () => jsonResponse(503, { error: 'temporarily_unavailable' }),
  });
  const port = server.port!;
  const authority = hostname === '::1' ? `[::1]:${port}` : `${hostname}:${port}`;
  allowedHosts = new Set([authority, issuer.host.toLowerCase()]);
  return {
    url: `http://${authority}`,
    port,
    hostname,
    config,
    tools: mcp.tools,
    stop: async () => {
      await server.stop(true);
    },
  };
}
