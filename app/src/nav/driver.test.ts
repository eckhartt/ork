import { describe, expect, it } from 'vitest';
import type { NavigationForm, ServerEvent } from '@ork/core/types';
import { PresenceStore } from '../canvas/presence.js';
import { createNavigationRuntime } from './driver.js';
import { FollowStore } from './follow.js';
import type { NavPorts, NavResult, NavTarget } from './navigate.js';

/**
 * The driver: what turns up on the event stream, and what the window does
 * about it.
 *
 * The performer is injected here, so what is being asserted is *whether and
 * with what* a navigation was asked for — the rules of decision 8 — rather
 * than the tab and repository work, which `navigate.test.ts` drives against a
 * real store.
 */

const REG = 'reg-alpha';
const NODE = '01DRIVENODEAAAAAAAAAAAAAAA';

/** A hand-cranked timer, so the 300ms window costs nothing. */
function clock() {
  const pending: { run: () => void; at: number }[] = [];
  let now = 0;
  return {
    schedule: (run: () => void, ms: number) => {
      const entry = { run, at: now + ms };
      pending.push(entry);
      return () => {
        const at = pending.indexOf(entry);
        if (at !== -1) pending.splice(at, 1);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const entry of pending.splice(0).sort((a, b) => a.at - b.at)) {
        if (entry.at <= now) entry.run();
        else pending.push(entry);
      }
    },
  };
}

function driven(over: { perform?: (ports: NavPorts, target: NavTarget) => Promise<NavResult> } = {}) {
  const time = clock();
  const asked: NavTarget[] = [];
  const answers: { navigation: string; outcome: string; reason: string | null }[] = [];
  const follow = new FollowStore();
  const presence = new PresenceStore();
  const runtime = createNavigationRuntime({
    ports: {} as NavPorts,
    answer: (result) => answers.push(result),
    presence,
    follow,
    windowMs: 50,
    schedule: time.schedule,
    perform:
      over.perform ??
      ((_ports, target) => {
        asked.push(target);
        return Promise.resolve({ outcome: 'navigated', reason: null } satisfies NavResult);
      }),
  });
  return { time, asked, answers, follow, presence, runtime };
}

const attach = (node: string, generation = 1, sequence = 1): ServerEvent => ({
  type: 'attach',
  registration: REG,
  checkout: '/tmp/alpha',
  node,
  generation,
  sequence,
});

const presenceEvent = (
  atc: 'connected' | 'lost' | 'never',
  generation = 1,
  sequence = 1,
): ServerEvent => ({ type: 'presence', atc, tethers: [], generation, sequence });

const navigate = (form: NavigationForm, navigation = 'nav-1'): ServerEvent => ({
  type: 'navigate',
  navigation,
  registration: REG,
  checkout: '/tmp/alpha',
  id: NODE,
  form,
});

/** Let the runtime's promise chain settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('attachments become follows', () => {
  it('debounces a burst into one follow, on the anchored-tab rule', async () => {
    const { time, asked, runtime } = driven();
    runtime.handle(attach('N1', 1, 1));
    runtime.handle(attach('N2', 1, 2));
    runtime.handle(attach('N3', 1, 3));
    time.advance(50);
    await settle();
    expect(asked).toEqual([
      { registration: REG, checkout: '/tmp/alpha', node: 'N3', form: 'new-tab' },
    ]);
  });

  it('does nothing at all with Follow off', async () => {
    const { time, asked, follow, runtime } = driven();
    follow.set(false);
    runtime.handle(attach('N1'));
    time.advance(50);
    await settle();
    expect(asked).toEqual([]);
  });

  it('cancels a pending follow the moment Follow is switched off', async () => {
    const { time, asked, follow, runtime } = driven();
    runtime.handle(attach('N1'));
    expect(runtime.debounce.waiting).toBe(true);
    follow.set(false);
    time.advance(50);
    await settle();
    expect(asked).toEqual([]);
  });

  it('cancels a pending follow when the listener disconnects', async () => {
    // An attachment reported by a connection that has gone is not one anybody
    // can still vouch for.
    const { time, asked, runtime } = driven();
    runtime.handle(attach('N1', 1, 1));
    runtime.handle(presenceEvent('lost', 1, 2));
    time.advance(50);
    await settle();
    expect(asked).toEqual([]);
  });

  it('cancels a pending follow when atc reconnects under it', async () => {
    const { time, asked, runtime } = driven();
    runtime.handle(presenceEvent('connected', 1, 1));
    runtime.handle(attach('N1', 1, 2));
    // A new listener generation: atc went away and came back, and nothing in
    // the new connection restates the attachment that was pending.
    runtime.handle(presenceEvent('connected', 2, 1));
    time.advance(50);
    await settle();
    expect(asked).toEqual([]);
  });

  it('synthesizes nothing from a reconnect snapshot or from Follow going on', async () => {
    const { time, asked, follow, runtime } = driven();
    follow.set(false);
    runtime.handle(presenceEvent('connected', 1, 1));
    runtime.handle(presenceEvent('connected', 2, 1));
    follow.set(true);
    time.advance(50);
    await settle();
    expect(asked).toEqual([]);
  });

  it('follows normally again after the pending one was cancelled', async () => {
    const { time, asked, runtime } = driven();
    runtime.handle(attach('N1', 1, 1));
    runtime.handle(presenceEvent('connected', 2, 1));
    time.advance(50);
    runtime.handle(attach('N2', 2, 2));
    time.advance(50);
    await settle();
    expect(asked.map((target) => target.node)).toEqual(['N2']);
  });
});

describe('navigation commands are answered', () => {
  it('performs the command and answers with its navigation ID', async () => {
    const { asked, answers, runtime } = driven();
    runtime.handle(navigate('plain', 'nav-7'));
    await settle();
    expect(asked).toEqual([
      { registration: REG, checkout: '/tmp/alpha', node: NODE, form: 'plain' },
    ]);
    expect(answers).toEqual([{ navigation: 'nav-7', outcome: 'navigated', reason: null }]);
  });

  it('passes a refusal back verbatim rather than swallowing it', async () => {
    const { answers, runtime } = driven({
      perform: () => Promise.resolve({ outcome: 'refused', reason: 'that repository is unavailable' }),
    });
    runtime.handle(navigate('plain'));
    await settle();
    expect(answers).toEqual([
      { navigation: 'nav-1', outcome: 'refused', reason: 'that repository is unavailable' },
    ]);
  });

  it('carries the form the command named', async () => {
    const { asked, runtime } = driven();
    runtime.handle(navigate('new-tab'));
    await settle();
    expect(asked[0]?.form).toBe('new-tab');
  });

  it('is independent of Follow', async () => {
    // "Explicit zoom … is independent of Follow" (decision 8): the toggle
    // stops atc moving this window, not the reader's own agent.
    const { asked, follow, runtime } = driven();
    follow.set(false);
    runtime.handle(navigate('plain'));
    await settle();
    expect(asked).toHaveLength(1);
  });

  it('cancels a pending older follow, and lets later attachments follow', async () => {
    const { time, asked, runtime } = driven();
    runtime.handle(attach('N1', 1, 1));
    runtime.handle(navigate('plain'));
    time.advance(50);
    await settle();
    expect(asked.map((target) => target.node)).toEqual([NODE]);

    runtime.handle(attach('N2', 1, 2));
    time.advance(50);
    await settle();
    expect(asked.map((target) => target.node)).toEqual([NODE, 'N2']);
  });

  it('runs navigations one at a time, in arrival order', async () => {
    // Two at once would race over the selected repository: each reads the open
    // list, decides where it is going, and moves.
    const order: string[] = [];
    let release: (() => void) | null = null;
    const { answers, runtime } = driven({
      perform: (_ports, target) => {
        order.push(`start ${target.node}`);
        if (release === null) {
          return new Promise<NavResult>((resolve) => {
            release = () => {
              order.push('finish first');
              resolve({ outcome: 'navigated', reason: null });
            };
          });
        }
        order.push(`ran ${target.node}`);
        return Promise.resolve({ outcome: 'navigated', reason: null });
      },
    });
    runtime.handle(navigate('plain', 'nav-a'));
    await settle();
    runtime.handle({ ...navigate('plain', 'nav-b'), id: 'OTHER' } as ServerEvent);
    await settle();
    expect(order).toEqual([`start ${NODE}`]);
    release!();
    await settle();
    expect(order).toEqual([`start ${NODE}`, 'finish first', 'start OTHER', 'ran OTHER']);
    expect(answers.map((answer) => answer.navigation)).toEqual(['nav-a', 'nav-b']);
  });

  it('keeps answering after one navigation threw', async () => {
    let first = true;
    const { answers, runtime } = driven({
      perform: () => {
        if (first) {
          first = false;
          return Promise.reject(new Error('boom'));
        }
        return Promise.resolve({ outcome: 'navigated', reason: null } satisfies NavResult);
      },
    });
    runtime.handle(navigate('plain', 'nav-a'));
    await settle();
    runtime.handle(navigate('plain', 'nav-b'));
    await settle();
    expect(answers.map((answer) => answer.navigation)).toEqual(['nav-b']);
  });
});

describe('the fleet picture goes to the presence store', () => {
  it('applies presence and counts attachments against the same sequence', () => {
    const { presence, runtime } = driven();
    runtime.handle(presenceEvent('connected', 1, 1));
    runtime.handle(attach('N1', 1, 2));
    expect(presence.awaitingRefresh).toBe(false);
    runtime.handle(attach('N2', 1, 5));
    expect(presence.awaitingRefresh).toBe(true);
  });

  it('stops watching the toggle when it is disposed', () => {
    const { follow, runtime } = driven();
    runtime.handle(attach('N1'));
    runtime.dispose();
    follow.set(false);
    // The watcher is gone, so the pending follow was not cancelled by it.
    expect(runtime.debounce.waiting).toBe(true);
  });
});
