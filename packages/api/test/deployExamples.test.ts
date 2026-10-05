import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseServeConfig } from '../src/index.js';

/**
 * The inspectable service and tunnel examples that ship in the artifact
 * (`packages/api/deploy`, copied to `examples/`): held by content, because
 * nothing installs them (ticket `01M44WR00B`; decision `01M42P6BKR` §1–2).
 * A separate non-root unit, boot-enabled with bounded restarts and a
 * graceful drain; a tunnel snippet that adds an Ork hostname on distinct
 * loopback listeners, never routes health, and leaves ATC's units and routes
 * alone.
 */

const DEPLOY = resolve(__dirname, '../deploy');
const read = (name: string): string => readFileSync(join(DEPLOY, name), 'utf8');
const directives = (unit: string): Array<[string, string]> =>
  unit
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('['))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as [string, string]);

describe('the example systemd unit', () => {
  const unit = read('ork-api.service');
  const d = directives(unit);
  const get = (key: string): string[] => d.filter(([k]) => k === key).map(([, v]) => v);

  it('runs the artifact as its own non-root, boot-enabled service with a private umask', () => {
    expect(get('User')).toHaveLength(1);
    expect(get('User')[0]).not.toBe('root');
    expect(get('UMask')).toEqual(['0077']);
    expect(get('WantedBy')).toEqual(['multi-user.target']);
    expect(get('ExecStart')).toHaveLength(1);
    expect(get('ExecStart')[0]).toMatch(/^\/\S+\/bun \/\S+\/api\/ork-api\.mjs serve --config \/\S+\.json$/);
  });

  it('restarts on failure only, with a bounded burst; drains on SIGTERM to the main process before anything else is killed', () => {
    expect(get('Restart')).toEqual(['on-failure']);
    expect(get('RestartSec')).toHaveLength(1);
    expect(Number(get('StartLimitBurst')[0])).toBeGreaterThan(0);
    expect(get('StartLimitIntervalSec')).toHaveLength(1);
    expect(get('KillMode')).toEqual(['mixed']);
    expect(get('KillSignal')).toEqual(['SIGTERM']);
    // Long enough for the default two-minute publication deadline plus the drain.
    expect(Number(get('TimeoutStopSec')[0])).toBeGreaterThan(120);
  });

  it('names, orders against and depends on no ATC or tunnel unit', () => {
    for (const [key, value] of d) {
      if (key === 'Description') continue; // prose: it says it is independent of ATC
      expect(`${key}=${value}`).not.toMatch(/atc|cloudflared/i);
    }
    for (const key of ['Requires', 'BindsTo', 'PartOf', 'Before', 'Conflicts']) expect(get(key)).toEqual([]);
    // Directives only systemd 249 understands — the HTPC's version.
    expect(get('RestartSteps')).toEqual([]);
    expect(get('RestartMaxDelaySec')).toEqual([]);
  });
});

describe('the example tunnel ingress and configuration agree', () => {
  const config = parseServeConfig(JSON.parse(read('ork-api.config.example.json')));
  const ingress = read('cloudflared-ingress.example.yml')
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

  it('routes /v1/ to the HTTP listener and the rest of the Ork hostname to the connector, never health', () => {
    const rules = [...ingress.matchAll(/- hostname: (\S+)\n(?:\s+path: (\S+)\n)?\s+service: (\S+)/g)].map((m) => ({ host: m[1], path: m[2] ?? null, service: m[3] }));
    expect(rules).toEqual([
      { host: 'ork.example.invalid', path: '^/v1/', service: `http://127.0.0.1:${config.http.port}` },
      { host: 'ork.example.invalid', path: null, service: `http://127.0.0.1:${config.connector!.port}` },
    ]);
    expect(ingress).not.toContain(String(config.health.port));
    expect(config.http.allowedHosts).toEqual(['ork.example.invalid']);
    expect(config.connector!.issuer).toBe('https://ork.example.invalid');
  });

  it('adds rules only: no catch-all, tunnel identity, credentials or other hostname of its own', () => {
    expect(ingress).not.toMatch(/^\s*-?\s*service: http_status/m);
    expect(ingress).not.toMatch(/tunnel:|credentials-file|atc/i);
  });

  it('the example names no secret: the App key is a file location only', () => {
    const text = read('ork-api.config.example.json');
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|ghs_|gho_|ghp_|"token"|"secret"/);
    expect(config.github).toEqual({ appId: '1', privateKeyFile: '/home/ork/.config/ork-api/github-app.pem' });
  });
});
