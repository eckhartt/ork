/**
 * The two opens the welcome page can ask for that are not a row of the recents
 * list: the native folder picker behind Choose…, and Try again on a repository
 * whose open failed.
 *
 * Both end in the chassis's `open_repo`, and both are split from the page the
 * way `createGraph` is next door — what a button does is then pinnable without
 * a chassis. Nothing here reports anything: an open is drawn by the launch
 * state from the moment the chassis takes it, and the same dialog hangs off
 * File > Open Repo… for the same reason — the picker belongs to the chassis,
 * not to the page.
 *
 * There is no open-in-a-new-window verb any more. One window per canonical Ork
 * home (specification `01M21RJYQP`, decision 7), so every open is this one.
 */

/** The chassis, as much of it as this module asks for. */
export type ChassisInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Ask the chassis to open `path`.
 *
 * A chassis that will not *start* the open — another one in flight, a quit
 * going out — rejects with its own words, and there is nowhere on this page to
 * put them: the failure zone is showing the last open's, and the next
 * transition replaces whatever is there. So the refusal is dropped and the
 * launch state goes on telling the story.
 */
export async function openRepo(path: string, invoke: ChassisInvoke): Promise<void> {
  try {
    await invoke('open_repo', { path });
  } catch {
    // See above: the launch state is the report.
  }
}

/**
 * Show the chassis's folder picker and open what was chosen, answering the
 * path or null.
 *
 * Null is a cancel, and a cancel changes nothing — the picker is the whole of
 * the question, so a user who closes it has said no to an open that never
 * started. A picker the chassis cannot show reads the same way, because the
 * outcome for the page is identical: nothing was chosen.
 */
export async function chooseRepo(invoke: ChassisInvoke): Promise<string | null> {
  let picked: unknown;
  try {
    picked = await invoke('pick_repo');
  } catch {
    return null;
  }
  if (typeof picked !== 'string') return null;
  await openRepo(picked, invoke);
  return picked;
}

/** The chassis's own invoke, imported on use the way the offer imports its. */
export async function chassisInvoke(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}
