import { currentRepo, repoScopedKey } from '../launch/repoScope.js';

/**
 * Which sections of a body the reader has folded shut, remembered per node.
 *
 * Web storage, not the daemon: a fold is a per-viewer reading convenience
 * like a scroll position, not a fact about the graph, and it must cost nothing
 * to lose. The key is repository-scoped the way every other per-origin key
 * is (`repoScope.ts`), so two repositories with matching node ids do not
 * share folds.
 *
 * Every read and write is guarded: storage can be absent (a test, a headless
 * boot) or throw (a private window, quota), and the reader renders the same
 * either way — everything open.
 */

export type FoldStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const PREFIX = 'ork:reader:folds';

export function foldsKey(nodeId: string, repo: string | null = currentRepo()): string {
  return repoScopedKey(`${PREFIX}:${nodeId}`, repo);
}

function defaultStore(): FoldStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readFolds(key: string | null, store: FoldStore | null = defaultStore()): Set<string> {
  if (key === null || store === null) return new Set();
  try {
    const raw = store.getItem(key);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

export function writeFolds(
  key: string | null,
  folds: ReadonlySet<string>,
  store: FoldStore | null = defaultStore(),
): void {
  if (key === null || store === null) return;
  try {
    if (folds.size === 0) store.removeItem(key);
    else store.setItem(key, JSON.stringify([...folds]));
  } catch {
    // Storage refused: the folds live on in this render and are gone next time.
  }
}
