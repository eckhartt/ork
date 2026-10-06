import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '@ork/core/remote';

/**
 * The API server package's boundaries, held by source (specification
 * `01M44SZ5ZZ` §1, §4): it builds on core only through core's published
 * entries, and its HTTP ingress has no path to administration, files,
 * processes or the managed store. The pinned MCP SDK is reachable from the
 * MCP adapter alone (its own boundaries: `test/mcpBoundaries.test.ts`).
 */

const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
const imports = (file: string): string[] =>
  [
    ...ts
      .transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
      .outputText.matchAll(IMPORTS),
  ].map((m) => m[1]!);
const code = (file: string): string =>
  readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const MCP_SDK_ENTRIES = [
  '@modelcontextprotocol/sdk/server/index.js',
  '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js',
  '@modelcontextprotocol/sdk/types.js',
];

/** The pinned OAuth provider, reachable from the OAuth store and its storage adapter alone. */
const OAUTH_PROVIDER_ENTRIES = ['better-auth', 'better-auth/api', '@better-auth/oauth-provider'];

const CORE_ENTRIES = ['@ork/core', '@ork/core/types', '@ork/core/remote', '@ork/core/managed-state', '@ork/core/service-admin', '@ork/core/history-import'];

describe('the API server package', () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));

  it('reaches core only through its published entries, never a relative path into it', () => {
    for (const file of files) {
      for (const spec of imports(join(SRC, file))) {
        const ok =
          (spec.startsWith('./') && !spec.includes('..')) ||
          spec.startsWith('node:') ||
          spec === 'bun:ffi' ||
          spec === 'bun:sqlite' ||
          spec === 'commander' ||
          (file === 'mcp.ts' && MCP_SDK_ENTRIES.includes(spec)) ||
          (file === 'oauth.ts' && OAUTH_PROVIDER_ENTRIES.includes(spec)) ||
          (file === 'providerStore.ts' && spec === 'better-auth/adapters') ||
          // The restore procedure verifies a checkpoint in a disposable workspace that is never an enrolled service
          // home: it opens that workspace's supervised runner itself, and nothing else in this package does.
          (file === 'restore.ts' && spec === '@ork/core/supervised') ||
          CORE_ENTRIES.includes(spec);
        expect(ok, `${file}: ${spec}`).toBe(true);
      }
    }
  });

  it('holds the server modules; core no longer does', () => {
    expect(files.sort()).toEqual(
      [
        'access.ts',
        'adminIpc.ts',
        'admission.ts',
        'artifacts.ts',
        'authority.ts',
        'checkpoint.ts',
        'claims.ts',
        'connector.ts',
        'credentials.ts',
        'gate.ts',
        'github.ts',
        'graphService.ts',
        'health.ts',
        'historyImport.ts',
        'http.ts',
        'index.ts',
        'journal.ts',
        'main.ts',
        'mcp.ts',
        'oauth.ts',
        'peer.ts',
        'providerStore.ts',
        'publication.ts',
        'reads.ts',
        'recovery.ts',
        'refusal.ts',
        'registry.ts',
        'restore.ts',
        'serve.ts',
        'service.ts',
        'structural.ts',
        'streamTickets.ts',
        'streams.ts',
      ].sort(),
    );
    const core = resolve(SRC, '../../core/src');
    expect(readdirSync(core).filter((f) => /serviceApi|credentials|adminIpc|gate|http/.test(f))).toEqual([]);
  });

  it('the HTTP ingress imports no administrator, filesystem, process or managed-store module, and calls no key administration', () => {
    const http = imports(join(SRC, 'http.ts'));
    expect(http.filter((s) => /adminIpc|service-admin|managed-state|supervised|child_process|node:fs|bun:ffi|bun:sqlite/.test(s))).toEqual([]);
    expect(code(join(SRC, 'http.ts'))).not.toMatch(/Bun\.spawn|spawnSync|execFile|readFileSync|writeFileSync|\.issue\(|\.revoke\(|\.rotate\(/);
  });

  it('the stream hub and its tickets import no administrator, filesystem, process, store or daemon module, and mutate nothing', () => {
    for (const file of ['streams.ts', 'streamTickets.ts']) {
      expect(
        imports(join(SRC, file)).filter((s) => /adminIpc|service-admin|managed-state|supervised|child_process|node:fs|bun:ffi|bun:sqlite|daemon|protocol|pty|atc|journal|registry/.test(s)),
        file,
      ).toEqual([]);
      expect(code(join(SRC, file)), file).not.toMatch(/Bun\.spawn|spawnSync|execFile|readFileSync|writeFileSync|\.write\(|\.transact\(|server[A-Z]\w+\(/);
    }
  });

  it('mutates a graph only through the store\'s server seam: no legacy mutator, sync, daemon dispatcher or execution module', () => {
    const LEGACY = /\.(createNode|setBody|setTitle|setStatus|setParent|retype|addEdge|removeEdge|setBindings|setMeta|acquireClaim|releaseClaim|forceReleaseClaim|archive|restore|writeLayout|addTypes|adoptSeedTypes|sync|closeSession|writeAndCommit)\(/;
    for (const file of ['authority.ts', 'claims.ts', 'graphService.ts', 'journal.ts', 'http.ts', 'structural.ts']) {
      const source = code(join(SRC, file));
      expect(source, file).not.toMatch(LEGACY);
      expect(imports(join(SRC, file)).filter((s) => /daemon|protocol|pty|atc|supervised|child_process/.test(s)), file).toEqual([]);
    }
    // The only store mutations in the package are the definite-outcome server methods.
    expect([...code(join(SRC, 'authority.ts')).matchAll(/store\.(\w+)\(/g)].map((m) => m[1]).sort()).toEqual(['load', 'serverCreateNode', 'serverEditNode', 'serverSetBody']);
    // Claims and close-outs reach the store only through their own definite-outcome server methods.
    expect([...code(join(SRC, 'claims.ts')).matchAll(/store\.(\w+)\(/g)].map((m) => m[1]).sort()).toEqual([
      'serverAcquireClaim',
      'serverCloseout',
      'serverForceReleaseClaim',
      'serverReleaseClaim',
    ]);
  });

  it('publishes only through the managed graph\'s own publication capability: no force, pull, rebase, fetch or caller remote', () => {
    const source = code(join(SRC, 'publication.ts'));
    expect(imports(join(SRC, 'publication.ts')).filter((s) => /supervised|child_process|daemon|protocol|node:fs/.test(s))).toEqual([]);
    // The two publication invocations, built by core from the trusted target; nothing else reaches a remote.
    expect([...source.matchAll(/\.publication\(\{ kind: '(\w+)'/g)].map((m) => m[1]).sort()).toEqual(['inspect', 'push']);
    expect(source).not.toMatch(/--force|force:|mirror|--delete|\bpull\b|rebase|'fetch'|reset|checkout|update-ref|\+refs/);
    // Sync takes no remote, ref or branch argument: the contract's whole argument set is the accepted revision.
    expect(Object.keys(OPERATIONS.sync.args).sort()).toEqual(['expectGeneration', 'operationId', 'revision']);
  });

  it('checkpoints only through the managed graph\'s own checkpoint capability: no force, pull, fetch, OAuth state or caller remote', () => {
    const source = code(join(SRC, 'checkpoint.ts'));
    expect(imports(join(SRC, 'checkpoint.ts')).filter((s) => /supervised|child_process|daemon|protocol|oauth|providerStore/.test(s))).toEqual([]);
    // The constrained checkpoint invocations, built by core from validated values; nothing else reaches Git or a remote.
    expect([...new Set([...source.matchAll(/kind: '(local-refs|pin|store-file|commit|inspect|push)'/g)].map((m) => m[1]))].sort()).toEqual([
      'commit',
      'inspect',
      'local-refs',
      'pin',
      'push',
      'store-file',
    ]);
    expect(source).not.toMatch(/\.publication\(|\.spawn\(|--force|force:|mirror|--delete|\bpull\b|rebase|'fetch'|update-ref|\+refs|oauth_/);
    // The export reads the one hash column only to refuse an export that contains one.
    expect([...source.matchAll(/secret_hash/g)]).toHaveLength(2);
  });

  it('the health listener reads no file, key, request body or administrator interface, and reports codes, never messages', () => {
    expect(imports(join(SRC, 'health.ts')).filter((s) => /adminIpc|service-admin|supervised|child_process|node:fs|bun:sqlite|credentials|oauth/.test(s))).toEqual([]);
    const source = code(join(SRC, 'health.ts'));
    expect(source).not.toMatch(/req\.(json|text|body|arrayBuffer|formData)|authorization|\.message\b/);
  });

  it('serve reads the App key only to hand it to the connector, and logs no key, configuration document or secret', () => {
    const source = code(join(SRC, 'serve.ts'));
    // One read of the key file, straight into the connector.
    expect([...source.matchAll(/readFileSync\(config\.privateKeyFile/g)]).toHaveLength(1);
    expect(source).toMatch(/new GitHubAppConnector\(\{ appId: config\.appId, privateKeyPem: pem/);
    for (const line of source.split('\n').filter((l) => /\blog\(\{/.test(l))) expect(line).not.toMatch(/pem|privateKey|secret|token|config\b/i);
    // The fixture transport is never a service configuration.
    expect(source).not.toMatch(/scheme: 'file'/);
  });

  it('starts no process anywhere in the package', () => {
    for (const file of files) {
      expect(code(join(SRC, file)), file).not.toMatch(/node:child_process|Bun\.spawn|\bexecFile\b|\bspawn\(/);
    }
  });
});
