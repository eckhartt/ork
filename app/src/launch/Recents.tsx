import { useCallback, useEffect, useState } from 'react';
import {
  clampSelection,
  isRecent,
  moveSelection,
  openable,
  recentsIntent,
  spawnsWorkspace,
  type RecentRepo,
} from './recentRepos.js';
import { hasChassis } from '../data/chassis.js';

/**
 * The recents area of the welcome page: the list the chassis is holding, and
 * the three things the user can do to it — open one, open the preselected one
 * with Return, drop one whose path is gone.
 *
 * The chassis owns the file. Nothing here writes it: `recent_repos` reads,
 * `remove_recent` edits and answers with what is left, and an open is an
 * ordinary `open_repo` whose outcome arrives back through the launch state
 * like any other — or an `open_repo_in_new_window`, which is the same open in
 * a workspace of its own (decision `01M11DYFC3`, rule 5).
 */

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

/** What the chassis is holding. Outside a chassis there is no list to have, and
 *  a chassis that cannot answer leaves the welcome page saying so quietly
 *  rather than reporting a failure the user can do nothing about. */
async function readRecents(): Promise<RecentRepo[]> {
  if (!hasChassis()) return [];
  try {
    return await call<RecentRepo[]>('recent_repos');
  } catch {
    return [];
  }
}

/**
 * Keys the list answers for, unless something else on the page has the focus:
 * a control the user tabbed to answers its own Return, and this list must not
 * fire as well.
 */
function focusedElsewhere(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (element === null) return false;
  if (element.isContentEditable) return true;
  return ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'A'].includes(element.tagName);
}

export interface Recents {
  repos: RecentRepo[];
  /** Which row Return acts on. `NO_SELECTION` while the list is empty. */
  selected: number;
  select: (index: number) => void;
  /** Open the row. `spawn` is the modified click, the right click and
   *  Shift+Return: a workspace of its own rather than this window's repo
   *  replaced. */
  open: (index: number, spawn?: boolean) => void;
  remove: (path: string) => void;
}

export function useRecents(): Recents {
  const [repos, setRepos] = useState<RecentRepo[]>([]);
  const [selected, setSelected] = useState(0);
  const index = clampSelection(repos.length, selected);

  useEffect(() => {
    let disposed = false;
    void readRecents().then((list) => {
      if (!disposed) setRepos(list);
    });
    return () => {
      disposed = true;
    };
  }, []);

  const open = useCallback(
    (at: number, spawn = false) => {
      const entry = openable(repos, at);
      if (entry === null) return;
      // An open that the chassis refuses because another is in flight reports
      // itself through the launch state; there is nothing to say here. Nor for
      // a spawn: the window that opens is the whole report, and a repo already
      // open comes forward instead of opening twice.
      const command = spawn ? 'open_repo_in_new_window' : 'open_repo';
      void call(command, { path: entry.path }).catch(() => {});
    },
    [repos],
  );

  const remove = useCallback((path: string) => {
    void call<RecentRepo[]>('remove_recent', { path })
      .then(setRepos)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Shift is read rather than refused: Shift+Return is the keyboard's
      // half of "spawn", the way Shift-click is the pointer's.
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const intent = recentsIntent(event.key);
      if (intent === null || focusedElsewhere(event.target)) return;
      event.preventDefault();
      if (intent === 'open') open(index, spawnsWorkspace(event));
      else setSelected(moveSelection(repos.length, index, intent === 'next' ? 1 : -1));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [index, open, repos.length]);

  return { repos, selected: index, select: setSelected, open, remove };
}

/**
 * The error zone's way out of a repo that will not open, beside the Try again
 * that asks for it once more. Drawn only for a path the list is actually
 * holding: the failure the welcome page is reporting may be a repo opened from
 * anywhere, and offering to remove one that was never on the list would be an
 * offer that does nothing.
 */
export function RemoveFromRecents({
  repos,
  path,
  onRemove,
}: {
  repos: readonly RecentRepo[];
  path: string;
  onRemove: (path: string) => void;
}) {
  if (!isRecent(repos, path)) return null;
  return (
    <button
      type="button"
      onClick={() => onRemove(path)}
      className="rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-200"
    >
      Remove from recents
    </button>
  );
}

/** The list itself, drawn — props only, so what a list of repos looks like can
 *  be rendered without a chassis. */
export function RecentsList({
  repos,
  selected,
  onOpen,
  onRemove,
}: {
  repos: readonly RecentRepo[];
  selected: number;
  onOpen: (index: number, spawn?: boolean) => void;
  onRemove: (path: string) => void;
}) {
  if (repos.length === 0) {
    return (
      <p className="px-3 py-4 text-xs text-ink-400">
        No repos here yet. The ones you open will be listed here.
      </p>
    );
  }
  return (
    <>
      <ul className="py-1">
        {repos.map((repo, index) => (
          <li key={repo.path} className="flex items-center gap-1 px-1.5">
            <button
              type="button"
              disabled={repo.missing}
              aria-current={index === selected ? 'true' : undefined}
              onClick={(event) => onOpen(index, spawnsWorkspace(event))}
              // The right-click half of rule 5. No menu to put over one item,
              // so the item IS the menu: a context click on a repo opens it in
              // a window of its own.
              onContextMenu={(event) => {
                event.preventDefault();
                onOpen(index, true);
              }}
              title={
                repo.missing
                  ? `${repo.path} is not there any more`
                  : `Last opened ${repo.lastOpened} — ⌘-click for a new window`
              }
              className={`flex min-w-0 flex-1 items-baseline gap-2 rounded px-1.5 py-1 text-left ${
                index === selected ? 'bg-ink-850' : ''
              }`}
            >
              <span className={`shrink-0 text-xs ${repo.missing ? 'text-ink-600' : 'text-ink-50'}`}>
                {repo.name}
              </span>
              <span className="truncate font-mono text-[11px] text-ink-600">{repo.path}</span>
            </button>
            {repo.missing && (
              <>
                <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.09em] text-ink-600">
                  gone
                </span>
                <button
                  type="button"
                  onClick={() => onRemove(repo.path)}
                  className="shrink-0 rounded border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-200"
                >
                  Remove
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      <p className="border-t border-ink-800 px-3 py-1.5 text-[11px] text-ink-600">
        Return opens the highlighted repo; ↑ and ↓ choose another. ⌘-click or
        Shift+Return opens one in a new window.
      </p>
    </>
  );
}
