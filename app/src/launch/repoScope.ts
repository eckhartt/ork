/**
 * Which repo this window has open, as something a store key can be built from
 * synchronously.
 *
 * Web storage is per origin, and this app is one origin however many repos are
 * open in it — so a key that does not name its repo is a key two repos take
 * turns overwriting (decision `01M11DYFC3`, requirements). `sessionStorage`
 * survives the navigation `reload_root` does on every repo switch, which is
 * the case in one window; `localStorage` would be shared across windows too.
 *
 * A module value rather than context, because the readers are lazy `useState`
 * initializers: they run once, at mount, and the answer has to be there
 * already. It is — `LaunchGate` sets it the moment the chassis says `running`,
 * and the graph mounts only for `running`, so by the time anything under the
 * gate reads this the repo is known.
 *
 * Null outside the chassis (browser dev against a manual daemon) and on the
 * welcome page: one repo, one document, nothing to keep apart.
 */

let open: string | null = null;

export function setCurrentRepo(path: string | null): void {
  open = path;
}

export function currentRepo(): string | null {
  return open;
}

/**
 * `base`, scoped to the repo it belongs to.
 *
 * The bare key when there is no repo: the welcome page has no per-repo state
 * to keep, and browser dev has one repo, so a suffix there would only be a
 * suffix.
 */
export function repoScopedKey(base: string, repo: string | null): string {
  return repo === null ? base : `${base}:${repo}`;
}
