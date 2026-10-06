import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPERATIONS, type OperationName } from '@ork/core/remote';
import { REMOTE_COMMANDS } from '../src/remoteCommands.js';

/**
 * The command/operation matrix for migrated graphs (ticket `01M44WRK8P`).
 *
 * The behaviour — every routed command against the real managed service,
 * with no daemon — is `packages/api/test/remoteCliWorkflows.test.ts`. What a
 * behavioural run cannot show is the absence of a fallback, so these read
 * the matrix and the sources: a remote command names only catalogue graph
 * operations, never the deferred `context`, never an administrator or
 * execution name; and the remote command code imports nothing that reaches
 * the daemon, a socket or a store.
 */

const SRC = join(import.meta.dirname, '..', 'src');

describe('the remote command matrix', () => {
  it('maps every routed command to catalogue operations only, and context to none', () => {
    const named = new Set<string>();
    for (const [command, routing] of Object.entries(REMOTE_COMMANDS)) {
      if (routing.kind !== 'operation') continue;
      expect(routing.operations.length, command).toBeGreaterThan(0);
      for (const op of routing.operations) {
        expect(Object.keys(OPERATIONS), `${command} → ${op}`).toContain(op);
        named.add(op);
      }
    }
    expect(named.has('context' as OperationName)).toBe(false);
    for (const deferred of ['tether', 'untether', 'tethers']) expect(REMOTE_COMMANDS[deferred]?.kind).toBe('unsupported');
    for (const local of ['init', 'daemon start', 'ui-credentials']) expect(REMOTE_COMMANDS[local]?.kind).toBe('refused');
    expect(REMOTE_COMMANDS.admin?.kind).toBe('local');
    // Local zoom (`01M44WRW8H`): the service resolves the ref and nothing else;
    // the navigation is local IPC to this home's window.
    expect(REMOTE_COMMANDS.zoom).toMatchObject({ kind: 'operation', operations: ['resolve'] });
  });

  it('covers every graph write in the served catalogue with a command', () => {
    const writes = (Object.keys(OPERATIONS) as OperationName[]).filter((name) => OPERATIONS[name].tier === 'write');
    const sent = new Set(Object.values(REMOTE_COMMANDS).flatMap((r) => (r.kind === 'operation' ? r.operations : [])));
    // writeLayout is the desktop's graph-owned layout artifact; the CLI has no layout command to carry it.
    expect(writes.filter((name) => !sent.has(name))).toEqual(['writeLayout']);
  });

  it('the remote command code reaches no daemon, socket or store', async () => {
    for (const file of ['remote.ts', 'remoteCommands.ts', 'drafts.ts', 'localNav.ts']) {
      const text = await readFile(join(SRC, file), 'utf8');
      for (const banned of ['socket-client', "'./open.js'", 'OrkStore', 'connectHomeService', 'service-admin', 'adminRequest']) {
        expect(text, `${file} names ${banned}`).not.toContain(banned);
      }
      expect(text, `${file} opens a local client`).not.toMatch(/\bopenClient\b/);
    }
  });
});
