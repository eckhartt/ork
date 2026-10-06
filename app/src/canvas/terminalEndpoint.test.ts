import { describe, expect, it } from 'vitest';
import { remoteKey } from '../remote/keys.js';
import type { OpenRepo, ReposState } from '../repos/repos.js';
import { ORK_NATIVE_UNAVAILABLE, terminalAsk, terminalTrouble } from './terminalEndpoint.js';

/**
 * Which shell the pane asks for (`01M44WRW8H`): the local-service window
 * exactly as before; a window on migrated graphs by the graph on screen and
 * only the checkout this device associated with it — never a window key,
 * never a path from anywhere else.
 */

const SVC = 'svc_0123456789abcdef';
const G = '01J00000000000000000000001';
const KEY = remoteKey({ serviceId: SVC, graphId: G });

const entry = (over: Partial<OpenRepo>): OpenRepo => ({
  key: KEY,
  registration: KEY,
  path: '/work/plans',
  name: 'plans',
  state: 'ready',
  reason: null,
  code: null,
  count: null,
  closeError: null,
  ...over,
});

const repos = (...open: OpenRepo[]): ReposState => ({ open, selected: open[0]?.key ?? null });

describe('the terminal ask', () => {
  it('is unchanged on the local-service window', () => {
    expect(terminalAsk({ repo: { path: '/work/ork' }, repos: repos() }, 'tmux')).toEqual({
      command: 'terminal_endpoint',
      args: { selected: '/work/ork', shell: 'tmux' },
    });
  });

  it('names the graph and its associated checkout on a window on migrated graphs', () => {
    expect(terminalAsk({ direct: true, repo: { path: '/work/plans' }, repos: repos(entry({})) }, 'plain')).toEqual({
      command: 'direct_terminal_endpoint',
      args: { graph: { serviceId: SVC, graphId: G }, checkout: '/work/plans', shell: 'plain' },
    });
  });

  it('a graph opened by identity has no checkout to name, and the window key is never one', () => {
    const ask = terminalAsk({ direct: true, repo: { path: KEY }, repos: repos(entry({ path: KEY })) }, 'plain');
    expect(ask.args).toEqual({ graph: { serviceId: SVC, graphId: G }, checkout: null, shell: 'plain' });
  });

  it('a refused checkout entry names no graph, so its path is never offered as one', () => {
    const refused = entry({ key: 'path:/tmp/unassociated', registration: null, path: '/tmp/unassociated', state: 'unavailable' });
    expect(terminalAsk({ direct: true, repo: { path: '/tmp/unassociated' }, repos: repos(refused) }, 'plain').args).toEqual({
      graph: null,
      checkout: null,
      shell: 'plain',
    });
  });

  it('reads the chassis refusal as an explicit unavailable result', () => {
    expect(terminalTrouble({ code: ORK_NATIVE_UNAVAILABLE, message: 'no local checkout is associated' })).toEqual({
      unavailable: true,
      message: 'no local checkout is associated',
    });
    expect(terminalTrouble({ code: 'ORK_TERMINAL', message: 'no pty' })).toEqual({ unavailable: false, message: 'no pty' });
    expect(terminalTrouble(new Error('broken'))).toEqual({ unavailable: false, message: 'broken' });
  });
});
