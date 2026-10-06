import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import { PresenceStore } from '../canvas/presence.js';
import { remoteKey } from '../remote/keys.js';
import { createNavigationRuntime } from './driver.js';
import { FollowStore } from './follow.js';
import { LEGACY_WINDOW_REFUSAL, localTarget, readLocalNavigation, type LocalNavigation, type LocalNavigationAnswer } from './localNav.js';
import type { NavPorts, NavResult, NavTarget } from './navigate.js';

/**
 * Local zoom as the page sees it (ticket `01M44WRW8H`; specification
 * `01M44SZ5ZZ` §4, §8 and §12): what the chassis hands over, how the window
 * performs it, and what the whole exchange can never carry.
 */

const SVC = 'svc_0123456789abcdef';
const G = '01J00000000000000000000001';
const NODE = '01DRIVENODEAAAAAAAAAAAAAAA';
const NAV = '0b5e0c1e-6f6a-4e43-9a51-6f0d0f2b7c11';
const request: LocalNavigation = { navigation: NAV, serviceId: SVC, graphId: G, nodeId: NODE, form: 'plain' };

const SRC_TAURI = join(import.meta.dirname, '..', '..', 'src-tauri', 'src');
/** Rust source without its comments: what the code does, not what it says about it. */
const code = (file: string) =>
  readFileSync(join(SRC_TAURI, file), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .split('#[cfg(test)]')[0]!;

describe('the local navigation event', () => {
  it('is identities and a form, exactly — the chassis struct, field for field', () => {
    expect(readLocalNavigation({ ...request })).toEqual(request);
    const struct = /pub struct Navigation \{([^}]*)\}/.exec(code('local_nav.rs'))![1]!;
    const fields = [...struct.matchAll(/pub (\w+):/g)].map((m) => m[1]!.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
    expect(fields.sort()).toEqual(Object.keys(request).sort());
  });

  it('takes nothing extra and nothing malformed — a path or a command is no navigation', () => {
    for (const bad of [
      { ...request, checkout: '/tmp/elsewhere' },
      { ...request, path: '/tmp/elsewhere' },
      { ...request, command: 'rm' },
      { ...request, form: 'follow' },
      { ...request, nodeId: '' },
      null,
      'navigate',
    ]) {
      expect(readLocalNavigation(bad)).toBeNull();
    }
  });

  it('becomes a navigation by the graph key, with no checkout at all', () => {
    expect(localTarget(request)).toEqual({ registration: remoteKey({ serviceId: SVC, graphId: G }), checkout: '', node: NODE, form: 'plain' });
  });
});

describe('the runtime performs a local zoom like any explicit zoom', () => {
  function driven(observation: boolean) {
    const asked: NavTarget[] = [];
    const answers: LocalNavigationAnswer[] = [];
    const presence = new PresenceStore();
    const follow = new FollowStore();
    let outcome: NavResult = { outcome: 'navigated', reason: null };
    const runtime = createNavigationRuntime({
      ports: {} as NavPorts,
      answer: () => {
        throw new Error('a local zoom is never answered to a daemon');
      },
      presence,
      follow,
      windowMs: 10,
      schedule: (run, ms) => {
        const t = setTimeout(run, ms);
        return () => clearTimeout(t);
      },
      perform: (_ports, target) => {
        asked.push(target);
        return Promise.resolve(outcome);
      },
      observation,
    });
    return { runtime, asked, answers, presence, setOutcome: (o: NavResult) => (outcome = o) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('answers by its navigation ID with the window\'s own outcome', async () => {
    const d = driven(false);
    d.runtime.local(request, (a) => d.answers.push(a));
    d.setOutcome({ outcome: 'invalid', reason: 'that graph does not hold it' });
    d.runtime.local({ ...request, form: 'new-tab' }, (a) => d.answers.push(a));
    await settle();
    expect(d.asked.map((t) => t.form)).toEqual(['plain', 'new-tab']);
    expect(d.asked.every((t) => t.checkout === '')).toBe(true);
    expect(d.answers).toEqual([
      { navigation: NAV, outcome: 'invalid', reason: 'that graph does not hold it' },
      { navigation: NAV, outcome: 'invalid', reason: 'that graph does not hold it' },
    ]);
  });

  it('on a window on migrated graphs, presence and attachment never move it or paint liveness', async () => {
    const d = driven(false);
    const attach: ServerEvent = { type: 'attach', registration: 'r', checkout: '/tmp/a', node: NODE, generation: 1, sequence: 1 };
    const presence: ServerEvent = { type: 'presence', atc: 'connected', tethers: [], generation: 1, sequence: 1 } as ServerEvent;
    d.runtime.handle(presence);
    d.runtime.handle(attach);
    await settle();
    expect(d.asked).toEqual([]);
    expect(d.presence.atc).toBe('never');
  });

  it('the local-service window still observes, as before', async () => {
    const d = driven(true);
    d.runtime.handle({ type: 'attach', registration: 'r', checkout: '/tmp/a', node: NODE, generation: 1, sequence: 1 });
    await settle();
    expect(d.asked).toHaveLength(1);
  });

  it('a legacy window refuses a migrated graph, saying where it opens', () => {
    expect(LEGACY_WINDOW_REFUSAL).toContain('ork remote desktop direct');
  });
});

describe('the exchange can carry no write, process or ATC operation', () => {
  it('the chassis modules start, signal and write nothing beyond their own answer files', () => {
    for (const file of ['local_nav.rs', 'native_actions.rs']) {
      const text = code(file);
      for (const banned of ['Command::new', 'process::Command', 'libc::kill', '.kill(', 'signal', 'remote_graph::', 'tether', 'setBody', '"write"']) {
        expect(text, `${file} names ${banned}`).not.toContain(banned);
      }
    }
    // The one bridge request native actions may make is the routing read.
    expect(code('native_actions.rs')).toContain('"op": "route"');
    expect(code('native_actions.rs').match(/"op":/g)).toHaveLength(1);
  });

  it('the page module talks to nothing but its event and its answer command', () => {
    const text = readFileSync(join(import.meta.dirname, 'localNav.ts'), 'utf8');
    for (const banned of ['invoke(', 'rpc', 'bridge', 'remote_graph', 'tether', 'terminal']) {
      expect(text, `localNav.ts names ${banned}`).not.toContain(banned);
    }
  });
});
