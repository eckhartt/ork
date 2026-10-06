import type { GraphRef } from '@ork/core/types';

/**
 * How a window names a migrated graph: `remote:<serviceId>/<graphId>`.
 *
 * Service and graph identity together, and nothing else — never a path, a
 * title or a profile — so two graphs with identical node IDs, or the same
 * graph ID on another service, are always different keys. Every per-graph
 * store in the window (drafts, tabs, views, the open list) keys on this.
 */

export function remoteKey(ref: { serviceId: string; graphId: string }): string {
  return `remote:${ref.serviceId}/${ref.graphId}`;
}

export function isRemoteKey(key: string | null | undefined): key is string {
  return typeof key === 'string' && key.startsWith('remote:');
}

/** The graph a window key names, or null for a key that is not a remote one. */
export function refOfKey(key: string): GraphRef | null {
  if (!isRemoteKey(key)) return null;
  const rest = key.slice('remote:'.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { serviceId: rest.slice(0, slash), graphId: rest.slice(slash + 1) };
}
