import type { NavigationForm, NavigationOutcome } from '@ork/core/types';
import { remoteKey } from '../remote/keys.js';
import type { NavTarget } from './navigate.js';

/**
 * Local zoom, as the page receives it (ticket `01M44WRW8H`; specification
 * `01M44SZ5ZZ` §4 and §8).
 *
 * `ork zoom` for a migrated graph reaches this window over owner-only local
 * IPC (`src-tauri/src/local_nav.rs`), never through a daemon. The chassis
 * takes the request, checks it and hands the page this event: a navigation ID
 * and the service, graph and node IDs, plus the form. It carries no path and
 * no checkout — the graph is found, or opened, by identity alone — and the
 * page's whole reply is one of the three outcomes, sent back with
 * `local_navigation_answer`. There is no write, process or ATC operation in
 * either direction.
 */

/** The chassis event one local navigation arrives on. */
export const LOCAL_NAV_EVENT = 'ork:local-navigate';

/** The chassis command the page answers one with. */
export const LOCAL_NAV_ANSWER = 'local_navigation_answer';

export interface LocalNavigation {
  navigation: string;
  serviceId: string;
  graphId: string;
  nodeId: string;
  form: NavigationForm;
}

export interface LocalNavigationAnswer {
  navigation: string;
  outcome: NavigationOutcome;
  reason: string | null;
}

/** What a legacy window answers: it shows the local service's graphs, never a migrated one. */
export const LEGACY_WINDOW_REFUSAL =
  'this window uses the local service, and a migrated graph opens only in a window on remote profiles ' +
  '(`ork remote desktop direct`, then reopen the app)';

/**
 * The event, read defensively: the chassis already checked it, and the page
 * still takes nothing it did not expect. Anything off is null — answered by
 * nobody, which the CLI reports as an unknown delivery.
 */
export function readLocalNavigation(payload: unknown): LocalNavigation | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const keys = Object.keys(p).sort().join(',');
  if (keys !== 'form,graphId,navigation,nodeId,serviceId') return null;
  for (const key of ['navigation', 'serviceId', 'graphId', 'nodeId'] as const) {
    if (typeof p[key] !== 'string' || p[key] === '') return null;
  }
  if (p.form !== 'plain' && p.form !== 'new-tab') return null;
  return p as unknown as LocalNavigation;
}

/**
 * The navigation the window performs: the graph by its window key, the node,
 * the form — and an empty checkout, because a local zoom never names one.
 * `navigateTo` opens a graph it does not have through the connection's
 * `openGraph`, by identity.
 */
export function localTarget(request: LocalNavigation): NavTarget {
  return {
    registration: remoteKey({ serviceId: request.serviceId, graphId: request.graphId }),
    checkout: '',
    node: request.nodeId,
    form: request.form,
  };
}
