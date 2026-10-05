import { readdirSync, readFileSync, statSync } from 'node:fs';

/**
 * Naming who holds a lock, from `/proc` (survivor ruling `01M433BGE8`, §5).
 *
 * When a lock is held and its owner is gone, the question an operator has is
 * *who*: a crashed service's Git child still writing, a maintenance process a
 * runner adopted, something that escaped. `/proc/locks` cannot answer it — for
 * `flock` it names the process that *acquired* the lock, which is the dead
 * service — so this does what `fuser` does: read this user's
 * `/proc/<pid>/fd/*` links and match the lock file's device and inode.
 *
 * Every process that cannot be inspected is counted and reported, never
 * dropped: "held by an uninspectable process" is an answer, and silently
 * reporting nobody would read as "free".
 *
 * The readers are injected so the parse, the identity and the uninspectable
 * case are deterministic under test; the default reads the real `/proc`.
 */

/** The fields of `/proc/<pid>/stat` reports use. */
export interface ProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  /** Field 22: clock ticks since boot at which the process started. */
  startTicks: string;
}

/**
 * Parse one `/proc/<pid>/stat`, or null. Numeric fields are read **after the
 * last `)`** so a `comm` holding spaces or parentheses cannot shift them
 * (process-identity ruling `01M433BFZV`, §1). The Rust runner's parser is the
 * same rule (`service_host.rs`, `parse_proc_stat`).
 */
export function parseProcStat(text: string): ProcStat | null {
  const open = text.indexOf(' (');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  if (!Number.isInteger(pid)) return null;
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const state = rest[0];
  const ppid = Number(rest[1]);
  const startTicks = rest[22 - 3];
  if (state === undefined || !Number.isInteger(ppid) || startTicks === undefined || !/^\d+$/.test(startTicks)) {
    return null;
  }
  return { pid, comm: text.slice(open + 2, close), state, ppid, startTicks };
}

/** `linux:<boot_id>:<pid namespace inode>:<start ticks>` (`01M433BFZV`, §2). */
export function linuxIdentity(bootId: string, pidNamespace: string, startTicks: string): string {
  return `linux:${bootId.trim()}:${pidNamespace}:${startTicks}`;
}

/** One process holding the lock file. */
export interface LockHolder {
  pid: number;
  /** The process's own name, made single-line; null when it could not be read. */
  comm: string | null;
  /** Process identity, or null with the holder still named by PID. */
  identity: string | null;
  /** The descriptor numbers in that process naming the lock file. */
  fds: number[];
}

/** Who holds a lock file, as far as this user can see. */
export interface HolderScan {
  holders: LockHolder[];
  /**
   * Processes whose descriptors could not be read — another user's under
   * `/proc` permissions, `hidepid`, or one that refused inspection. They may
   * or may not hold it; they are counted rather than omitted.
   */
  uninspectable: number;
  /** False when `/proc` itself could not be listed: nothing is known. */
  available: boolean;
}

/** What the scan reads. Each throws as the real filesystem would. */
export interface ProcReader {
  pids(): number[];
  /** `[fd, dev, ino]` for every descriptor of a process. Throws EACCES/EPERM if unreadable. */
  descriptors(pid: number): Array<[number, bigint, bigint]>;
  stat(pid: number): string;
  bootId(): string;
  pidNamespace(): string;
}

export const realProc: ProcReader = {
  pids: () =>
    readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map(Number),
  descriptors: (pid) => {
    const found: Array<[number, bigint, bigint]> = [];
    for (const name of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const stats = statSync(`/proc/${pid}/fd/${name}`, { bigint: true });
        found.push([Number(name), stats.dev, stats.ino]);
      } catch {
        // Closed between the listing and the stat: not a holder now.
      }
    }
    return found;
  },
  stat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
  bootId: () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'),
  pidNamespace: () => String(statSync('/proc/self/ns/pid', { bigint: true }).ino),
};

/**
 * Every process other than `exclude` holding a descriptor on the file
 * `dev`/`ino` names.
 *
 * A process that exits mid-scan simply is not a holder. One whose descriptor
 * directory refuses this user is uninspectable. Zombies hold nothing (their
 * descriptors closed at exit) and are skipped.
 */
export function scanHolders(
  target: { dev: bigint; ino: bigint },
  options: { exclude?: readonly number[]; proc?: ProcReader } = {},
): HolderScan {
  const proc = options.proc ?? realProc;
  const exclude = new Set(options.exclude ?? []);
  let pids: number[];
  try {
    pids = proc.pids();
  } catch {
    return { holders: [], uninspectable: 0, available: false };
  }
  let boot: string | null = null;
  let namespace: string | null = null;
  try {
    boot = proc.bootId();
    namespace = proc.pidNamespace();
  } catch {
    boot = null;
  }
  const holders: LockHolder[] = [];
  let uninspectable = 0;
  for (const pid of pids) {
    if (exclude.has(pid)) continue;
    let fds: number[];
    try {
      fds = proc
        .descriptors(pid)
        .filter(([, dev, ino]) => dev === target.dev && ino === target.ino)
        .map(([fd]) => fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      uninspectable += 1;
      continue;
    }
    if (fds.length === 0) continue;
    let stat: ProcStat | null = null;
    try {
      stat = parseProcStat(proc.stat(pid));
    } catch {
      stat = null;
    }
    if (stat?.state === 'Z') continue;
    holders.push({
      pid,
      comm: stat === null ? null : stat.comm.replace(/[\x00-\x1f\x7f]/g, '?'),
      identity:
        stat === null || boot === null || namespace === null
          ? null
          : linuxIdentity(boot, namespace, stat.startTicks),
      fds,
    });
  }
  return { holders, uninspectable, available: true };
}

/** A one-line account of a scan, for a refusal message. */
export function describeHolders(scan: HolderScan): string {
  if (!scan.available) return 'held by a process this host cannot inspect (/proc is unavailable)';
  const named = scan.holders.map(
    (h) => `PID ${h.pid} (${h.comm ?? 'unreadable name'}, identity ${h.identity ?? 'unavailable'})`,
  );
  if (named.length === 0) return 'held by an uninspectable process';
  const tail = scan.uninspectable > 0 ? `, and ${scan.uninspectable} uninspectable process(es) not ruled out` : '';
  return `held by ${named.join(', ')}${tail}`;
}
