import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/host.js';
import {
  ORK_RECOVERY_REQUIRED,
  ProtectedDatabase,
  SERVICE_MIGRATIONS,
  WITNESS_DIR,
  initializeManagedService,
  restoreVerified,
  retain,
  protectedStateDigest,
  type Migration,
  type TransactionFaults,
} from '../src/managedState.js';
import { parseCapabilities, parseEnvelope, parseGraphList } from '../src/remote.js';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '../src/serviceAdmin.js';
import {
  GateControl,
  KeyStore,
  SECRET_BYTES,
  recordAudit,
  startApiService,
  tokenCredentialId,
  type AdminLogRecord,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type IngressLogRecord,
  type IssuedKey,
  type KeyRecord,
} from '../src/serviceApi.js';
import { OrkError } from '../src/types.js';

/**
 * Named keys and service discovery (ticket `01M44WQP7P`, specification
 * `01M44SZ5ZZ` §3, §4, §9).
 *
 * Real things throughout: the protected SQLite metadata and its witness, a
 * real Unix socket whose peer the kernel names (`SO_PEERCRED`), separate
 * client processes, a real loopback HTTP listener spoken to over raw TCP, and
 * the native runner and Git >= 2.42 under the managed service. Races at the
 * authorization gate are staged by explicit holds (`GateControl`), never by
 * sleeping. Every credential here is minted inside a disposable fixture.
 */

const HOST = serviceHostPath();
const LINUX = process.platform === 'linux';
const MODERN_GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const SERVICE_READY = LINUX && HOST !== null && MODERN_GIT !== null;
const SERVICE_ADMIN_SRC = fileURLToPath(new URL('../src/serviceAdmin.ts', import.meta.url));
const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const ME = process.getuid!();

/**
 * A stand-in for the future write lane's journal: the transition to
 * committing durably records the checked credential, in a protected
 * transaction, and audits it.
 */
const COMMIT_FIXTURE: Migration = {
  name: '0003-fixture-commit-journal',
  sql: `create table fixture_committing (label text primary key, credential_id text not null, actor_id text not null, graph_id text not null) strict;`,
};
const MIGRATIONS = [...SERVICE_MIGRATIONS, COMMIT_FIXTURE];

let box: string;
let n = 0;
const running: ApiService[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-keys-'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Roots {
  home: string;
  hostState: string;
}

function makeRoots(): Roots {
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

interface Logs {
  http: IngressLogRecord[];
  admin: AdminLogRecord[];
}

async function startService(
  roots: Roots,
  extra: Partial<ApiServiceOptions> = {},
): Promise<{ service: ApiService; logs: Logs }> {
  const logs: Logs = { http: [], admin: [] };
  const { service, diagnosis } = await startApiService({
    ...roots,
    runner: HOST!,
    git: MODERN_GIT!,
    identity: IDENTITY,
    migrations: MIGRATIONS,
    httpLog: (r) => logs.http.push(r),
    adminLog: (r) => logs.admin.push(r),
    ...extra,
    http: { allowedHosts: ['ork.example.test'], allowedOrigins: ['https://app.example.test'], ...extra.http },
  });
  expect(diagnosis.reasons, JSON.stringify(diagnosis.reasons)).toEqual([]);
  running.push(service!);
  return { service: service!, logs };
}

async function freshService(extra: Partial<ApiServiceOptions> = {}) {
  const roots = makeRoots();
  initializeManagedService({ ...roots, migrations: MIGRATIONS });
  return { roots, ...(await startService(roots, extra)) };
}

const socketOf = (roots: Roots): string => join(roots.hostState, ADMIN_SOCKET_NAME);
const admin = (roots: Roots, command: AdminCommand, args: Record<string, unknown> = {}) =>
  adminRequest(socketOf(roots), command, args);

/** An administrator command sent from a separate process; resolves with its pid and answer. */
function adminFromChild(
  roots: Roots,
  command: AdminCommand,
  args: Record<string, unknown>,
): Promise<{ pid: number; ok: boolean; value: unknown }> {
  const script = `
    import { adminRequest } from ${JSON.stringify(SERVICE_ADMIN_SRC)};
    adminRequest(${JSON.stringify(socketOf(roots))}, ${JSON.stringify(command)}, ${JSON.stringify(args)})
      .then((v) => process.stdout.write(JSON.stringify({ ok: true, value: v })))
      .catch((e) => process.stdout.write(JSON.stringify({ ok: false, value: { code: e.code, message: e.message } })));
  `;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', fail);
    child.on('close', () => done({ pid: child.pid!, ...JSON.parse(out) }));
  });
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: any;
}

/** One HTTP/1.1 request over raw TCP, so hostile Host, Origin and framing are exactly what is sent. */
function raw(port: number, request: string | Buffer): Promise<RawResponse> {
  return new Promise((done, fail) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(request));
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', fail);
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const [head = '', ...rest] = text.split('\r\n\r\n');
      const [statusLine = '', ...lines] = head.split('\r\n');
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const i = line.indexOf(':');
        headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      let body = rest.join('\r\n\r\n');
      if (headers['transfer-encoding'] === 'chunked') {
        let out = '';
        let rem = body;
        for (;;) {
          const nl = rem.indexOf('\r\n');
          const size = parseInt(rem.slice(0, nl), 16);
          if (!size) break;
          out += rem.slice(nl + 2, nl + 2 + size);
          rem = rem.slice(nl + 2 + size + 2);
        }
        body = out;
      }
      let json: any = null;
      try {
        json = JSON.parse(body);
      } catch {
        // Not JSON.
      }
      done({ status: Number(statusLine.split(' ')[1]), headers, body, json });
    });
  });
}

function req(
  service: ApiService,
  opts: { method?: string; path: string; token?: string | null; host?: string; origin?: string; body?: string; headers?: string[] },
): Promise<RawResponse> {
  const lines = [
    `${opts.method ?? 'GET'} ${opts.path} HTTP/1.1`,
    `Host: ${opts.host ?? `127.0.0.1:${service.http.port}`}`,
    'Connection: close',
  ];
  if (opts.token) lines.push(`Authorization: Bearer ${opts.token}`);
  if (opts.origin !== undefined) lines.push(`Origin: ${opts.origin}`);
  if (opts.body !== undefined) lines.push('Content-Type: application/json', `Content-Length: ${Buffer.byteLength(opts.body)}`);
  lines.push(...(opts.headers ?? []));
  return raw(service.http.port, `${lines.join('\r\n')}\r\n\r\n${opts.body ?? ''}`);
}

const ADMIN_FIXTURE: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

/** Every byte of the database, its WAL and the witness, as one string, to search for leaks. */
function storedBytes(roots: Roots): string {
  const files = [join(roots.home, 'service.db'), join(roots.home, 'service.db-wal'), join(roots.hostState, WITNESS_DIR, 'service.witness.json')];
  return files
    .map((f) => {
      try {
        return readFileSync(f).toString('latin1');
      } catch {
        return '';
      }
    })
    .join('\n');
}

const secretOf = (token: string): string => token.split('.')[2]!;

// ── keys over the protected metadata alone ──────────────────────────────

describe('named keys in the protected metadata', () => {
  /** A bare protected service database, no Git: the key store's own behaviour. */
  function bareStore(faults?: TransactionFaults): { store: KeyStore; db: ProtectedDatabase; path: string; dir: string } {
    const dir = join(box, `bare-${(n += 1)}`);
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(join(dir, 'w'), { mode: 0o700 });
    const witnessDir = retain(join(dir, 'w'), 'dir', 'witness');
    const path = join(dir, 'service.db');
    const db = ProtectedDatabase.create({ kind: 'service', path, witnessDir, migrations: SERVICE_MIGRATIONS, faults });
    return { store: new KeyStore(db), db, path, dir };
  }

  it('issues 256-bit secrets, reveals them once, stores only their hash, and never lists, audits or exports them', () => {
    const { store, db, path, dir } = bareStore();
    const key = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read-write' });
    expect(key.token).toMatch(/^ork1\.[0-9A-Z]{26}\.[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secretOf(key.token), 'base64url')).toHaveLength(SECRET_BYTES);
    expect(SECRET_BYTES * 8).toBeGreaterThanOrEqual(256);
    expect(tokenCredentialId(key.token)).toBe(key.credentialId);

    const stored = db.read((d) => d.query<{ secret_hash: string }, []>('select secret_hash from credential').get()!);
    expect(stored.secret_hash).toBe(createHash('sha256').update(key.token).digest('hex'));

    const listed = JSON.stringify(store.list());
    const audit = JSON.stringify(store.audit());
    const exported = JSON.stringify(store.recoveryRecords());
    for (const text of [listed, audit, exported]) {
      expect(text).not.toContain(secretOf(key.token));
      expect(text).not.toContain(stored.secret_hash);
    }
    expect(store.list()[0]).not.toHaveProperty('token');
    db.close();
    // The secret is nowhere on disk: not the database, its WAL or the witness.
    const disk = [path, `${path}-wal`, join(dir, 'w', 'service.witness.json')]
      .map((f) => {
        try {
          return readFileSync(f).toString('latin1');
        } catch {
          return '';
        }
      })
      .join('');
    expect(disk).not.toContain(secretOf(key.token));
    expect(disk).not.toContain(key.token);
  });

  it('authenticates only the exact unrevoked key; unknown, altered, malformed and revoked keys refuse alike', () => {
    const { store, db } = bareStore();
    const key = store.issue(ADMIN_FIXTURE, { name: 'xoji', tier: 'read' });
    expect(store.authenticate(key.token)).toEqual({ actorId: key.actorId, credentialId: key.credentialId, name: 'xoji', tier: 'read' });
    const altered = `${key.token.slice(0, -2)}${key.token.endsWith('AA') ? 'AB' : 'AA'}`;
    const unknown = `ork1.${key.credentialId.replace(/.$/, key.credentialId.endsWith('0') ? '1' : '0')}.${secretOf(key.token)}`;
    for (const bad of [altered, unknown, 'ork1.nope', '', null, 42, `${key.token} `]) {
      expect(() => store.authenticate(bad), String(bad)).toThrow(expect.objectContaining({ code: 'ORK_UNAUTHENTICATED' }));
    }
    store.revoke(ADMIN_FIXTURE, { key: 'xoji' });
    expect(() => store.authenticate(key.token)).toThrow(expect.objectContaining({ code: 'ORK_UNAUTHENTICATED' }));
    // Revocation clears the hash: nothing could ever match it again.
    expect(db.read((d) => d.query('select secret_hash from credential').get())).toEqual({ secret_hash: null });
    db.close();
  });

  it('stays valid until revoked: no expiry, across reopen', () => {
    const { store, db } = bareStore();
    const key = store.issue(ADMIN_FIXTURE, { name: 'cli', tier: 'read' });
    expect(db.read((d) => d.query("select * from pragma_table_info('credential') where name like '%expir%'").all())).toEqual([]);
    expect(store.authenticate(key.token).credentialId).toBe(key.credentialId);
    db.close();
  });

  it('rotation keeps the actor and revokes the old key; narrowing never broadens; broadening refuses and changes nothing', () => {
    const { store, db } = bareStore();
    const first = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read-write' });
    const rotated = store.rotate(ADMIN_FIXTURE, { key: 'desktop' });
    expect(rotated.actorId).toBe(first.actorId);
    expect(rotated.credentialId).not.toBe(first.credentialId);
    expect(rotated.tier).toBe('read-write');
    expect(rotated.replaces).toBe(first.credentialId);
    expect(rotated.revoked).toMatchObject({ credentialId: first.credentialId, revokedReason: 'rotated', replacedBy: rotated.credentialId });
    expect(() => store.authenticate(first.token)).toThrow(expect.objectContaining({ code: 'ORK_UNAUTHENTICATED' }));
    expect(store.authenticate(rotated.token).actorId).toBe(first.actorId);

    const narrowed = store.rotate(ADMIN_FIXTURE, { key: rotated.credentialId, tier: 'read' });
    expect(narrowed).toMatchObject({ actorId: first.actorId, tier: 'read', replaces: rotated.credentialId });
    expect(narrowed.revoked.revokedReason).toBe('narrowed');
    expect(store.authenticate(narrowed.token).tier).toBe('read');
    expect(() => store.authenticate(rotated.token)).toThrow(expect.objectContaining({ code: 'ORK_UNAUTHENTICATED' }));

    const before = store.list();
    expect(() => store.rotate(ADMIN_FIXTURE, { key: 'desktop', tier: 'read-write' })).toThrow(
      expect.objectContaining({ code: 'ORK_SCOPE_DENIED' }),
    );
    expect(store.list()).toEqual(before);
    expect(store.authenticate(narrowed.token).tier).toBe('read');
    // One principal, three credentials, exactly one unrevoked.
    expect(new Set(before.map((k) => k.actorId)).size).toBe(1);
    expect(before.filter((k) => k.revokedAt === null).map((k) => k.credentialId)).toEqual([narrowed.credentialId]);
    expect(() => store.rotate(ADMIN_FIXTURE, { key: first.credentialId })).toThrow(expect.objectContaining({ code: 'ORK_OBJECT_CONFLICT' }));
    db.close();
  });

  it('names are unique display names; refusals change nothing', () => {
    const { store, db } = bareStore();
    store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read' });
    expect(() => store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read-write' })).toThrow(
      expect.objectContaining({ code: 'ORK_OBJECT_CONFLICT' }),
    );
    for (const bad of [{ name: 'bad name', tier: 'read' }, { name: 'ok', tier: 'admin' }, { name: '', tier: 'read' }]) {
      expect(() => store.issue(ADMIN_FIXTURE, bad)).toThrow(expect.objectContaining({ code: 'ORK_VALIDATION' }));
    }
    expect(() => store.revoke(ADMIN_FIXTURE, { key: 'nobody' })).toThrow(expect.objectContaining({ code: 'ORK_NOT_FOUND' }));
    expect(store.list()).toHaveLength(1);
    db.close();
  });

  it('audits issue, rotate and revoke in the transaction that makes them, with recovery-needed obligations and no secret', () => {
    const { store, db } = bareStore();
    const base = store.recoverySequences();
    expect(base).toEqual({ service: { needed: 0, covered: 0 } });
    const key = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read-write' });
    const rotated = store.rotate(ADMIN_FIXTURE, { key: 'desktop', tier: 'read' });
    store.revoke(ADMIN_FIXTURE, { key: rotated.credentialId });
    store.recordRefusal(ADMIN_FIXTURE, 'key.revoke', 'ORK_NOT_FOUND', { key: 'ghost', token: key.token, body: 'x'.repeat(10) });
    const audit = store.audit();
    expect(audit.map((a) => [a.action, a.outcome, a.error_code])).toEqual([
      ['key.issue', 'succeeded', null],
      ['key.narrow', 'succeeded', null],
      ['key.revoke', 'succeeded', null],
      ['key.revoke', 'refused', 'ORK_NOT_FOUND'],
    ]);
    expect(audit.every((a) => a.administrator === ADMIN_FIXTURE.label)).toBe(true);
    expect(audit[0]).toMatchObject({ actor_id: key.actorId, credential_id: key.credentialId });
    expect(JSON.stringify(audit)).not.toContain(secretOf(key.token));
    expect(JSON.parse(audit[3]!.detail as string)).toEqual({ key: 'ghost', name: null, tier: null });
    expect(store.recoverySequences().service).toEqual({ needed: 4, covered: 0 });
    db.close();
  });

  it('a witness that cannot be written commits nothing and reveals no key', () => {
    let fail = false;
    const { store, db } = bareStore({
      witness: {
        beforeRename: () => {
          if (fail) throw new Error('disk full (injected)');
        },
      },
    });
    fail = true;
    let issued: IssuedKey | null = null;
    try {
      issued = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read' });
    } catch (err) {
      expect((err as OrkError).code).toBe('ORK_WITNESS_WRITE');
    }
    expect(issued).toBeNull();
    fail = false;
    expect(store.list()).toEqual([]);
    expect(store.audit()).toEqual([]);
    expect(store.recoverySequences().service.needed).toBe(0);
    db.close();
  });

  it('a commit that fails after the witness advanced closes admission: no key is revealed and none authenticates', () => {
    let failCommit = false;
    const { store, db } = bareStore({
      commit: () => {
        if (failCommit) throw new Error('I/O error (injected)');
      },
    });
    const key = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read' });
    failCommit = true;
    expect(() => store.revoke(ADMIN_FIXTURE, { key: 'desktop' })).toThrow(expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }));
    // The uncertain revocation is never followed by service on the old state.
    expect(() => store.authenticate(key.token)).toThrow(expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }));
    expect(() => store.issue(ADMIN_FIXTURE, { name: 'other', tier: 'read' })).toThrow(expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }));
    db.close();
  });

  it('a revoked key un-revoked by another connection is never served: admission closes', () => {
    const { store, db, path } = bareStore();
    const key = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read' });
    store.revoke(ADMIN_FIXTURE, { key: 'desktop' });
    const other = new Database(path, { readwrite: true, create: false });
    other.query("update credential set revoked_at = null, revoked_reason = null, secret_hash = ?").run(
      createHash('sha256').update(key.token).digest('hex'),
    );
    other.close();
    expect(() => store.authenticate(key.token)).toThrow(expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }));
    expect(db.admission.open).toBe(false);
    db.close();
  });

  it('the credential migration leaves no usable key after a verified restore', () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: SERVICE_MIGRATIONS });
    const witnessDir = retain(join(roots.hostState, WITNESS_DIR), 'dir', 'witness');
    const opened = ProtectedDatabase.open({ kind: 'service', path: join(roots.home, 'service.db'), witnessDir, migrations: SERVICE_MIGRATIONS });
    const store = new KeyStore(opened.database!);
    const key = store.issue(ADMIN_FIXTURE, { name: 'desktop', tier: 'read-write' });
    opened.database!.close();
    witnessDir.close();
    const copy = join(box, `restore-${(n += 1)}.db`);
    const src = new Database(join(roots.home, 'service.db'), { readonly: true });
    src.run(`vacuum into '${copy}'`);
    const digest = protectedStateDigest(src, 'service');
    src.close();
    restoreVerified({ ...roots, migrations: SERVICE_MIGRATIONS }, { source: copy, expectDigest: digest });
    const restored = new Database(join(roots.home, 'service.db'), { readonly: true });
    expect(restored.query('select revoked_reason, secret_hash from credential').all()).toEqual([
      { revoked_reason: 'restore', secret_hash: null },
    ]);
    restored.close();
    expect(key.token).toBeTruthy();
  });
});

// ── the running service: private IPC, HTTP discovery, the gate ──────────

describe.skipIf(!SERVICE_READY)('the private administrator interface', () => {
  it('serves key administration from a separate process to the kernel-checked administrator, auditing that identity', async () => {
    const { roots, service, logs } = await freshService();
    const mode = lstatSync(socketOf(roots)).mode & 0o777;
    expect(mode).toBe(0o600);

    // A caller-supplied "administrator" is ignored: the audit names the peer.
    const issued = await adminFromChild(roots, 'keys.issue', { name: 'desktop', tier: 'read-write', administrator: 'mallory' });
    expect(issued.ok).toBe(true);
    const key = issued.value as IssuedKey;
    expect(key.token).toMatch(/^ork1\./);
    const peerLog = logs.admin.find((l) => l.command === 'keys.issue')!;
    expect(peerLog).toMatchObject({ peer: { pid: issued.pid, uid: ME }, outcome: 'ok' });
    const audit = service.keys.audit();
    expect(audit.at(-1)).toMatchObject({ action: 'key.issue', outcome: 'succeeded', credential_id: key.credentialId });
    expect(audit.at(-1)!.administrator).toMatch(new RegExp(`^uid ${ME} \\(`));
    expect(JSON.stringify(audit)).not.toContain('mallory');

    const listed = (await adminFromChild(roots, 'keys.list', {})).value as { keys: KeyRecord[] };
    expect(listed.keys).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(secretOf(key.token));

    const rotated = (await admin(roots, 'keys.rotate', { key: 'desktop', tier: 'read' })) as IssuedKey & { revoked: KeyRecord };
    expect(rotated.actorId).toBe(key.actorId);
    await expect(admin(roots, 'keys.rotate', { key: 'desktop', tier: 'read-write' })).rejects.toMatchObject({ code: 'ORK_SCOPE_DENIED' });
    await expect(admin(roots, 'keys.revoke', { key: 'ghost' })).rejects.toMatchObject({ code: 'ORK_NOT_FOUND' });
    const revoked = (await admin(roots, 'keys.revoke', { key: 'desktop' })) as KeyRecord;
    expect(revoked.revokedAt).not.toBeNull();
    expect(service.keys.audit().map((a) => `${a.action}:${a.outcome}`)).toEqual([
      'key.issue:succeeded',
      'key.narrow:succeeded',
      'key.rotate:refused',
      'key.revoke:refused',
      'key.revoke:succeeded',
    ]);
    // Every administrative outcome advanced the service and every graph's recovery obligation.
    expect(service.keys.recoverySequences().service.needed).toBe(5);
    expect(JSON.stringify(logs.admin)).not.toContain(secretOf(key.token));
    expect(JSON.stringify(logs.admin)).not.toContain(secretOf(rotated.token));
  });

  it('refuses a peer that is not the configured administrator before reading a byte, and dispatches nothing', async () => {
    const { roots, service, logs } = await freshService({ administratorUid: ME + 1 });
    const answer = await adminFromChild(roots, 'keys.issue', { name: 'desktop', tier: 'read-write' });
    expect(answer).toMatchObject({ ok: false, value: { code: 'ORK_SCOPE_DENIED' } });
    expect(service.keys.list()).toEqual([]);
    expect(service.keys.audit()).toEqual([]);
    expect(logs.admin).toEqual([expect.objectContaining({ peer: { pid: answer.pid, uid: ME }, command: null, outcome: 'refused' })]);
  });

  it('refuses when the peer identity cannot be read', async () => {
    const { roots, service } = await freshService({
      adminPeer: () => {
        throw new OrkError('SO_PEERCRED failed (injected)', 'ORK_PEER_UNVERIFIED');
      },
    });
    await expect(admin(roots, 'keys.issue', { name: 'desktop', tier: 'read' })).rejects.toMatchObject({ code: 'ORK_SCOPE_DENIED' });
    expect(service.keys.list()).toEqual([]);
  });

  it('refuses unknown commands, malformed and oversized requests', async () => {
    const { roots, service } = await freshService();
    const send = (payload: string): Promise<string> =>
      new Promise((done, fail) => {
        const s = connect(socketOf(roots));
        let out = '';
        s.on('connect', () => s.write(payload));
        s.on('data', (c) => (out += c));
        s.on('close', () => done(out));
        s.on('error', fail);
      });
    expect(JSON.parse(await send('{"v":1,"command":"graph.write","args":{}}\n')).error.code).toBe('ORK_BAD_REQUEST');
    expect(JSON.parse(await send('not json\n')).error.code).toBe('ORK_BAD_REQUEST');
    expect(JSON.parse(await send(`${'x'.repeat(70 * 1024)}\n`)).error.code).toBe('ORK_LIMIT');
    expect(service.keys.list()).toEqual([]);
  });

  it('starts no administrator socket or HTTP listener over missing, older-schema or mismatched metadata', async () => {
    const plain = { runner: HOST!, git: MODERN_GIT!, identity: IDENTITY, migrations: MIGRATIONS };
    const absent = makeRoots();
    const missing = await startApiService({ ...absent, ...plain });
    expect([missing.service, missing.diagnosis.state, missing.diagnosis.reasons[0]!.code]).toEqual([null, 'maintenance', 'ORK_NOT_INITIALIZED']);
    expect(readdirSync(absent.hostState)).not.toContain(ADMIN_SOCKET_NAME);

    // A home initialized before the key migration existed is behind: maintenance, never migrated by a start.
    const older = makeRoots();
    initializeManagedService({ ...older, migrations: SERVICE_MIGRATIONS.slice(0, 1) });
    const behind = await startApiService({ ...older, ...plain });
    expect([behind.service, behind.diagnosis.state]).toEqual([null, 'maintenance']);
    expect(behind.diagnosis.reasons.map((r) => r.message).join(' ')).toContain('0002-named-keys-audit');
    expect(readdirSync(older.hostState)).not.toContain(ADMIN_SOCKET_NAME);

    // Keys written behind the witness's back: the copy does not match, nothing starts.
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: MIGRATIONS });
    const db = new Database(join(roots.home, 'service.db'), { readwrite: true, create: false });
    db.run("insert into principal (actor_id, label, created_at) values ('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'forged', 'now')");
    db.close();
    const forged = await startApiService({ ...roots, ...plain });
    expect([forged.service, forged.diagnosis.state, forged.diagnosis.reasons[0]!.code]).toEqual([null, 'maintenance', ORK_RECOVERY_REQUIRED]);
    expect(readdirSync(roots.hostState)).not.toContain(ADMIN_SOCKET_NAME);
  });

  it('replaces only its own stale socket at start, and refuses anything else at that path', async () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: MIGRATIONS });
    const first = await startService(roots);
    await first.service.stop();
    // A socket file left behind by a killed run is this service's own: replaced.
    const stale = (await import('node:net')).createServer();
    await new Promise<void>((r) => stale.listen(socketOf(roots), () => r()));
    stale.close();
    await new Promise<void>((r) => setImmediate(r));
    const second = await startService(roots);
    await second.service.stop();
    writeFileSync(socketOf(roots), 'not a socket', { mode: 0o600 });
    await expect(
      startApiService({ ...roots, runner: HOST!, git: MODERN_GIT!, identity: IDENTITY, migrations: MIGRATIONS }),
    ).rejects.toMatchObject({ code: 'ORK_MANAGED_ROOT' });
  });
});

describe.skipIf(!SERVICE_READY)('authenticated capabilities and graph discovery over HTTP', () => {
  it('both tiers read capabilities and an empty, then registered, graph list in the approved envelopes', async () => {
    const { roots, service } = await freshService();
    const ro = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
    const rw = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    for (const key of [ro, rw]) {
      const caps = await req(service, { path: '/v1/capabilities', token: key.token });
      expect(caps.status).toBe(200);
      const env = parseEnvelope(caps.json, 'strict');
      expect(env).toMatchObject({ ok: true, contractVersion: 1, serviceId: service.managed.serviceId });
      expect(env).not.toHaveProperty('graphId');
      const parsed = parseCapabilities((env as { result: unknown }).result);
      expect(parsed.operations).toEqual(['capabilities', 'listGraphs']);
      expect(parsed).toMatchObject({ receipts: false, snapshotStream: false, serviceId: service.managed.serviceId });
      expect(caps.headers['cache-control']).toBe('no-store');

      const graphs = await req(service, { path: '/v1/graphs', token: key.token });
      expect(graphs.status).toBe(200);
      expect(parseGraphList((parseEnvelope(graphs.json, 'strict') as { result: unknown }).result)).toEqual({ graphs: [] });
    }
    // A graph registered later is in every existing key's scope at once.
    const a = await service.managed.enrollNewGraph();
    const b = await service.managed.enrollNewGraph();
    for (const key of [ro, rw]) {
      const graphs = parseGraphList((await req(service, { path: '/v1/graphs', token: key.token })).json.result);
      expect(graphs.graphs).toEqual(
        [a.graphId, b.graphId].sort().map((graphId) => ({ graphId, displayName: graphId, availability: 'available' })),
      );
    }
    // Suspension shows as a safe availability reason, and no content.
    await service.suspendGraph(a.graphId);
    const after = parseGraphList((await req(service, { path: '/v1/graphs', token: ro.token })).json.result);
    expect(after.graphs.find((g) => g.graphId === a.graphId)).toEqual({
      graphId: a.graphId,
      displayName: a.graphId,
      availability: 'unavailable',
      reason: 'suspended',
    });
  });

  it('lists a graph that needs recovery as unavailable after restart', async () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: MIGRATIONS });
    const first = await startService(roots);
    const g = await first.service.managed.enrollNewGraph();
    const key = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
    const worktree = first.service.managed.graph(g.graphId).worktree;
    await first.service.stop();
    writeFileSync(join(worktree, 'stray.md'), 'not committed');
    const { service, diagnosis } = await startApiService({ ...roots, runner: HOST!, git: MODERN_GIT!, identity: IDENTITY, migrations: MIGRATIONS });
    running.push(service!);
    expect(diagnosis.state).toBe('needs-recovery');
    const listed = parseGraphList((await req(service!, { path: '/v1/graphs', token: key.token })).json.result);
    expect(listed.graphs).toEqual([{ graphId: g.graphId, displayName: g.graphId, availability: 'unavailable', reason: 'needs-recovery' }]);
    const op = await req(service!, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/snapshot`, token: key.token, body: '{}' });
    expect(op.json.error.code).toBe('ORK_UNAVAILABLE');
  });

  it('refuses missing, malformed, unknown and revoked keys alike', async () => {
    const { roots, service } = await freshService();
    const key = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
    await admin(roots, 'keys.revoke', { key: 'reader' });
    const bodies = new Set<string>();
    for (const token of [null, 'nope', `ork1.${key.credentialId}.${'A'.repeat(43)}`, key.token]) {
      for (const path of ['/v1/capabilities', '/v1/graphs', '/v1/admin/keys']) {
        const r = await req(service, { path, token });
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toBe('Bearer realm="ork"');
        expect(r.json.error.code).toBe('ORK_UNAUTHENTICATED');
        bodies.add(r.json.error.message);
      }
    }
    expect([...bodies]).toEqual(['authentication is required']);
    const basic = await req(service, { path: '/v1/capabilities', headers: [`Authorization: Basic ${Buffer.from('a:b').toString('base64')}`] });
    expect(basic.status).toBe(401);
  });

  it('data keys reach no administration, filesystem, execution or ATC route, and no graph operation is dispatched', async () => {
    const { roots, service } = await freshService();
    const ro = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
    const rw = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    const g = await service.managed.enrollNewGraph();
    const graph = service.managed.graph(g.graphId);
    const head = async () => (await graph.spawn({ cwd: graph.repository, args: ['rev-parse', 'HEAD'], env: {} })).stdout.trim();
    const before = await head();
    const opId = randomBytes(12).toString('hex');
    const createBody = JSON.stringify({ expectGeneration: g.generation, operationId: opId, type: 'feature', title: 'x' });

    // A read-only key cannot reach a write at all.
    const denied = await req(service, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/create`, token: ro.token, body: createBody });
    expect([denied.status, denied.json.error.code]).toEqual([403, 'ORK_SCOPE_DENIED']);
    // A read/write key reaches the route, and the slice serves no graph operation: nothing runs.
    const unsupported = await req(service, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/create`, token: rw.token, body: createBody });
    expect([unsupported.status, unsupported.json.error.code]).toEqual([409, 'ORK_CAPABILITY_UNSUPPORTED']);
    const receipt = await req(service, { path: `/v1/graphs/${g.graphId}/operations/${opId}`, token: rw.token });
    expect(receipt.json.error.code).toBe('ORK_CAPABILITY_UNSUPPORTED');

    for (const [method, path] of [
      ['POST', '/v1/admin/keys'],
      ['GET', '/v1/keys'],
      ['POST', '/v1/admin/keys/issue'],
      ['GET', '/v1/files/etc/passwd'],
      ['POST', '/v1/pty'],
      ['POST', '/v1/atc/sessions'],
      ['GET', '/v1/graphs/../../etc/passwd'],
      ['GET', '/'],
    ] as const) {
      const r = await req(service, { method, path, token: rw.token, body: method === 'POST' ? '{}' : undefined });
      expect([r.status, r.json?.error.code], `${method} ${path}`).toEqual([404, 'ORK_NOT_FOUND']);
    }
    for (const name of ['issueKey', 'revokeKey', 'tether', 'exec', 'shell', 'capabilities', 'listGraphs']) {
      const r = await req(service, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/${name}`, token: rw.token, body: '{}' });
      expect([r.status, r.json.error.code], name).toEqual([400, 'ORK_BAD_REQUEST']);
    }
    // Unknown and suspended graphs refuse before any body is considered.
    const missing = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    expect((await req(service, { method: 'POST', path: `/v1/graphs/${missing}/operations/snapshot`, token: rw.token, body: '{}' })).json.error.code).toBe(
      'ORK_GRAPH_NOT_FOUND',
    );
    await service.suspendGraph(g.graphId);
    const suspended = await req(service, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/snapshot`, token: rw.token, body: '{}' });
    expect([suspended.status, suspended.json.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
    expect(await head()).toBe(before);
    expect(service.keys.list().map((k) => k.name).sort()).toEqual(['reader', 'writer']);
  });

  it('enforces the Host and Origin allowlists, refuses null Origin, query strings and oversized or malformed input', async () => {
    const { roots, service } = await freshService();
    const key = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    const ok = await req(service, { path: '/v1/capabilities', token: key.token, host: 'ork.example.test', origin: 'https://app.example.test' });
    expect(ok.status).toBe(200);
    for (const host of ['evil.example', 'localhost', `127.0.0.1:${service.http.port + 1}`, '']) {
      const r = await req(service, { path: '/v1/capabilities', token: key.token, host });
      expect([r.status, r.json?.error.code, r.json?.error.details?.reason], host).toEqual([400, 'ORK_BAD_REQUEST', 'host-not-allowed']);
    }
    for (const origin of ['null', 'https://evil.example', 'https://app.example.test.evil', 'http://app.example.test']) {
      const r = await req(service, { path: '/v1/capabilities', token: key.token, origin });
      expect([r.status, r.json.error.code], origin).toEqual([403, 'ORK_SCOPE_DENIED']);
    }
    const query = await req(service, { path: '/v1/capabilities?token=leak', token: key.token });
    expect([query.status, query.json.error.details.reason]).toEqual([400, 'query-not-accepted']);
    const getBody = await req(service, { path: '/v1/capabilities', token: key.token, body: '{}' });
    expect([getBody.status, getBody.json.error.details.reason]).toEqual([400, 'body-not-accepted']);

    const g = await service.managed.enrollNewGraph();
    const opPath = `/v1/graphs/${g.graphId}/operations/create`;
    const big = await req(service, { method: 'POST', path: opPath, token: key.token, body: `{"x":"${'a'.repeat(1024 * 1024)}"}` });
    expect([big.status, big.json.error.code]).toEqual([413, 'ORK_LIMIT']);
    // A chunked body with no declared length is cut off at the limit, never read whole.
    const chunk = 'a'.repeat(256 * 1024);
    const framed = Array.from({ length: 6 }, () => `${chunk.length.toString(16)}\r\n${chunk}\r\n`).join('') + '0\r\n\r\n';
    const chunked = await raw(
      service.http.port,
      `POST ${opPath} HTTP/1.1\r\nHost: 127.0.0.1:${service.http.port}\r\nAuthorization: Bearer ${key.token}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${framed}`,
    );
    expect([chunked.status, chunked.json.error.code]).toEqual([413, 'ORK_LIMIT']);
    for (const body of ['not json', '[]', '"x"', 'null']) {
      const r = await req(service, { method: 'POST', path: opPath, token: key.token, body });
      expect([r.status, r.json.error.code], body).toEqual([400, 'ORK_BAD_REQUEST']);
    }
    const put = await req(service, { method: 'PUT', path: '/v1/capabilities', token: key.token });
    expect(put.json.error.code).toBe('ORK_BAD_REQUEST');
  });

  it('bounds admission per principal and service-wide', async () => {
    const holds: Array<() => void> = [];
    let held: (() => void) | null = null;
    const reached = () => new Promise<void>((r) => (held = r));
    let arrived = reached();
    const { roots, service } = await freshService({
      http: {
        limits: { maxInFlightPerPrincipal: 1, maxInFlight: 2 },
        beforeRespond: () =>
          new Promise<void>((release) => {
            holds.push(release);
            held?.();
          }),
      },
    });
    const a = (await admin(roots, 'keys.issue', { name: 'a', tier: 'read' })) as IssuedKey;
    const b = (await admin(roots, 'keys.issue', { name: 'b', tier: 'read' })) as IssuedKey;
    const c = (await admin(roots, 'keys.issue', { name: 'c', tier: 'read' })) as IssuedKey;
    const first = req(service, { path: '/v1/capabilities', token: a.token });
    await arrived;
    const sameKey = await req(service, { path: '/v1/capabilities', token: a.token });
    expect([sameKey.status, sameKey.json.error.code, sameKey.json.error.details.reason]).toEqual([429, 'ORK_LIMIT', 'principal-busy']);
    arrived = reached();
    const second = req(service, { path: '/v1/capabilities', token: b.token });
    await arrived;
    const busy = await req(service, { path: '/v1/capabilities', token: c.token });
    expect([busy.status, busy.json.error.details.reason]).toEqual([429, 'service-busy']);
    for (const release of holds) release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  it('rechecks the key before delivering a prepared answer: a revocation in between gets a refusal, not the data', async () => {
    let release!: () => void;
    let arrived!: () => void;
    const reachedP = new Promise<void>((r) => (arrived = r));
    const { roots, service } = await freshService({
      http: {
        beforeRespond: () =>
          new Promise<void>((r) => {
            release = r;
            arrived();
          }),
      },
    });
    const key = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
    const pending = req(service, { path: '/v1/graphs', token: key.token });
    await reachedP;
    await admin(roots, 'keys.revoke', { key: 'reader' });
    release();
    const r = await pending;
    expect([r.status, r.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(r.json).not.toHaveProperty('result');
  });

  it('logs sanitized records only, and answers maintenance without internal detail', async () => {
    const { roots, service, logs } = await freshService();
    const key = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    await req(service, { path: '/v1/capabilities?secret=QUERYLEAK', token: key.token });
    await req(service, { path: '/v1/graphs/PATHLEAK', token: key.token, headers: ['X-Leak: HEADERLEAK'] });
    await req(service, { path: '/v1/capabilities', token: `${key.token}x` });
    await req(service, { path: '/v1/capabilities', token: key.token });
    const g = await service.managed.enrollNewGraph();
    await req(service, { method: 'POST', path: `/v1/graphs/${g.graphId}/operations/create`, token: key.token, body: '{"title":"BODYLEAK"}' });
    const text = JSON.stringify(logs.http);
    for (const leak of [secretOf(key.token), key.token, 'QUERYLEAK', 'PATHLEAK', 'HEADERLEAK', 'BODYLEAK', 'Bearer', roots.home]) {
      expect(text).not.toContain(leak);
    }
    expect(logs.http.map((l) => l.route)).toEqual([
      'unmatched',
      'unmatched',
      'unmatched',
      '/v1/capabilities',
      '/v1/graphs/{graphId}/operations/{operation}',
    ]);
    expect(logs.http.every((l) => /^[0-9a-f]{16}$/.test(l.requestId))).toBe(true);
    expect(logs.http[3]).toMatchObject({ status: 200, credentialId: key.credentialId, method: 'GET' });

    // Another connection writes the metadata: admission closes, and the answer names no path or cause.
    const other = new Database(join(roots.home, 'service.db'), { readwrite: true, create: false });
    other.run("update principal set label = 'tampered'");
    other.close();
    const r = await req(service, { path: '/v1/capabilities', token: key.token });
    expect([r.status, r.json.error.code, r.json.error.message]).toEqual([503, 'ORK_RECOVERY_REQUIRED', 'the service is in maintenance']);
    expect(r.body).not.toContain(roots.home);
    expect(r.body).not.toContain('data_version');
    expect(storedBytes(roots)).not.toContain(secretOf(key.token));
  });
});

describe.skipIf(!SERVICE_READY)('the final authorization gate', () => {
  /** The stand-in commit transition: durably record the checked credential, and audit it. */
  function transition(service: ApiService, label: string, graphId: string, principal: { credentialId: string; actorId: string }) {
    return () =>
      service.managed.metadata.transact((db) => {
        db.query('insert into fixture_committing (label, credential_id, actor_id, graph_id) values (?, ?, ?, ?)').run(
          label,
          principal.credentialId,
          principal.actorId,
          graphId,
        );
        recordAudit(db, { action: 'graph.commit', outcome: 'succeeded', actorId: principal.actorId, credentialId: principal.credentialId, graphId });
        return label;
      });
  }
  const committing = (service: ApiService) =>
    service.managed.metadata.read((db) => db.query<{ label: string }, []>('select label from fixture_committing order by label').all().map((r) => r.label));

  async function setup() {
    const control = new GateControl();
    const { roots, service } = await freshService({ gateHooks: control.hooks });
    const key = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
    const g = await service.managed.enrollNewGraph();
    const principal = service.authorizer.authenticate(key.token);
    return { control, roots, service, key, graphId: g.graphId, principal };
  }

  it('revocation before the transition wins: the queued write is rejected and nothing is recorded', async () => {
    const { control, roots, service, graphId, principal } = await setup();
    const hold = control.hold('commit', 'queued', 'w1');
    const write = service.authorizer.finalCheck(principal, graphId, 'w1', transition(service, 'w1', graphId, principal));
    await hold.reached;
    // The write is reserved/queued but has not entered the gate: revocation completes first.
    await admin(roots, 'keys.revoke', { key: 'writer' });
    hold.release();
    await expect(write).rejects.toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
    expect(committing(service)).toEqual([]);
    expect(control.log.map((e) => `${e.kind}:${e.point}`)).toEqual([
      'commit:queued',
      'revoke:queued',
      'revoke:entered',
      'commit:entered',
    ]);
  });

  it('a transition before the revocation wins: the checked write finishes and is audited, the revocation waits for the gate', async () => {
    const { control, roots, service, key, graphId, principal } = await setup();
    const listened: string[] = [];
    service.gate.onAccessLost((loss) => listened.push(JSON.stringify(loss)));
    const after = control.hold('commit', 'transitioned', 'w2');
    const write = service.authorizer.finalCheck(principal, graphId, 'w2', transition(service, 'w2', graphId, principal));
    await after.reached;
    // The transition is durable before the gate is released.
    expect(committing(service)).toEqual(['w2']);
    const revokeQueued = control.hold('revoke', 'queued');
    const revoke = admin(roots, 'keys.revoke', { key: 'writer' });
    await revokeQueued.reached;
    revokeQueued.release();
    // Still held inside the gate: the revocation has queued and cannot enter.
    let revoked = false;
    void revoke.then(() => (revoked = true));
    await new Promise((r) => setImmediate(r));
    expect(revoked).toBe(false);
    expect(control.log.filter((e) => e.kind === 'revoke').map((e) => e.point)).toEqual(['queued']);
    after.release();
    await expect(write).resolves.toBe('w2');
    await revoke;
    expect(listened).toEqual([JSON.stringify({ kind: 'credentials-revoked', credentialIds: [key.credentialId] })]);
    const order = control.log.map((e) => `${e.kind}:${e.point}`);
    expect(order.indexOf('commit:transitioned')).toBeLessThan(order.indexOf('revoke:entered'));
    expect(service.keys.audit().map((a) => [a.action, a.credential_id])).toEqual([
      ['key.issue', key.credentialId],
      ['graph.commit', key.credentialId],
      ['key.revoke', key.credentialId],
    ]);
    // A later write by the revoked key is rejected at its final check.
    await expect(
      service.authorizer.finalCheck(principal, graphId, 'w3', transition(service, 'w3', graphId, principal)),
    ).rejects.toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
    expect(committing(service)).toEqual(['w2']);
  });

  it('linearizes graph suspension and narrowing the same way', async () => {
    const { control, roots, service, graphId, principal } = await setup();
    // Suspension entered first: the write is refused.
    const hold = control.hold('commit', 'queued', 's1');
    const write = service.authorizer.finalCheck(principal, graphId, 's1', transition(service, 's1', graphId, principal));
    await hold.reached;
    await service.suspendGraph(graphId);
    hold.release();
    await expect(write).rejects.toMatchObject({ code: 'ORK_GRAPH_SUSPENDED' });

    // Narrowing (rotation to read) before the transition: the old read/write credential is gone.
    const other = await service.managed.enrollNewGraph();
    const narrowHold = control.hold('commit', 'queued', 'n1');
    const narrowed = service.authorizer.finalCheck(principal, other.graphId, 'n1', transition(service, 'n1', other.graphId, principal));
    await narrowHold.reached;
    const replacement = (await admin(roots, 'keys.rotate', { key: 'writer', tier: 'read' })) as IssuedKey;
    narrowHold.release();
    await expect(narrowed).rejects.toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
    // And the narrowed replacement cannot pass a write's final check at all.
    const readOnly = service.authorizer.authenticate(replacement.token);
    await expect(
      service.authorizer.finalCheck(readOnly, other.graphId, 'n2', transition(service, 'n2', other.graphId, readOnly)),
    ).rejects.toMatchObject({ code: 'ORK_SCOPE_DENIED' });
    expect(committing(service)).toEqual([]);
  });
});

describe('the graph list in the remote contract', () => {
  const G = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  it('accepts an empty list and validated summaries, tolerating additive keys; refuses duplicates and malformed summaries', () => {
    expect(parseGraphList({ graphs: [] })).toEqual({ graphs: [] });
    expect(parseGraphList({ graphs: [{ graphId: G, displayName: 'ork', availability: 'available' }], next: 1 })).toEqual({
      graphs: [{ graphId: G, displayName: 'ork', availability: 'available' }],
    });
    for (const bad of [null, [], {}, { graphs: {} }, { graphs: [{ graphId: G, displayName: 'ork', availability: 'unavailable' }] }]) {
      expect(() => parseGraphList(bad), JSON.stringify(bad)).toThrow();
    }
    const one = { graphId: G, displayName: 'ork', availability: 'available' };
    expect(() => parseGraphList({ graphs: [one, one] })).toThrow(/twice/);
  });
});

// ── entry boundaries, held by source ────────────────────────────────────

describe('the service-api entry stays off every other entry', () => {
  const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
  const imports = (file: string): string[] =>
    [
      ...ts
        .transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
        .outputText.matchAll(IMPORTS),
    ].map((m) => m[1]!);
  function closure(entry: string): { modules: string[]; specifiers: string[] } {
    const seen = new Map<string, string[]>();
    const queue = [resolve(SRC, entry)];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      const specs = imports(file);
      seen.set(file, specs);
      for (const s of specs) if (s.startsWith('.')) queue.push(resolve(dirname(file), s.replace(/\.js$/, '.ts')));
    }
    return { modules: [...seen.keys()].map((f) => relative(SRC, f)), specifiers: [...seen.values()].flat() };
  }

  for (const entry of ['index.ts', 'remote.ts', 'browser.ts', 'preflight.ts', 'supervised.ts', 'managedState.ts']) {
    it(`${entry} reaches no service-api module`, () => {
      expect(closure(entry).modules.filter((m) => m.startsWith('serviceApi') || m === 'serviceAdmin.ts')).toEqual([]);
    });
  }

  it('the administrator client entry carries no SQLite, FFI or server module', () => {
    const c = closure('serviceAdmin.ts');
    expect(c.modules.filter((m) => m.startsWith('serviceApi') || m.startsWith('managedState') || m.startsWith('supervised'))).toEqual([]);
    expect(c.specifiers).not.toContain('bun:ffi');
    expect(c.specifiers).not.toContain('bun:sqlite');
  });

  it('the HTTP ingress imports no administrator, filesystem, process or managed-store module', () => {
    const http = imports(join(SRC, 'serviceApi', 'http.ts'));
    expect(http.filter((s) => /adminIpc|serviceAdmin|managedState|supervised|store|child_process|node:fs|bun:ffi/.test(s))).toEqual([]);
    const code = readFileSync(join(SRC, 'serviceApi', 'http.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/Bun\.spawn|spawnSync|execFile|readFileSync|writeFileSync|\.issue\(|\.revoke\(|\.rotate\(/);
  });

  it('is a check with teeth: the service-api entry reaches bun:ffi and managed state', () => {
    const c = closure('serviceApi.ts');
    expect(c.specifiers).toContain('bun:ffi');
    expect(c.modules).toContain(join('managedState', 'service.ts'));
    expect(readdirSync(join(SRC, 'serviceApi')).sort()).toEqual(
      ['access.ts', 'adminIpc.ts', 'credentials.ts', 'gate.ts', 'http.ts', 'peer.ts', 'service.ts'].sort(),
    );
  });
});

