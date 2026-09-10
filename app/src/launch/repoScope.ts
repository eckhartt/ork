/**
 * Which repository this window has *selected*, as something a store key can be
 * built from synchronously.
 *
 * It is the **registration** — the daemon's own identity for a repository at a
 * verified filesystem incarnation — and not the path. Two checkouts of one
 * repository (a linked worktree and its main checkout) are one registration and
 * must share one set of tabs and drafts; two independent clones with matching
 * node IDs are two registrations and must share none, "so that matching node
 * IDs do not alias drafts or tethers" (specification `01M21RJYQP`, decision 3).
 *
 * Web storage is per origin, and this app is one origin however many
 * repositories are open in it — so a key that does not name its registration is
 * a key two repositories take turns overwriting.
 *
 * A module value rather than context, because the readers are lazy `useState`
 * initializers and module-scope stores: they run once, at mount, and the answer
 * has to be there already. It is — the connection writes it synchronously
 * whenever the selection moves, before the render that mounts anything for the
 * new selection.
 *
 * Null with nothing selected — the welcome page — and in browser dev before a
 * repository has been opened.
 */

let open: string | null = null;

export function setCurrentRepo(registration: string | null): void {
  open = registration;
}

export function currentRepo(): string | null {
  return open;
}

/**
 * `base`, scoped to the registration it belongs to.
 *
 * The bare key when there is none: the welcome page has no per-repository
 * state to keep, so a suffix there would only be a suffix.
 */
export function repoScopedKey(base: string, repo: string | null): string {
  return repo === null ? base : `${base}:${repo}`;
}
