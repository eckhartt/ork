import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The MCP adapter's boundaries, held by source (specification `01M44SZ5ZZ`
 * §1, §4, §12; ticket `01M44WQWSW`): it reaches the pinned SDK's server,
 * web-standard streamable-HTTP transport and types and nothing else of it,
 * dispatches tool calls only to GraphService, has no path to
 * administration, files, processes, the daemon or ATC, and is not started
 * by the production service — hosted MCP waits for the OAuth carrier.
 */

const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
const imports = (file: string): string[] =>
  [
    ...ts
      .transpileModule(readFileSync(join(SRC, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
      .outputText.matchAll(IMPORTS),
  ].map((m) => m[1]!);
const code = (file: string): string =>
  readFileSync(join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const SDK = [
  '@modelcontextprotocol/sdk/server/index.js',
  '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js',
  '@modelcontextprotocol/sdk/types.js',
];

describe('the MCP adapter', () => {
  it('imports the SDK server, its web-standard transport and types only — no client, express, auth router or stdio', () => {
    expect(imports('mcp.ts').filter((s) => s.startsWith('@modelcontextprotocol/')).sort()).toEqual([...SDK].sort());
    expect(imports('refusal.ts').filter((s) => s.startsWith('@modelcontextprotocol/'))).toEqual([]);
  });

  it('imports no administrator, filesystem, process, daemon, ATC, registry, journal or managed-store module', () => {
    for (const file of ['mcp.ts', 'refusal.ts']) {
      const found = imports(file).filter((s) => !SDK.includes(s));
      expect(found.filter((s) => /adminIpc|service-admin|managed-state|supervised|child_process|node:fs|bun:ffi|bun:sqlite|daemon|protocol|pty|atc|registry|journal|github/.test(s)), file).toEqual([]);
      expect(code(file), file).not.toMatch(/Bun\.spawn|spawnSync|execFile|\bspawn\(|readFileSync|writeFileSync|\.issue\(|\.revoke\(|\.rotate\(|\.register\(|\.suspend\(|\.reconnect\(/);
    }
  });

  it('dispatches tool calls to GraphService only, and mutates nothing itself', () => {
    expect([...code('mcp.ts').matchAll(/graphs\.(\w+)\(/g)].map((m) => m[1]).sort()).toEqual(['invoke', 'receipt', 'serves']);
    expect(code('mcp.ts')).not.toMatch(/\.(serverCreateNode|serverSetBody|createNode|setBody|write)\(/);
    // No generic RPC: a tool resolves through the served-operation map, never a catalogue or daemon lookup by name.
    expect(code('mcp.ts')).not.toMatch(/operationForTool|dispatch\(|CLIENT_OPS|DAEMON/);
  });

  it('is mounted by production only behind the OAuth carrier: never the named-key carrier, never on the HTTP ingress or CLI', () => {
    for (const file of ['service.ts', 'main.ts', 'http.ts', 'connector.ts']) {
      expect(code(file), file).not.toMatch(/startMcpIngress|namedKeyCarrier/);
    }
    for (const file of ['main.ts', 'http.ts']) expect(code(file), file).not.toMatch(/from '\.\/mcp\.js'|from '\.\/connector\.js'/);
    // The service reaches MCP through the connector only; from mcp.js it takes a log record type, nothing else.
    expect(code('service.ts')).toMatch(/import type \{ McpLogRecord \} from '\.\/mcp\.js'/);
    expect(code('service.ts')).toMatch(/startConnectorIngress\(/);
    // The connector builds its MCP handler with the carrier it derives from the OAuth store, and no other.
    expect([...code('connector.ts').matchAll(/carrier[:,]/g)].length).toBeGreaterThan(0);
    expect(code('connector.ts')).toMatch(/const carrier = oauthCarrier\(oauth\);/);
    expect(code('connector.ts')).toMatch(/createMcpHandler\(\s*\{ \.\.\.options, carrier,/);
    // `hosted` is derived from validated configuration, never declared true.
    expect(code('connector.ts')).toMatch(/hosted: config\.hosted/);
    expect(code('mcp.ts')).not.toMatch(/hosted: true/);
  });

  it('the OAuth connector is the pinned provider: no ATC, GitHub, file, process or graph-store reach, and no dynamic registration', () => {
    for (const file of ['oauth.ts', 'connector.ts', 'providerStore.ts']) {
      const found = imports(file);
      expect(found.filter((s) => /github|atc|registry|journal|authority|graphService|supervised|child_process|node:fs|bun:ffi|daemon|protocol|pty/.test(s)), file).toEqual([]);
      expect(code(file), file).not.toMatch(/Bun\.spawn|spawnSync|execFile|\bspawn\(|readFileSync|writeFileSync|GITHUB|ATC_|process\.env/);
    }
    // The provider is the pinned better-auth OAuth provider, imported by the OAuth store and its adapter only.
    expect(imports('oauth.ts').filter((s) => /better-auth/.test(s)).sort()).toEqual(['@better-auth/oauth-provider', 'better-auth', 'better-auth/api']);
    expect(imports('providerStore.ts').filter((s) => /better-auth/.test(s))).toEqual(['better-auth/adapters']);
    expect(imports('connector.ts').filter((s) => /better-auth|@modelcontextprotocol\//.test(s))).toEqual([]);
    const pins = JSON.parse(readFileSync(join(SRC, '../package.json'), 'utf8')).dependencies;
    expect([pins['better-auth'], pins['@better-auth/oauth-provider']]).toEqual(['1.7.7', '1.7.7']);
    // Its options: no dynamic or unauthenticated registration, zero refresh reuse, hashed tokens, telemetry and logging off.
    const oauth = code('oauth.ts');
    for (const setting of [
      'allowDynamicClientRegistration: false',
      'allowUnauthenticatedClientRegistration: false',
      'refreshTokenReuseInterval: 0',
      'disableJwtPlugin: true',
      'telemetry: { enabled: false }',
      'logger: { disabled: true }',
      'enforcePerClientResources: true',
    ]) {
      expect(oauth, setting).toContain(setting);
    }
    // The connector forwards exactly two provider routes.
    expect([...code('connector.ts').matchAll(/oauth\.forward\(\s*new Request\(`\$\{config\.issuer\}(\/oauth2\/[a-z]+)/g)].map((m) => m[1]).sort()).toEqual([
      '/oauth2/authorize',
      '/oauth2/token',
    ]);
    expect(code('connector.ts')).not.toMatch(/registration_endpoint|introspection_endpoint|revocation_endpoint/);
  });
});
