import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ORK_NO_UI, ORK_UNKNOWN_DELIVERY, OrkError, type NavigationForm, type NavigationOutcome } from '@ork/core';
import { flockSymbol } from '@ork/core/supervised';

/**
 * The CLI's half of local zoom for a migrated graph (ticket `01M44WRW8H`;
 * specification `01M44SZ5ZZ` §4 — "`zoom` becomes local desktop navigation" —
 * and §8): owner-only IPC to this home's open window, with no daemon and
 * nothing sent to the service.
 *
 * The window's half is `app/src-tauri/src/local_nav.rs`, and the two speak
 * through three things under the canonical Ork home:
 *
 * - **`ui-nav-v1.lock`**, which a compatible window holds exclusively for its
 *   life. This side probes it with a shared, non-blocking `flock` and lets go
 *   at once: unheld (or absent) is `ORK_NO_UI` — nothing written, nothing
 *   started. The kernel drops a dead window's lock, so a crash never reads as
 *   an open window, and a window speaking another protocol holds another file.
 * - **`ui-nav-v1/requests/`**, where one request is left: the navigation ID,
 *   the service, graph and node IDs, the form and the time — never a path.
 * - **`ui-nav-v1/answers/`**, where the window leaves the page's answer under
 *   the navigation ID: `navigated`, `refused` or `invalid`, with a reason.
 *
 * Five seconds, as the daemon's exchange always allowed. Then the request is
 * withdrawn by unlinking it, which races the window's rename into `taken/`:
 * a withdrawal that wins means the window never saw it (still `ORK_NO_UI`,
 * nothing moved); one that loses means it was delivered and nobody answered,
 * which is `ORK_UNKNOWN_DELIVERY` — the move may well have happened.
 *
 * There is no write, process or ATC operation anywhere in this exchange, and
 * no path travels in it: the window opens the graph by identity, through the
 * device's own profile for that service.
 */

export const LOCAL_NAV_PROTOCOL = 1;
export const NAV_LOCK = 'ui-nav-v1.lock';
export const NAV_DIR = 'ui-nav-v1';
export const LOCAL_NAV_DEADLINE_MS = 5_000;
const POLL_MS = 25;

/** `sys/file.h`. */
const LOCK_SH = 1;
const LOCK_NB = 4;

export interface LocalNavigationRequest {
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

export interface LocalNavDeps {
  /** Wait, injected so a suite spends no milliseconds. */
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  /** The navigation ID, injected so a suite can name it. */
  navigationId?: () => string;
}

const ownUid = (): number | null => process.getuid?.() ?? null;

/** The home as the window names it: resolved, because the window resolves it before it claims. */
export function canonicalHome(home: string): string | null {
  try {
    return realpathSync(home);
  } catch {
    return null;
  }
}

function noUi(home: string, why: string, details: Record<string, unknown> = {}): OrkError {
  return Object.assign(
    new OrkError(
      `no compatible ork window is open for this home (${home}): ${why}. ` +
        'nothing was started — no window, no local service — and nothing was sent to the service; open the app first',
      ORK_NO_UI,
    ),
    { details: { home, ...details } },
  );
}

/** Owner-only, this user's, and not a symlink: what every file and directory here must be. */
function privateEntry(path: string, kind: 'file' | 'dir'): boolean {
  try {
    const stat = lstatSync(path);
    const uid = ownUid();
    const right = kind === 'dir' ? stat.isDirectory() : stat.isFile();
    return right && (uid === null || stat.uid === uid) && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * Whether a compatible window holds this home's local navigation lock.
 *
 * A shared lock taken and dropped in one breath: it can never stop the window
 * from holding its own, and a window that is starting at that instant waits
 * out one system call. Not owned by this user, or not a plain file, is no
 * window this CLI will talk to.
 */
export function windowHolds(home: string): boolean {
  const path = join(home, NAV_LOCK);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    const uid = ownUid();
    if (!stat.isFile() || (uid !== null && stat.uid !== uid) || (stat.mode & 0o077) !== 0) return false;
    // Taken means nobody holds it: no window. Closing the descriptor lets go.
    return flockSymbol()(fd, LOCK_SH | LOCK_NB) !== 0;
  } finally {
    closeSync(fd);
  }
}

function readAnswer(path: string, navigation: string): LocalNavigationAnswer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  let text = '';
  try {
    const stat = fstatSync(fd);
    const uid = ownUid();
    if (!stat.isFile() || (uid !== null && stat.uid !== uid) || (stat.mode & 0o077) !== 0 || stat.size > 4096) return null;
    text = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  try {
    unlinkSync(path);
  } catch {
    // Read once is enough; a leftover answer names a navigation nobody reuses.
  }
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (value.v !== LOCAL_NAV_PROTOCOL || value.navigation !== navigation) return null;
  if (value.outcome !== 'navigated' && value.outcome !== 'refused' && value.outcome !== 'invalid') return null;
  return { navigation, outcome: value.outcome, reason: typeof value.reason === 'string' ? value.reason : null };
}

/**
 * Refuse unless a compatible window holds this home's local navigation, and
 * answer the home as the window names it. Reads nothing beyond the lock, and
 * starts nothing: this is the whole of the no-window case.
 */
export function requireWindow(homePath: string): string {
  const home = canonicalHome(homePath);
  if (home === null) throw noUi(homePath, 'the home does not exist');
  if (!windowHolds(home)) throw noUi(home, 'no window holds local navigation for it');
  return home;
}

/**
 * Hand one navigation to this home's window and wait for its answer.
 *
 * Throws `ORK_NO_UI` when no compatible window holds the home — before
 * anything is written — or when the window never took the request and it was
 * withdrawn; throws `ORK_UNKNOWN_DELIVERY` when it took it and did not answer
 * in time. Resolves with the window's own answer otherwise, refusals
 * included: what a refusal means is the caller's to say.
 */
export async function sendLocalNavigation(
  homePath: string,
  request: LocalNavigationRequest,
  deps: LocalNavDeps = {},
): Promise<LocalNavigationAnswer> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = deps.deadlineMs ?? LOCAL_NAV_DEADLINE_MS;
  const home = requireWindow(homePath);
  const dir = join(home, NAV_DIR);
  for (const sub of ['', 'requests', 'answers']) {
    if (!privateEntry(join(dir, sub), 'dir')) {
      throw noUi(home, `${join(dir, sub)} is not a private directory of this user, so nothing was left there`);
    }
  }
  const navigation = (deps.navigationId ?? randomUUID)();
  const name = `${String(Date.now()).padStart(13, '0')}-${process.pid}-${navigation}.json`;
  const requestPath = join(dir, 'requests', name);
  const temp = join(dir, 'requests', `.${name}.tmp`);
  const body = {
    v: LOCAL_NAV_PROTOCOL,
    navigation,
    serviceId: request.serviceId,
    graphId: request.graphId,
    nodeId: request.nodeId,
    form: request.form,
    issuedAt: Date.now(),
  };
  // `wx`: a name nobody else made. Renamed into place, so the window never reads half of it.
  writeFileSync(temp, `${JSON.stringify(body)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temp, requestPath);
  const answerPath = join(dir, 'answers', `${navigation}.json`);
  for (let waited = 0; ; waited += POLL_MS) {
    const answer = readAnswer(answerPath, navigation);
    if (answer !== null) return answer;
    if (waited >= deadline) break;
    await sleep(POLL_MS);
  }
  try {
    unlinkSync(requestPath);
    // The withdrawal won: the window never took it, so nothing moved.
    throw noUi(home, `the window did not take the navigation within ${Math.round(deadline / 1000)}s, so it was withdrawn and nothing navigated`, {
      navigation,
      withdrawn: true,
    });
  } catch (err) {
    if (err instanceof OrkError) throw err;
  }
  // Taken, and maybe answered at the last moment.
  const late = readAnswer(answerPath, navigation);
  if (late !== null) return late;
  throw Object.assign(
    new OrkError(
      `the ork window took this navigation and did not answer within ${Math.round(deadline / 1000)}s. ` +
        'it may well have navigated — look at the window rather than sending it again',
      ORK_UNKNOWN_DELIVERY,
    ),
    { details: { home, navigation } },
  );
}
