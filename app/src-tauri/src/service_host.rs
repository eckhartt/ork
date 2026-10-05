//! The native service host: election, and the vocabulary around it.
//!
//! One Ork home, one service. The first graph command or desktop launch runs
//! this executable; it canonicalizes the home, makes it owner-only, and takes
//! a nonblocking kernel advisory `flock` on `<home>/service.lock`. Exactly one
//! starter wins that lock. The winner launches the daemon on the user's Bun
//! with the lock descriptor duplicated into an explicit slot, detached in its
//! own session, and then leaves. Every loser reports the elected endpoint and
//! what state it is in (specification `01M21RJYQP`, decision 2).
//!
//! Three things this host deliberately does **not** do:
//!
//! - It never holds a lock on the daemon's behalf after election. `flock` locks
//!   belong to the open file description, so the descriptor the daemon
//!   inherited *is* the lock; the host's own copy closing when it exits changes
//!   nothing (runtime ruling `01M21P31YA`, "Locks").
//! - It never takes a home over because a health reply was slow. The lock is
//!   the only ownership proof there is. An owner that holds the lock and is not
//!   answering is reported `unresponsive`, and stays owner.
//! - It registers nothing with the system's own service manager: no property
//!   list is written and no agent is installed. The service belongs to the
//!   login session that started it and ends with it, which is what the
//!   specification fixes and what the test below holds it to.
//!
//! This module is the half `cargo test` can reach without a process tree: path
//! derivation, argument parsing, the observation verdict, and the report shape.
//! The syscalls live in `src/bin/ork-service-host.rs`.
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::time::Duration;

/// The runtime endpoint, under the canonical home. Matches
/// `DAEMON_SOCKET_FILE` in `packages/core/src/service.ts`.
pub const DAEMON_SOCKET: &str = "daemon.sock";

/// The election lock. Its inode is stable and it is never unlinked in normal
/// operation: a second starter has to be able to contend for *this* file, and
/// a lock file that can be replaced underneath a holder elects two owners.
pub const SERVICE_LOCK: &str = "service.lock";

/// Service diagnostics — readable with no SQLite, no Git and no live daemon.
pub const SERVICE_FILE: &str = "service.json";

/// Where the detached daemon's stdout and stderr land once nobody holds a pipe
/// to it. Without this the daemon inherits the host's stdout, and the host
/// exits: the next line it wrote would take a SIGPIPE.
pub const DAEMON_LOG: &str = "daemon.log";

/// Ork home, and everything in it, is the user's alone.
pub const HOME_MODE: u32 = 0o700;

/// The lock, the log and the diagnostics, likewise.
pub const FILE_MODE: u32 = 0o600;

/// The descriptor slot the elected home lock is handed over in.
///
/// Explicit rather than "whatever number it happened to get": the daemon is
/// told the slot on its command line and checks it is open, so a spawn that
/// failed to pass the lock is loud instead of being a daemon that believes it
/// owns a home it never won. 0, 1 and 2 are stdio, so 3 is the first free one.
///
/// **The definition of record is `packages/core/src/descriptors.ts`**, which
/// is where the *why* is written down; these two constants are its Rust half
/// and `slots_match_the_shared_definition` below reads that file to prove they
/// still agree.
pub const HOME_LOCK_SLOT: i32 = 3;

/// And the slot the repository lock is handed over in, for a Git child that
/// runs inside a repository context. Absent for a Git invocation made before
/// any context exists — resolving which checkout a caller means, say — which
/// runs with the home lock alone.
pub const REPO_LOCK_SLOT: i32 = 4;

/// The exit status `run-git` uses when it could not start Git at all: the
/// slots it was promised were not there, or `git` itself could not be
/// executed. Distinct from every status Git produces, because "the supervised
/// runner is not working" is host loss and "Git said no" is an ordinary
/// command failure, and the daemon does different things about them.
pub const RUN_GIT_UNAVAILABLE: i32 = 125;

/// The line `run-git` writes to stderr when Git has exited and something in
/// its process group has not. Machine-readable on purpose: the daemon reads it
/// back off the child's stderr and records that this repository's lock is
/// still held by a descendant, which is the "shown to retain ownership" half
/// of the specification's "reaped or shown to retain ownership before
/// release" (specification `01M21RJYQP`, decision 3).
pub const RUN_GIT_SURVIVORS: &str = "ork-run-git: survivors=";

/// The slot of the runner's private status channel, where the caller asks for
/// one with `--status-fd`.
///
/// A pipe only the runner holds: it is marked close-on-exec before Git is
/// spawned, so neither Git nor anything Git starts can write to it, close it
/// or keep it open. That is what lets it carry the two facts the survivor
/// ruling (`01M433BGE8`, §3) separates — Git's exit status *the moment Git
/// exits*, and the end of the runner's lifetime, which on Linux is the end of
/// Git's whole subtree. Defined with the lock slots in `descriptors.ts`.
pub const RUN_GIT_STATUS_SLOT: i32 = 5;

/// What precedes the boundary nonce on stdout and stderr once Git has exited.
///
/// Git's descendants inherit Git's stdout and stderr, so Git exiting does not
/// end either stream. The runner writes this marker and a nonce of its own
/// making to both after reaping Git: every byte before it was written by Git
/// (or by a descendant while Git still lived), and the status line names the
/// same nonce so nothing that inherited the pipes can forge the boundary.
pub const RUN_GIT_BOUNDARY: &str = "ork-run-git-boundary:";

/// The Git options every supervised child runs with, ahead of the caller's
/// own arguments (`01M433BGE8`, §2): automatic maintenance runs inside the
/// command and its lock use ends with the command, instead of daemonizing out
/// of the runner's process group while holding the inherited descriptors.
pub const RUN_GIT_FORCED_OPTIONS: [&str; 4] =
    ["-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false"];

/// How long a starter — winner or loser — waits for the elected owner to
/// become ready before reporting what it observed. It never kills the owner.
pub const STARTUP_WAIT: Duration = Duration::from_secs(10);

/// How often the wait re-reads the diagnostics.
pub const POLL: Duration = Duration::from_millis(50);

/// How long a force-stop waits for the signalled process group to go before it
/// escalates from SIGTERM to SIGKILL. Force-stop is the operator's answer to a
/// service that will not answer, so the escalation is the point — but a daemon
/// that exits cleanly on SIGTERM (and this one does: it drops its listeners and
/// records its exit) should be allowed to.
pub const FORCE_GRACE: Duration = Duration::from_secs(5);

/// And how long it then waits for the SIGKILL to take effect before reporting
/// what it saw.
pub const FORCE_REAP: Duration = Duration::from_secs(5);

/// Not ready within the startup wait; carries the observed state.
pub const ORK_SERVICE_STARTING: &str = "ORK_SERVICE_STARTING";

/// The intentional-stop sequence could not be persisted. The service is
/// untouched: nothing was signalled, and admission is exactly as it was.
pub const ORK_CONTROL_STORAGE: &str = "ORK_CONTROL_STORAGE";

/// The process at the recorded PID is not the service the diagnostics describe,
/// or cannot be shown to be. Nothing is signalled.
pub const ORK_FORCE_IDENTITY: &str = "ORK_FORCE_IDENTITY";

/// There is no home directory to derive an Ork home from.
pub const ORK_NO_HOME: &str = "ORK_NO_HOME";

/// An automatic restart refused because the home was stopped on purpose after
/// the caller last looked.
///
/// The chassis passes the intentional-stop sequence it remembers to `start`,
/// and this host compares it again *under the home lock* — after winning the
/// election and before spawning anything (specification `01M21RJYQP`, decision
/// 2). The second comparison is the load-bearing one: between the chassis
/// reading the marker and the host taking the lock, a `ork daemon stop` can
/// land, and a launch that only checked beforehand would resurrect the service
/// its owner had just ended.
pub const ORK_INTENTIONAL_STOP: &str = "ORK_INTENTIONAL_STOP";

/// The host could not do its own job — lock, spawn, or filesystem.
pub const ORK_SERVICE_HOST: &str = "ORK_SERVICE_HOST";

pub fn home_socket(home: &Path) -> PathBuf {
    home.join(DAEMON_SOCKET)
}

pub fn home_lock(home: &Path) -> PathBuf {
    home.join(SERVICE_LOCK)
}

pub fn service_file(home: &Path) -> PathBuf {
    home.join(SERVICE_FILE)
}

pub fn daemon_log(home: &Path) -> PathBuf {
    home.join(DAEMON_LOG)
}

/// `ORK_HOME` wins; otherwise `~/.ork`. The same rule as the shim, the chassis
/// and `packages/core/src/service.ts`, said again here because this executable
/// runs before any of them.
pub fn home_dir(env_override: Option<String>, user_home: Option<PathBuf>) -> Option<PathBuf> {
    match env_override.filter(|path| !path.is_empty()) {
        Some(path) => Some(PathBuf::from(path)),
        None => user_home.map(|home| home.join(".ork")),
    }
}

/// The daemon entry that belongs to *this host's own* artifact set.
///
/// The host lives at `<set>/host/ork-service-host` and the daemon at
/// `<set>/daemon/main.mjs`, so the answer is two directories up and back down —
/// no PATH, no `current` symlink, no environment. A host and the daemon it
/// launches are always the same build because they are always the same
/// directory tree.
pub fn daemon_entry(exe: &Path) -> Option<PathBuf> {
    Some(artifact_set(exe)?.join("daemon").join("main.mjs"))
}

/// The artifact set this host was installed as part of: its own directory's
/// parent, `~/.ork/versions/<build id>/` or a bundle's `resources/`.
pub fn artifact_set(exe: &Path) -> Option<PathBuf> {
    exe.parent()?.parent().map(Path::to_path_buf)
}

/// What the host was asked to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    /// Elect an owner, launching the daemon if we win.
    Start {
        /// The repository the daemon opens. One repository per daemon until
        /// repositories open through the shared daemon (`01M21W82GR`).
        repo: Option<String>,
        /// The Bun to run the daemon on. The CLI passes the interpreter it is
        /// itself running on, which is by construction one that satisfies the
        /// runtime preflight.
        bun: Option<String>,
        /// The daemon entry, for a development tree whose layout is not the
        /// packaged one. Defaults to `daemon_entry` beside this executable.
        daemon: Option<String>,
        /// A shorter startup wait. A test seam: production keeps the
        /// specification's ten seconds, and a suite that only wants to observe
        /// a start that will never come should not pay them.
        wait: Option<Duration>,
        /// The intentional-stop sequence the caller last saw, where it has
        /// seen one.
        ///
        /// Compared again under the home lock: a recorded sequence past this
        /// one means somebody stopped the service on purpose since the caller
        /// looked, and nothing is spawned. Absent means "I have never seen a
        /// marker", which never refuses — a fresh launch may start normally.
        stop_sequence: Option<i64>,
    },
    /// Report the home's service without starting anything.
    Status,
    /// End the elected owner without asking it: record the intentional-stop
    /// sequence, verify the target by PID and kernel start time, and signal
    /// its process group (specification `01M21RJYQP`, decision 2).
    ///
    /// Separately named, and deliberately so: this is not "stop" with a flag.
    /// Graceful stop is a request the service accepts and answers over the
    /// socket; this is the operator ending a process that may not be able to
    /// answer anything, and the two must not be reachable by a typo.
    ForceStop {
        /// How long to wait after SIGTERM before escalating to SIGKILL. A test
        /// seam like `--wait-ms`; production keeps `FORCE_GRACE`.
        grace: Option<Duration>,
        /// Who is asking, recorded in the marker.
        by: Option<String>,
    },
    /// Print the kernel's own start time for a PID.
    ///
    /// The one thing the daemon cannot ask for itself: reading `kinfo_proc`
    /// means a `sysctl` with a C struct on the other end, and the runtime has
    /// no such call without a foreign-function binding of its own. So the
    /// elected daemon asks this host once, at election, and records the answer
    /// in its diagnostics — which means the value force-stop compares against
    /// and the value recorded were produced by the same code reading the same
    /// kernel field, and cannot drift in format or in meaning.
    ProcStart { pid: i32 },
    /// Run one Git child with the caller's lock descriptors still open.
    ///
    /// This is the whole of the fence (specification `01M21RJYQP`, decision
    /// 2). The daemon spawns this executable for every Git process a
    /// repository context produces, handing down the home lock in
    /// `HOME_LOCK_SLOT` and, where a context owns one, the repository lock in
    /// `REPO_LOCK_SLOT`. This process clears `FD_CLOEXEC` on both and runs
    /// Git, so Git holds duplicates of the same open file descriptions the
    /// daemon holds — and a `flock` belongs to the open file description. Kill
    /// the daemon, kill this runner: the locks stay held until Git exits, and
    /// no second writer can be admitted in the meantime.
    ///
    /// The three things it must never do, said again because they are the
    /// failure modes this design exists to avoid: it does not reopen the lock
    /// path and assume it is the same lock, it uses no process-scoped `fcntl`
    /// lock, and it issues no explicit unlock — there is no unlock anywhere in
    /// this file, because another writer may hold a duplicate.
    RunGit {
        /// The working directory Git runs in. The daemon always names it.
        cwd: String,
        /// The slot the home lock arrived in. Required: a Git child with no
        /// home lock is an unfenced writer, and running one would be worse
        /// than refusing.
        home_lock_fd: i32,
        /// The slot the repository lock arrived in, where the caller had one.
        repo_lock_fd: Option<i32>,
        /// Git's own arguments, verbatim, from after the `--`.
        args: Vec<String>,
        /// The Git executable, by absolute path, where the caller names one.
        /// Absent, `git` is found on the PATH the caller handed this runner —
        /// the daemon's original behaviour, kept as it was.
        git: Option<String>,
        /// The slot of the private status channel, where the caller wants one
        /// (`RUN_GIT_STATUS_SLOT`). Absent, the runner reports as it always
        /// has: survivors on stderr, and nothing until it exits.
        status_fd: Option<i32>,
    },
}

/// A validated `run-git`: where to run, which slots must be open, what to run.
///
/// Pure, so `cargo test` can hold the argument and slot rules without a
/// process tree. Everything after this is syscalls.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunGitPlan {
    pub cwd: String,
    /// Every descriptor slot that must be open and must survive the exec, in
    /// the order they were named. Home first, repository second where present.
    pub slots: Vec<i32>,
    pub args: Vec<String>,
    /// The Git executable: an absolute path, or `git` from the caller's PATH.
    pub git: String,
    /// The status channel's slot, where there is one. Not in `slots`: it is
    /// the one descriptor that must *not* survive the exec into Git.
    pub status_fd: Option<i32>,
}

/// Check a `run-git` before anything is spawned.
///
/// Refusals rather than defaults, throughout. A missing slot number, a slot
/// that collides with stdio, two locks named on one slot, or no Git arguments
/// at all are each a caller that has got the invocation wrong, and running
/// something anyway would produce a Git child that is not fenced by the thing
/// the caller believes fences it.
pub fn run_git_plan(command: &Command) -> Result<RunGitPlan, String> {
    let Command::RunGit { cwd, home_lock_fd, repo_lock_fd, args, git, status_fd } = command else {
        return Err("not a run-git".into());
    };
    if cwd.is_empty() {
        return Err("run-git wants --cwd: the directory git runs in".into());
    }
    if args.is_empty() {
        return Err("run-git wants git arguments after --".into());
    }
    let mut slots = vec![*home_lock_fd];
    if let Some(repo) = repo_lock_fd {
        slots.push(*repo);
    }
    for slot in &slots {
        if *slot < 3 {
            return Err(format!(
                "descriptor slot {slot} is stdio: the lock slots start at 3 (see                  packages/core/src/descriptors.ts)"
            ));
        }
    }
    if slots.len() == 2 && slots[0] == slots[1] {
        return Err(format!(
            "the home and repository locks were both named on slot {} — they are two different              open file descriptions and cannot share one",
            slots[0]
        ));
    }
    if let Some(status) = status_fd {
        if *status < 3 || slots.contains(status) {
            return Err(format!(
                "status slot {status} is stdio or a lock slot: the status channel is a descriptor \
                 of its own, and it must not be one the git child inherits"
            ));
        }
    }
    let git = match git {
        None => "git".to_string(),
        Some(path) if Path::new(path).is_absolute() => path.clone(),
        Some(path) => {
            return Err(format!(
                "--git wants an absolute path, got {path}: a git named relative to anything \
                 is a git chosen by whoever controls that thing"
            ))
        }
    };
    Ok(RunGitPlan { cwd: cwd.clone(), slots, args: args.clone(), git, status_fd: *status_fd })
}

/// Argument parsing, kept pure. Unknown flags are refused rather than ignored:
/// this executable is spawned by other programs, and a silently dropped flag is
/// a silently different launch.
pub fn parse_args(args: &[String]) -> Result<Command, String> {
    let mut rest = args.iter();
    let verb = rest.next().map(String::as_str);
    let mut repo = None;
    let mut bun = None;
    let mut daemon = None;
    let mut wait = None;
    let mut stop_sequence = None;
    let want = |name: &str, it: &mut std::slice::Iter<'_, String>| -> Result<String, String> {
        it.next().cloned().ok_or_else(|| format!("{name} wants a value"))
    };
    match verb {
        Some("start") => {
            while let Some(flag) = rest.next() {
                match flag.as_str() {
                    "--repo" => repo = Some(want("--repo", &mut rest)?),
                    "--bun" => bun = Some(want("--bun", &mut rest)?),
                    "--daemon" => daemon = Some(want("--daemon", &mut rest)?),
                    "--wait-ms" => {
                        let raw = want("--wait-ms", &mut rest)?;
                        let ms: u64 =
                            raw.parse().map_err(|_| format!("--wait-ms wants a number, got {raw}"))?;
                        wait = Some(Duration::from_millis(ms));
                    }
                    "--stop-sequence" => {
                        let raw = want("--stop-sequence", &mut rest)?;
                        stop_sequence = Some(raw.parse::<i64>().map_err(|_| {
                            format!("--stop-sequence wants a number, got {raw}")
                        })?);
                    }
                    other => return Err(format!("unknown option {other}")),
                }
            }
            Ok(Command::Start { repo, bun, daemon, wait, stop_sequence })
        }
        Some("status") => match rest.next() {
            None => Ok(Command::Status),
            Some(other) => Err(format!("unknown option {other}")),
        },
        Some("force-stop") => {
            let mut grace = None;
            let mut by = None;
            while let Some(flag) = rest.next() {
                match flag.as_str() {
                    "--grace-ms" => {
                        let raw = want("--grace-ms", &mut rest)?;
                        let ms: u64 = raw
                            .parse()
                            .map_err(|_| format!("--grace-ms wants a number, got {raw}"))?;
                        grace = Some(Duration::from_millis(ms));
                    }
                    "--by" => by = Some(want("--by", &mut rest)?),
                    other => return Err(format!("unknown option {other}")),
                }
            }
            Ok(Command::ForceStop { grace, by })
        }
        Some("proc-start") => {
            let mut pid = None;
            while let Some(flag) = rest.next() {
                match flag.as_str() {
                    "--pid" => {
                        let raw = want("--pid", &mut rest)?;
                        pid = Some(
                            raw.parse::<i32>()
                                .map_err(|_| format!("--pid wants a number, got {raw}"))?,
                        );
                    }
                    other => return Err(format!("unknown option {other}")),
                }
            }
            pid.map(|pid| Command::ProcStart { pid }).ok_or_else(|| "proc-start wants --pid".into())
        }
        // Everything after `--` is Git's, verbatim: a `--repo` or a `--bun`
        // in a commit message is Git's argument and not this host's, and the
        // separator is what makes that unambiguous rather than merely
        // unlikely.
        Some("run-git") => {
            let mut cwd = None;
            let mut home_lock_fd = None;
            let mut repo_lock_fd = None;
            let mut git = None;
            let mut status_fd = None;
            let mut git_args: Vec<String> = Vec::new();
            let mut separated = false;
            while let Some(flag) = rest.next() {
                if separated {
                    git_args.push(flag.clone());
                    continue;
                }
                match flag.as_str() {
                    "--" => separated = true,
                    "--cwd" => cwd = Some(want("--cwd", &mut rest)?),
                    "--home-lock-fd" => {
                        let raw = want("--home-lock-fd", &mut rest)?;
                        home_lock_fd = Some(
                            raw.parse::<i32>()
                                .map_err(|_| format!("--home-lock-fd wants a number, got {raw}"))?,
                        );
                    }
                    "--repo-lock-fd" => {
                        let raw = want("--repo-lock-fd", &mut rest)?;
                        repo_lock_fd = Some(
                            raw.parse::<i32>()
                                .map_err(|_| format!("--repo-lock-fd wants a number, got {raw}"))?,
                        );
                    }
                    "--git" => git = Some(want("--git", &mut rest)?),
                    "--status-fd" => {
                        let raw = want("--status-fd", &mut rest)?;
                        status_fd = Some(
                            raw.parse::<i32>()
                                .map_err(|_| format!("--status-fd wants a number, got {raw}"))?,
                        );
                    }
                    other => return Err(format!("unknown option {other}")),
                }
            }
            if !separated {
                return Err("run-git wants -- before git's own arguments".into());
            }
            let home_lock_fd = home_lock_fd.ok_or_else(|| {
                "run-git wants --home-lock-fd: a git child with no home lock is an unfenced writer"
                    .to_string()
            })?;
            Ok(Command::RunGit {
                cwd: cwd.unwrap_or_default(),
                home_lock_fd,
                repo_lock_fd,
                args: git_args,
                git,
                status_fd,
            })
        }
        Some(other) => Err(format!("unknown command {other}")),
        None => Err("usage: ork-service-host start [--repo DIR] [--bun BIN] [--daemon JS] \
                     [--stop-sequence N] \
                     | status | force-stop [--grace-ms N] [--by WHO] | proc-start --pid N \
                     | run-git --cwd DIR --home-lock-fd N [--repo-lock-fd N] [--git ABS] \
                     [--status-fd N] -- GIT ARGS"
            .into()),
    }
}

/// The kernel's start time for a process, as both sides of the identity check
/// spell it: `SECONDS.MICROSECONDS`, with the microseconds zero-padded so the
/// string compares exactly the way the numbers do.
pub fn format_start_time(sec: i64, usec: i32) -> String {
    format!("{sec}.{usec:06}")
}

/// Is this a start time at all? A `kinfo_proc` read from the wrong offset — the
/// one real risk in reading a C struct by hand — produces a number nowhere near
/// the present, and a value that is not plausibly a process start time must be
/// reported as unavailable rather than recorded as an identity.
///
/// The window is deliberately loose: anything from 2001 to a minute in the
/// future. It is not a clock check, it is a "did we read a timeval at all"
/// check.
pub fn plausible_start(sec: i64, now_sec: i64) -> bool {
    sec > 1_000_000_000 && sec <= now_sec + 60
}

/// The `service.json` document, as this host reads it. Permissive on purpose:
/// diagnostics written by a later build must still be *readable* by this one,
/// because reading them is how a mismatch gets diagnosed at all.
#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDoc {
    #[serde(default, deserialize_with = "text")]
    pub state: String,
    #[serde(default)]
    pub pid: i32,
    #[serde(default, deserialize_with = "text")]
    pub started_at: String,
    /// The kernel's start time for `pid`, recorded at election. With the PID it
    /// is the service's identity, and it is what force-stop checks before it
    /// signals anything.
    #[serde(default, deserialize_with = "text")]
    pub start_time: String,
    /// The service epoch: fresh on every start.
    #[serde(default, deserialize_with = "text")]
    pub epoch: String,
    #[serde(default, deserialize_with = "text")]
    pub home: String,
    #[serde(default, deserialize_with = "text")]
    pub build: String,
    #[serde(default, deserialize_with = "text")]
    pub socket: String,
    #[serde(default)]
    pub repo: Option<String>,
    /// The intentional-stop sequence, where one has ever been recorded.
    #[serde(default)]
    pub stop: Option<StopDoc>,
}

/// A string field that may be absent **or null**.
///
/// `#[serde(default)]` covers absent and nothing else, so a `null` — which the
/// daemon writes for a start time it could not read — would fail the whole
/// document and leave this host unable to say anything at all about the home.
/// A diagnostics reader that refuses the document over one null field is a
/// diagnostics reader that is useless exactly when it is needed.
fn text<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    use serde::Deserialize;
    Ok(Option::<String>::deserialize(de)?.unwrap_or_default())
}

/// The durable intentional-stop marker, as this host reads and writes it.
/// Permissive like the rest: a `kind` a later build introduced still parses,
/// because the sequence is what a reader acts on.
#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopDoc {
    #[serde(default)]
    pub sequence: i64,
    #[serde(default, deserialize_with = "text")]
    pub kind: String,
    #[serde(default, deserialize_with = "text")]
    pub at: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub by: Option<String>,
}

/// The document to write for a new stop marker, preserving everything already
/// in the file.
///
/// It patches a `serde_json::Value` rather than round-tripping `ServiceDoc`,
/// and that is the point: this host is not the author of `service.json` and
/// must not silently drop a field a newer daemon wrote. The only key it
/// changes is `stop` — plus `state`, when the caller says the service is over.
///
/// The sequence is one past whatever is recorded, so a marker only ever counts
/// up, which is what makes "has it changed since I last looked?" answerable by
/// a reader that holds nothing but a number.
pub fn stop_patch(
    existing: Option<&serde_json::Value>,
    home: &Path,
    kind: &str,
    at: &str,
    by: Option<&str>,
) -> serde_json::Value {
    let mut doc = match existing {
        Some(serde_json::Value::Object(map)) => serde_json::Value::Object(map.clone()),
        // No readable document: write the least that is still a valid one, so
        // the marker has somewhere to live. A home whose diagnostics are
        // unreadable is exactly where a marker matters most.
        _ => serde_json::json!({
            "ork": "service",
            "version": 1,
            "state": "stopped",
            "pid": 0,
            "startedAt": "",
            "startTime": serde_json::Value::Null,
            "epoch": "",
            "home": home.display().to_string(),
            "build": "",
            "socket": "",
            "repo": serde_json::Value::Null,
            "pending": { "operations": 0, "commits": 0 },
        }),
    };
    let previous = doc
        .get("stop")
        .and_then(|stop| stop.get("sequence"))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let map = doc.as_object_mut().expect("built as an object");
    map.insert(
        "stop".into(),
        serde_json::json!({
            "sequence": previous + 1,
            "kind": kind,
            "at": at,
            "reason": serde_json::Value::Null,
            "by": by.unwrap_or("ork-service-host"),
        }),
    );
    doc
}

/// Does what was observed suppress an automatic restart?
///
/// The rule the chassis follows before it brings a service back on its own
/// (specification `01M21RJYQP`, decision 2): an existing UI remembers the
/// intentional-stop sequence it last saw and stays disconnected once it
/// changes, *including if the notification was lost* — which is the whole
/// reason the comparison is against a durable number rather than against an
/// event.
///
/// `readable` false suppresses too, and deliberately: a marker nobody can read
/// is not evidence that no stop happened, and restarting on that basis is how
/// a UI resurrects the service its owner deliberately ended.
///
/// A service that is *ready* suppresses nothing, whatever its marker says.
/// There is nothing to restart in that case — the window joins what is already
/// running — and a stop recorded in some earlier epoch is history, not a
/// standing refusal.
///
/// A `startup-failure` marker on a service that is not ready suppresses on its
/// own, without waiting for the sequence to move again. That is what bounds
/// the retry sequence: a service that fails on every start records a fresh
/// marker on every start, and a rule that only noticed the *second* failure
/// would let the window try twice before it stopped. The specification asks
/// for a sequence that "never loops against a service that fails on every
/// start", and this is where that is decided.
///
/// A first look at an ordinary stop marker adopts whatever is recorded rather
/// than suppressing on it. A window opened long after some earlier stop is not
/// a window that has to refuse anything; what it must notice is a change from
/// here on.
pub fn suppresses(
    remembered: Option<i64>,
    observed: Option<i64>,
    readable: bool,
    kind: Option<&str>,
    state: &str,
) -> bool {
    if !readable {
        return true;
    }
    if state == "ready" {
        return false;
    }
    if kind == Some(STARTUP_FAILURE) {
        return true;
    }
    match (remembered, observed) {
        (_, None) => false,
        (None, Some(_)) => false,
        (Some(known), Some(now)) => now > known,
    }
}

/// The marker kind a service records when it could not finish starting. The
/// daemon writes it (`serve.ts`); the chassis treats it exactly like an
/// intentional stop, and shows its reason.
pub const STARTUP_FAILURE: &str = "startup-failure";

/// An ISO 8601 instant, in UTC, from milliseconds since the epoch.
///
/// Written out by hand because the marker this host records has to read the
/// same way as the one the daemon records, and pulling a date library into the
/// chassis for one timestamp a service writes twice in its life is not a
/// trade worth making. The calendar arithmetic is Howard Hinnant's
/// `civil_from_days`, which is exact for every date this will ever see.
pub fn iso8601(epoch_ms: i64) -> String {
    let (mut days, mut rem_ms) = (epoch_ms.div_euclid(86_400_000), epoch_ms.rem_euclid(86_400_000));
    // div_euclid already floors, so `rem_ms` is never negative; the split is
    // written this way so a pre-epoch instant (a clock set wrong) still
    // produces a valid document rather than a panic.
    if rem_ms < 0 {
        rem_ms += 86_400_000;
        days -= 1;
    }
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let (hour, minute, second, milli) = (
        rem_ms / 3_600_000,
        (rem_ms / 60_000) % 60,
        (rem_ms / 1000) % 60,
        rem_ms % 1000,
    );
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

/// Now, in milliseconds since the epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0)
}

/// What force-stop may do about what it observed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ForceTarget {
    /// Nobody holds the home: there is nothing to stop, and nothing to record.
    Nothing,
    /// Signal this process group.
    Signal(i32),
    /// The recorded target cannot be shown to be the process now wearing its
    /// PID. Refuse, and say exactly which half failed.
    Refuse(String),
}

/// The identity check, as a pure function of what was read and what the kernel
/// says right now.
///
/// PID *and* process start time, because a PID alone is reused: the number in
/// the diagnostics may by now name a shell, a build, or somebody else's
/// service, and signalling a process group on that evidence is how a
/// diagnostic tool becomes a hazard. The start time comes from the kernel on
/// both sides — recorded at election through this same executable — so the
/// comparison is exact rather than approximate.
pub fn force_target(
    lock_free: bool,
    doc: Option<&ServiceDoc>,
    kernel_start: Option<&str>,
) -> ForceTarget {
    if lock_free {
        return ForceTarget::Nothing;
    }
    let Some(doc) = doc else {
        return ForceTarget::Refuse(
            "the home lock is held but there are no readable diagnostics: this host cannot \
             identify the owner, and will not signal a process it cannot name"
                .into(),
        );
    };
    if doc.pid <= 0 {
        return ForceTarget::Refuse(
            "the diagnostics record no PID: there is nothing here to verify a target against".into(),
        );
    }
    if doc.start_time.is_empty() {
        return ForceTarget::Refuse(format!(
            "the diagnostics record PID {} with no process start time, so a reused PID cannot be \
             ruled out — end the process explicitly if it is the one you mean",
            doc.pid
        ));
    }
    match kernel_start {
        None => ForceTarget::Refuse(format!(
            "PID {} is not a live process the kernel can describe: the service it belonged to has \
             already gone",
            doc.pid
        )),
        Some(now) if now == doc.start_time => ForceTarget::Signal(doc.pid),
        Some(now) => ForceTarget::Refuse(format!(
            "PID {} started at {now}, and the diagnostics record {}: the number has been reused \
             and this is not the ork service — nothing was signalled",
            doc.pid, doc.start_time
        )),
    }
}

/// What the host can see about a home, before it decides what to say.
#[derive(Clone, Debug)]
pub struct Observation {
    /// Nothing holds the home lock.
    pub lock_free: bool,
    /// The diagnostics, where there are any that parse.
    pub doc: Option<ServiceDoc>,
    /// The socket file exists at the path the diagnostics name.
    pub socket_present: bool,
    /// The recorded PID is a live process.
    pub pid_alive: bool,
}

/// The verdict, from what was seen.
///
/// The lock decides first and decides absolutely: a free lock means no owner,
/// whatever a leftover `service.json` claims, and a held lock means there *is*
/// an owner, whatever the socket looks like. That ordering is the rule that
/// stops a slow or wedged owner from being replaced by a second one.
pub fn verdict(seen: &Observation) -> &'static str {
    if seen.lock_free {
        return "stopped";
    }
    let Some(doc) = seen.doc.as_ref() else {
        // Locked, and nothing has announced itself yet: an owner is starting.
        return "starting";
    };
    match doc.state.as_str() {
        // A `ready` that is not backed by a live process on a bound socket is
        // an owner that is not answering. Reported, never taken over.
        "ready" if seen.socket_present && seen.pid_alive => "ready",
        "ready" => "unresponsive",
        // `stopped` under a held lock means the owner recorded its exit and
        // has not finished exiting: it is still draining out of existence.
        "stopped" | "" => "starting",
        other if seen.pid_alive => leak(other),
        _ => "unresponsive",
    }
}

/// The states a `service.json` may name, as `'static` strings. A state this
/// build has never heard of is reported as itself rather than mapped onto a
/// state it is not; the allocation is one per invocation and the process is
/// about to exit.
fn leak(state: &str) -> &'static str {
    match state {
        "starting" => "starting",
        "maintenance" => "maintenance",
        "draining" => "draining",
        "unresponsive" => "unresponsive",
        _ => "unknown",
    }
}

/// The one JSON line the host prints, for whoever spawned it.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Always `service-host`, so a reader can tell this line from the daemon's.
    pub ork: &'static str,
    /// Did *this* invocation win the election and launch the daemon?
    pub elected: bool,
    pub state: String,
    pub home: String,
    /// The endpoint to join, when there is one to join.
    pub socket: Option<String>,
    pub pid: Option<i32>,
    pub started_at: Option<String>,
    /// The kernel's start time for `pid`, as recorded in the diagnostics.
    pub start_time: Option<String>,
    /// The service epoch, which a control-v1 stop has to name.
    pub epoch: Option<String>,
    pub build: Option<String>,
    pub repo: Option<String>,
    /// The intentional-stop sequence recorded for this home, where there is
    /// one. What an already-open UI remembers and refuses to restart across.
    pub stop_sequence: Option<i64>,
    pub stop_kind: Option<String>,
    pub stop_at: Option<String>,
    pub stop_reason: Option<String>,
    /// Which signal a force-stop delivered, where it delivered one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    /// Where the daemon's own output went, for a start that did not come up.
    pub log: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ReportError>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportError {
    pub code: String,
    pub message: String,
}

impl Report {
    pub fn failure(home: &Path, code: &str, message: String) -> Self {
        Report {
            ork: "service-host",
            elected: false,
            state: "unknown".into(),
            home: home.display().to_string(),
            socket: None,
            pid: None,
            started_at: None,
            start_time: None,
            epoch: None,
            build: None,
            repo: None,
            stop_sequence: None,
            stop_kind: None,
            stop_at: None,
            stop_reason: None,
            signal: None,
            log: None,
            error: Some(ReportError { code: code.into(), message }),
        }
    }

    /// The same failure, carrying what was observed about the home. A refusal
    /// that names the state and the marker is one an operator can act on.
    pub fn refused(home: &Path, seen: &Observation, code: &str, message: String) -> Self {
        let mut report = Report::observed(home, false, seen);
        report.error = Some(ReportError { code: code.into(), message });
        report
    }

    /// The report for an observed home. `elected` is this invocation's own
    /// answer and is never inferred from the observation: winning the lock is
    /// something only the winner knows.
    pub fn observed(home: &Path, elected: bool, seen: &Observation) -> Self {
        let doc = seen.doc.clone().unwrap_or_default();
        let state = verdict(seen).to_string();
        let stop = doc.stop.clone();
        Report {
            ork: "service-host",
            elected,
            state,
            home: home.display().to_string(),
            socket: (!doc.socket.is_empty()).then(|| doc.socket.clone()),
            pid: (doc.pid > 0).then_some(doc.pid),
            started_at: (!doc.started_at.is_empty()).then(|| doc.started_at.clone()),
            start_time: (!doc.start_time.is_empty()).then(|| doc.start_time.clone()),
            epoch: (!doc.epoch.is_empty()).then(|| doc.epoch.clone()),
            build: (!doc.build.is_empty()).then(|| doc.build.clone()),
            repo: doc.repo.clone(),
            stop_sequence: stop.as_ref().map(|stop| stop.sequence),
            stop_kind: stop.as_ref().map(|stop| stop.kind.clone()),
            stop_at: stop.as_ref().map(|stop| stop.at.clone()),
            stop_reason: stop.as_ref().and_then(|stop| stop.reason.clone()),
            signal: None,
            log: Some(daemon_log(home).display().to_string()),
            error: None,
        }
    }

    /// The startup wait ran out. The observation stands; what changes is that
    /// the caller is told, in a code it can branch on, that this is not a
    /// service it may use yet.
    pub fn not_ready_yet(self) -> Self {
        self.not_ready_after(STARTUP_WAIT)
    }

    /// The same, naming the wait that actually elapsed.
    pub fn not_ready_after(mut self, waited: Duration) -> Self {
        let state = self.state.clone();
        self.error = Some(ReportError {
            code: ORK_SERVICE_STARTING.into(),
            message: format!(
                "the ork service for {} is {state} and did not become ready within {}s — \
                 it was not disturbed; see {}",
                self.home,
                waited.as_secs_f32(),
                self.log.clone().unwrap_or_default(),
            ),
        });
        self
    }
}

// ── run-git on Linux: the subtree, and who is in it ──────────────────────

/// The fields of `/proc/<pid>/stat` that survivor reporting reads.
///
/// Pure, so the parse that every report and every identity depends on is held
/// by `cargo test` without a process table: `comm` is whatever the process
/// named itself, spaces and parentheses included, so the numeric fields are
/// read **after the last `)`** and never by splitting the whole line
/// (process-identity ruling `01M433BFZV`, §1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcStat {
    pub pid: i32,
    pub comm: String,
    /// `R`, `S`, `D`, `Z`, … A zombie has exited: its descriptors, and so its
    /// locks, closed when it did.
    pub state: char,
    pub ppid: i32,
    /// Field 22: clock ticks since boot at which the process started.
    pub start_ticks: u64,
}

/// Parse one `/proc/<pid>/stat`, or refuse: malformed is never guessed at.
pub fn parse_proc_stat(text: &str) -> Option<ProcStat> {
    let open = text.find(" (")?;
    let close = text.rfind(')')?;
    if close < open {
        return None;
    }
    let pid = text[..open].trim().parse::<i32>().ok()?;
    let comm = text[open + 2..close].to_string();
    // After the `)`: field 3 (state) onwards, so field N is index N - 3.
    let rest: Vec<&str> = text[close + 1..].split_whitespace().collect();
    let state = rest.first()?.chars().next()?;
    let ppid = rest.get(1)?.parse::<i32>().ok()?;
    let start_ticks = rest.get(22 - 3)?.parse::<u64>().ok()?;
    Some(ProcStat { pid, comm, state, ppid, start_ticks })
}

/// The Linux process identity token: boot, PID namespace of the reader, and
/// start ticks — exact integers, no clock arithmetic (`01M433BFZV`, §1–§2).
pub fn linux_identity(boot_id: &str, pid_ns: u64, start_ticks: u64) -> String {
    format!("linux:{}:{pid_ns}:{start_ticks}", boot_id.trim())
}

/// Every live process below `root` in this table, nearest first.
///
/// This is the question the survivor ruling asks after Git exits (`01M433BGE8`
/// §1): with the runner a child subreaper, an orphaned descendant — a `setsid`
/// escapee included — is re-parented to the runner, so "the runner's subtree"
/// is exactly the set of processes Git left behind. A process group cannot
/// answer it, which is the defect the old Linux fallback had: once Git exits
/// its orphans are no longer waitable through the group, and the count came
/// back zero exactly when survivors existed. Zombies are left out: they have
/// exited and hold nothing.
pub fn subtree(root: i32, table: &[ProcStat]) -> Vec<ProcStat> {
    let mut found: Vec<ProcStat> = Vec::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for entry in table.iter().filter(|e| e.ppid == parent && e.pid != root) {
            if found.iter().any(|f| f.pid == entry.pid) {
                continue;
            }
            frontier.push(entry.pid);
            if entry.state != 'Z' {
                found.push(entry.clone());
            }
        }
    }
    found
}

/// A process name made safe for a one-line report: `comm` is chosen by the
/// process, and a newline in it must not become a line of protocol.
pub fn printable(text: &str) -> String {
    text.chars().map(|c| if c.is_control() { '?' } else { c }).collect()
}

/// The status-channel line written the moment Git exits.
pub fn git_exit_line(code: i32, git_pid: u32, nonce: &str) -> String {
    format!("git-exit={code} pid={git_pid} boundary={nonce}\n")
}

/// The status-channel line naming one survivor. `comm` is last because it is
/// the one field that may contain spaces.
pub fn survivor_line(entry: &ProcStat, identity: Option<&str>) -> String {
    format!(
        "survivor pid={} ppid={} identity={} comm={}\n",
        entry.pid,
        entry.ppid,
        identity.unwrap_or("unavailable"),
        printable(&entry.comm)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(lock_free: bool, state: &str, socket: bool, alive: bool) -> Observation {
        Observation {
            lock_free,
            doc: (!state.is_empty()).then(|| ServiceDoc {
                state: state.into(),
                pid: 42,
                socket: "/h/daemon.sock".into(),
                ..Default::default()
            }),
            socket_present: socket,
            pid_alive: alive,
        }
    }

    #[test]
    fn a_free_lock_is_stopped_whatever_the_diagnostics_claim() {
        // The leftover of a killed owner says `ready`; the lock says nobody is
        // there, and the lock is the ownership proof.
        assert_eq!(verdict(&seen(true, "ready", true, true)), "stopped");
        assert_eq!(verdict(&seen(true, "", false, false)), "stopped");
    }

    #[test]
    fn a_held_lock_with_no_diagnostics_is_starting() {
        assert_eq!(verdict(&seen(false, "", false, false)), "starting");
    }

    #[test]
    fn a_ready_owner_needs_a_socket_and_a_live_process() {
        assert_eq!(verdict(&seen(false, "ready", true, true)), "ready");
        assert_eq!(verdict(&seen(false, "ready", false, true)), "unresponsive");
        assert_eq!(verdict(&seen(false, "ready", true, false)), "unresponsive");
    }

    #[test]
    fn an_owner_that_recorded_its_stop_and_still_holds_the_lock_is_leaving() {
        assert_eq!(verdict(&seen(false, "stopped", false, true)), "starting");
    }

    #[test]
    fn a_state_this_build_does_not_know_is_reported_as_unknown_not_as_ready() {
        assert_eq!(verdict(&seen(false, "quiescing", true, true)), "unknown");
    }

    #[test]
    fn later_states_are_carried_through() {
        assert_eq!(verdict(&seen(false, "draining", true, true)), "draining");
        assert_eq!(verdict(&seen(false, "maintenance", true, true)), "maintenance");
    }

    #[test]
    fn home_is_the_override_then_the_dot_directory() {
        assert_eq!(
            home_dir(Some("/tmp/h".into()), Some("/Users/x".into())),
            Some(PathBuf::from("/tmp/h"))
        );
        assert_eq!(
            home_dir(Some(String::new()), Some("/Users/x".into())),
            Some(PathBuf::from("/Users/x/.ork"))
        );
        assert_eq!(home_dir(None, None), None);
    }

    #[test]
    fn the_daemon_is_found_beside_the_host_in_one_artifact_set() {
        let exe = Path::new("/Users/x/.ork/versions/abc/host/ork-service-host");
        assert_eq!(
            daemon_entry(exe),
            Some(PathBuf::from("/Users/x/.ork/versions/abc/daemon/main.mjs"))
        );
        assert_eq!(artifact_set(exe), Some(PathBuf::from("/Users/x/.ork/versions/abc")));
    }

    #[test]
    fn the_home_files_are_the_names_the_daemon_uses() {
        let home = Path::new("/h");
        assert_eq!(home_socket(home), PathBuf::from("/h/daemon.sock"));
        assert_eq!(home_lock(home), PathBuf::from("/h/service.lock"));
        assert_eq!(service_file(home), PathBuf::from("/h/service.json"));
        assert_eq!(daemon_log(home), PathBuf::from("/h/daemon.log"));
    }

    #[test]
    fn start_takes_its_options_and_refuses_anything_else() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            parse_args(&args(&["start", "--repo", "/r", "--bun", "/b", "--daemon", "/d.mjs"])),
            Ok(Command::Start {
                repo: Some("/r".into()),
                bun: Some("/b".into()),
                daemon: Some("/d.mjs".into()),
                wait: None,
                stop_sequence: None,
            })
        );
        assert_eq!(parse_args(&args(&["status"])), Ok(Command::Status));
        assert_eq!(
            parse_args(&args(&["start", "--wait-ms", "250"])),
            Ok(Command::Start {
                repo: None,
                bun: None,
                daemon: None,
                wait: Some(Duration::from_millis(250)),
                stop_sequence: None,
            })
        );
        // The chassis's remembered marker, carried into the election so the
        // comparison happens again under the home lock.
        assert_eq!(
            parse_args(&args(&["start", "--stop-sequence", "4"])),
            Ok(Command::Start {
                repo: None,
                bun: None,
                daemon: None,
                wait: None,
                stop_sequence: Some(4),
            })
        );
        assert!(parse_args(&args(&["start", "--stop-sequence", "later"])).is_err());
        assert!(parse_args(&args(&["start", "--wait-ms", "soon"])).is_err());
        assert!(parse_args(&args(&["start", "--repo"])).is_err());
        assert!(parse_args(&args(&["start", "--launch-agent"])).is_err());
        assert!(parse_args(&args(&["install"])).is_err());
        assert!(parse_args(&args(&[])).is_err());
    }

    /// The host registers nothing with the system's own service manager, and
    /// the way to keep that true is to let nobody add one without this
    /// failing. Every needle is assembled at run time so this test does not
    /// match its own source.
    #[test]
    fn nothing_in_the_host_registers_a_login_service() {
        let sources = [
            include_str!("service_host.rs"),
            include_str!("bin/ork-service-host.rs"),
        ];
        let needles: Vec<String> = ["launch", "Launch"]
            .iter()
            .flat_map(|prefix| ["ctl", "Agents", "Daemons"].iter().map(move |s| format!("{prefix}{s}")))
            .chain(std::iter::once(["p", "list"].concat()))
            .collect();
        for text in sources {
            for needle in &needles {
                assert!(
                    !text.contains(needle.as_str()),
                    "the service host must install no login service, found {needle}"
                );
            }
        }
    }

    /// The host locates the daemon inside its own artifact set and nowhere
    /// else, and it is *told* which runtime to use rather than looking for one:
    /// a search path would let a host of one build launch a daemon of another,
    /// which is exactly what the build ID exists to prevent. Scanned in the
    /// executable, which is where a search would have to be written.
    #[test]
    fn the_host_never_searches_a_path_for_what_it_launches() {
        let text = include_str!("bin/ork-service-host.rs");
        for needle in ["PATH", "which\"", "\"which", "exec_lookup"] {
            assert!(!text.contains(needle), "the host must search no path, found {needle}");
        }
    }

    #[test]
    fn a_timed_out_start_reports_the_state_it_saw_under_the_starting_code() {
        let report = Report::observed(Path::new("/h"), true, &seen(false, "", false, false))
            .not_ready_yet();
        let err = report.error.expect("a timed-out start carries its code");
        assert_eq!(err.code, ORK_SERVICE_STARTING);
        assert!(err.message.contains("starting"), "{}", err.message);
        assert!(err.message.contains("not disturbed"), "{}", err.message);
    }

    #[test]
    fn the_lifecycle_verbs_parse_and_refuse_anything_else() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            parse_args(&args(&["force-stop"])),
            Ok(Command::ForceStop { grace: None, by: None })
        );
        assert_eq!(
            parse_args(&args(&["force-stop", "--grace-ms", "250", "--by", "me"])),
            Ok(Command::ForceStop { grace: Some(Duration::from_millis(250)), by: Some("me".into()) })
        );
        assert_eq!(parse_args(&args(&["proc-start", "--pid", "42"])), Ok(Command::ProcStart { pid: 42 }));
        assert!(parse_args(&args(&["proc-start"])).is_err());
        assert!(parse_args(&args(&["proc-start", "--pid", "soon"])).is_err());
        // `stop` is the daemon's own control, over the socket. This executable
        // must not answer to that name: force-stop is a separate action and is
        // reachable only by its separate name.
        assert!(parse_args(&args(&["stop"])).is_err());
        assert!(parse_args(&args(&["force-stop", "--now"])).is_err());
    }

    #[test]
    fn a_stop_marker_counts_up_and_leaves_the_rest_of_the_document_alone() {
        let existing = serde_json::json!({
            "ork": "service",
            "version": 1,
            "state": "ready",
            "pid": 7,
            "somethingALaterBuildWrote": 42,
            "stop": { "sequence": 3, "kind": "graceful", "at": "then", "reason": null, "by": "x" },
        });
        let patched = stop_patch(Some(&existing), Path::new("/h"), "force", "now", Some("me"));
        assert_eq!(patched["stop"]["sequence"], 4);
        assert_eq!(patched["stop"]["kind"], "force");
        assert_eq!(patched["stop"]["by"], "me");
        // Everything else survives, including a key this build has never heard
        // of: this host is not the author of the document and must not silently
        // drop what a newer daemon put in it.
        assert_eq!(patched["state"], "ready");
        assert_eq!(patched["pid"], 7);
        assert_eq!(patched["somethingALaterBuildWrote"], 42);
    }

    #[test]
    fn a_marker_written_where_there_is_no_document_still_starts_at_one() {
        let fresh = stop_patch(None, Path::new("/h"), "force", "now", None);
        assert_eq!(fresh["stop"]["sequence"], 1);
        assert_eq!(fresh["ork"], "service");
        assert_eq!(fresh["home"], "/h");
    }

    #[test]
    fn force_stop_signals_only_a_process_it_can_identify() {
        let doc = |pid: i32, start: &str| ServiceDoc {
            pid,
            start_time: start.into(),
            state: "ready".into(),
            ..Default::default()
        };
        // Nobody holds the home: nothing to stop, and nothing recorded either.
        assert_eq!(force_target(true, Some(&doc(7, "1.2")), Some("1.2")), ForceTarget::Nothing);
        // The pair matches: this is the process the diagnostics describe.
        assert_eq!(force_target(false, Some(&doc(7, "1.2")), Some("1.2")), ForceTarget::Signal(7));
        // The number is live and the process behind it is not the one recorded.
        let reused = force_target(false, Some(&doc(7, "1.2")), Some("9.9"));
        assert!(matches!(&reused, ForceTarget::Refuse(why) if why.contains("reused")), "{reused:?}");
        // Nothing to compare against is a refusal too — a guard that gives up
        // when it cannot check is not a guard.
        assert!(matches!(force_target(false, Some(&doc(7, "")), Some("1.2")), ForceTarget::Refuse(_)));
        assert!(matches!(force_target(false, Some(&doc(0, "1.2")), Some("1.2")), ForceTarget::Refuse(_)));
        assert!(matches!(force_target(false, None, None), ForceTarget::Refuse(_)));
        assert!(matches!(force_target(false, Some(&doc(7, "1.2")), None), ForceTarget::Refuse(_)));
    }

    #[test]
    fn a_start_time_is_read_as_a_timeval_or_not_at_all() {
        assert_eq!(format_start_time(1788933214, 494460), "1788933214.494460");
        // Zero-padded, so the string comparison and the number agree.
        assert_eq!(format_start_time(1788933214, 42), "1788933214.000042");
        // The sanity check that catches a struct field read from the wrong
        // offset: a plausible start time is in the past, and not by decades.
        assert!(plausible_start(1788933214, 1788933300));
        assert!(!plausible_start(0, 1788933300));
        // A pointer-shaped value, which is what the first eight bytes would
        // be if `p_starttime` were not the struct's first member.
        assert!(!plausible_start(140_732_920_017_000, 1788933300));
        assert!(!plausible_start(1788933214 + 3600, 1788933214));
    }

    #[test]
    fn an_instant_is_written_the_way_the_daemon_writes_one() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(1_788_933_214_494), "2026-09-09T05:53:34.494Z");
        // A leap day, and the end of a year: the calendar arithmetic is exact
        // or it is not worth having.
        assert_eq!(iso8601(1_709_164_800_000), "2024-02-29T00:00:00.000Z");
        assert_eq!(iso8601(1_735_689_599_999), "2024-12-31T23:59:59.999Z");
    }

    #[test]
    fn an_open_window_refuses_to_restart_across_a_stop_it_did_not_ask_for() {
        // Nothing recorded: nothing to refuse.
        assert!(!suppresses(None, None, true, None, "stopped"));
        // A first look adopts what it finds rather than refusing on history.
        assert!(!suppresses(None, Some(3), true, Some("graceful"), "stopped"));
        assert!(!suppresses(Some(3), Some(3), true, Some("graceful"), "stopped"));
        // The sequence moved while this window was open: somebody stopped the
        // service on purpose, and this window does not bring it back.
        assert!(suppresses(Some(3), Some(4), true, Some("graceful"), "stopped"));
        // And a marker nobody can read suppresses on its own: "I could not
        // look" is not evidence that nothing happened.
        assert!(suppresses(Some(3), None, false, None, "unknown"));
        assert!(suppresses(None, None, false, None, "unknown"));
    }

    #[test]
    fn a_startup_failure_stops_the_retry_sequence_on_its_first_showing() {
        // Not "wait for the sequence to move again": a service that fails on
        // every start writes a fresh marker on every start, so a rule that
        // needed two of them would let the window try twice.
        assert!(suppresses(None, Some(1), true, Some(STARTUP_FAILURE), "stopped"));
        assert!(suppresses(Some(1), Some(1), true, Some(STARTUP_FAILURE), "stopped"));
    }

    #[test]
    fn a_service_that_is_up_suppresses_nothing() {
        // There is nothing to restart: the window joins what is running. A
        // marker from some earlier epoch is history, not a standing refusal —
        // and this is what keeps a Reconnect that succeeded from re-suppressing
        // the next ordinary drop.
        assert!(!suppresses(None, Some(7), true, Some(STARTUP_FAILURE), "ready"));
        assert!(!suppresses(Some(1), Some(7), true, Some("graceful"), "ready"));
        // Unreadable still wins, because then the state is not known either.
        assert!(suppresses(Some(1), Some(7), false, None, "ready"));
    }

    #[test]
    fn a_report_names_the_endpoint_and_the_owner_the_loser_should_join() {
        let report = Report::observed(Path::new("/h"), false, &seen(false, "ready", true, true));
        assert!(!report.elected);
        assert_eq!(report.state, "ready");
        assert_eq!(report.socket.as_deref(), Some("/h/daemon.sock"));
        assert_eq!(report.pid, Some(42));
        assert!(report.error.is_none());
    }
    // ── run-git: the supervised runner ──────────────────────────────────

    fn run_git_args(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn run_git_parses_the_slots_and_keeps_gits_arguments_verbatim() {
        let verb = parse_args(&run_git_args(&[
            "run-git",
            "--cwd",
            "/w",
            "--home-lock-fd",
            "3",
            "--repo-lock-fd",
            "4",
            "--",
            "commit",
            "-m",
            "--repo is a subject, not a flag",
        ]))
        .expect("parses");
        assert_eq!(
            verb,
            Command::RunGit {
                cwd: "/w".into(),
                home_lock_fd: 3,
                repo_lock_fd: Some(4),
                args: run_git_args(&["commit", "-m", "--repo is a subject, not a flag"]),
                git: None,
                status_fd: None,
            }
        );
    }

    #[test]
    fn run_git_takes_the_home_lock_alone() {
        // A git invocation made before any repository context exists — which
        // checkout does the caller mean — has no repository lock to inherit.
        let verb =
            parse_args(&run_git_args(&["run-git", "--cwd", "/w", "--home-lock-fd", "3", "--", "rev-parse"]))
                .expect("parses");
        let plan = run_git_plan(&verb).expect("a plan");
        assert_eq!(plan.slots, vec![HOME_LOCK_SLOT]);
        assert_eq!(plan.cwd, "/w");
        assert_eq!(plan.args, run_git_args(&["rev-parse"]));
    }

    #[test]
    fn run_git_refuses_without_a_home_lock() {
        // The one refusal that matters most: a git child with no home lock is
        // an unfenced writer under a daemon that believes it is fenced.
        let err = parse_args(&run_git_args(&["run-git", "--cwd", "/w", "--", "status"]))
            .expect_err("refused");
        assert!(err.contains("--home-lock-fd"), "{err}");
    }

    #[test]
    fn run_git_refuses_without_the_separator() {
        // Git's arguments only begin after `--`. Without it they are read as
        // this host's own flags and refused as unknown, which is the right
        // answer: guessing where one program's arguments end and another's
        // begin is how a `--bun` in a commit message becomes a launch.
        let err =
            parse_args(&run_git_args(&["run-git", "--cwd", "/w", "--home-lock-fd", "3", "status"]))
                .expect_err("refused");
        assert!(err.contains("status"), "{err}");

        // And with nothing to mistake for a flag, the missing separator is
        // named directly.
        let bare = parse_args(&run_git_args(&["run-git", "--cwd", "/w", "--home-lock-fd", "3"]))
            .expect_err("refused");
        assert!(bare.contains("-- before git"), "{bare}");
    }

    #[test]
    fn run_git_refuses_a_stdio_slot_and_a_shared_slot() {
        let stdio = run_git_plan(&Command::RunGit {
            cwd: "/w".into(),
            home_lock_fd: 2,
            repo_lock_fd: None,
            args: run_git_args(&["status"]),
            git: None,
            status_fd: None,
        })
        .expect_err("refused");
        assert!(stdio.contains("stdio"), "{stdio}");

        // Two locks are two open file descriptions and cannot be one slot.
        let shared = run_git_plan(&Command::RunGit {
            cwd: "/w".into(),
            home_lock_fd: 3,
            repo_lock_fd: Some(3),
            args: run_git_args(&["status"]),
            git: None,
            status_fd: None,
        })
        .expect_err("refused");
        assert!(shared.contains("slot 3"), "{shared}");
    }

    #[test]
    fn run_git_refuses_with_nothing_to_run_and_nowhere_to_run_it() {
        let empty = run_git_plan(&Command::RunGit {
            cwd: "/w".into(),
            home_lock_fd: 3,
            repo_lock_fd: Some(4),
            args: vec![],
            git: None,
            status_fd: None,
        })
        .expect_err("refused");
        assert!(empty.contains("after --"), "{empty}");

        let nowhere = run_git_plan(&Command::RunGit {
            cwd: String::new(),
            home_lock_fd: 3,
            repo_lock_fd: Some(4),
            args: run_git_args(&["status"]),
            git: None,
            status_fd: None,
        })
        .expect_err("refused");
        assert!(nowhere.contains("--cwd"), "{nowhere}");
    }

    #[test]
    fn run_git_refuses_an_unknown_flag_rather_than_dropping_it() {
        let err = parse_args(&run_git_args(&[
            "run-git",
            "--cwd",
            "/w",
            "--home-lock-fd",
            "3",
            "--fence",
            "--",
            "status",
        ]))
        .expect_err("refused");
        assert!(err.contains("--fence"), "{err}");
    }

    #[test]
    fn run_git_takes_an_absolute_git_and_a_status_slot() {
        let verb = parse_args(&run_git_args(&[
            "run-git", "--cwd", "/w", "--home-lock-fd", "3", "--repo-lock-fd", "4", "--git",
            "/opt/git/bin/git", "--status-fd", "5", "--", "status",
        ]))
        .expect("parses");
        let plan = run_git_plan(&verb).expect("a plan");
        assert_eq!(plan.git, "/opt/git/bin/git");
        assert_eq!(plan.status_fd, Some(RUN_GIT_STATUS_SLOT));
        // The status slot is not a lock slot: it must not reach Git.
        assert_eq!(plan.slots, vec![HOME_LOCK_SLOT, REPO_LOCK_SLOT]);

        // Without either, the daemon's original runner: PATH git, no channel.
        let plain = run_git_plan(
            &parse_args(&run_git_args(&["run-git", "--cwd", "/w", "--home-lock-fd", "3", "--", "status"]))
                .expect("parses"),
        )
        .expect("a plan");
        assert_eq!(plain.git, "git");
        assert_eq!(plain.status_fd, None);
    }

    #[test]
    fn run_git_refuses_a_relative_git_and_a_status_slot_that_is_a_lock() {
        let relative = parse_args(&run_git_args(&[
            "run-git", "--cwd", "/w", "--home-lock-fd", "3", "--git", "bin/git", "--", "status",
        ]))
        .and_then(|verb| run_git_plan(&verb))
        .expect_err("refused");
        assert!(relative.contains("absolute"), "{relative}");

        for slot in ["1", "3", "4"] {
            let shared = parse_args(&run_git_args(&[
                "run-git", "--cwd", "/w", "--home-lock-fd", "3", "--repo-lock-fd", "4",
                "--status-fd", slot, "--", "status",
            ]))
            .and_then(|verb| run_git_plan(&verb))
            .expect_err("refused");
            assert!(shared.contains("status slot"), "{shared}");
        }
    }

    // ── /proc parsing, the subtree and process identity ────────────────

    fn stat(pid: i32, comm: &str, state: char, ppid: i32, ticks: u64) -> String {
        // Fields 3..=22 with the real positions: state, ppid, then 17 fillers,
        // then starttime as field 22.
        let fillers = (5..=21).map(|n| n.to_string()).collect::<Vec<_>>().join(" ");
        format!("{pid} ({comm}) {state} {ppid} {fillers} {ticks} 0 0\n")
    }

    #[test]
    fn a_stat_line_is_read_after_the_last_parenthesis() {
        let hostile = stat(41, "evil) R 1 (x", 'S', 7, 123_456);
        let parsed = parse_proc_stat(&hostile).expect("parses");
        assert_eq!(parsed.pid, 41);
        assert_eq!(parsed.comm, "evil) R 1 (x");
        assert_eq!(parsed.state, 'S');
        assert_eq!(parsed.ppid, 7);
        assert_eq!(parsed.start_ticks, 123_456);

        let spaced = parse_proc_stat(&stat(9, "git maint", 'R', 1, 5)).expect("parses");
        assert_eq!(spaced.comm, "git maint");

        // Malformed refuses rather than guessing.
        assert_eq!(parse_proc_stat("41 (git S 7"), None);
        assert_eq!(parse_proc_stat("x (git) S 7 1 2"), None);
        assert_eq!(parse_proc_stat("41 (git) S 7 1 2"), None);
    }

    #[test]
    fn the_identity_token_is_boot_namespace_and_ticks() {
        assert_eq!(
            linux_identity("0f7a3c1e-1111-2222-3333-444455556666\n", 4026531836, 98765),
            "linux:0f7a3c1e-1111-2222-3333-444455556666:4026531836:98765"
        );
    }

    #[test]
    fn the_subtree_is_every_live_descendant_and_no_zombie() {
        let table: Vec<ProcStat> = [
            stat(100, "runner", 'S', 1, 1),
            stat(101, "git", 'Z', 100, 2),
            // A setsid escapee, re-parented to the subreaper runner.
            stat(102, "git-gc", 'S', 100, 3),
            stat(103, "pack-objects", 'R', 102, 4),
            stat(104, "exited", 'Z', 102, 5),
            stat(200, "unrelated", 'S', 1, 6),
            stat(201, "unrelated-child", 'S', 200, 7),
        ]
        .iter()
        .map(|line| parse_proc_stat(line).expect("parses"))
        .collect();
        let mut pids: Vec<i32> = subtree(100, &table).iter().map(|e| e.pid).collect();
        pids.sort();
        assert_eq!(pids, vec![102, 103]);
        assert!(subtree(200, &table).iter().all(|e| e.pid == 201));
        assert!(subtree(999, &table).is_empty());
    }

    #[test]
    fn protocol_lines_are_single_lines_whatever_comm_says() {
        let entry = parse_proc_stat(&stat(7, "a\nb", 'S', 1, 3)).expect("parses");
        let line = survivor_line(&entry, Some("linux:b:1:3"));
        assert_eq!(line, "survivor pid=7 ppid=1 identity=linux:b:1:3 comm=a?b\n");
        assert_eq!(line.matches('\n').count(), 1);
        assert_eq!(git_exit_line(0, 42, "ab12"), "git-exit=0 pid=42 boundary=ab12\n");
        assert_eq!(survivor_line(&entry, None), "survivor pid=7 ppid=1 identity=unavailable comm=a?b\n");
    }

    /// The slots are defined once, in TypeScript, and this is the Rust half.
    ///
    /// Both sides have to spell the same two numbers or a lock is handed to a
    /// slot nobody reads. Rather than trust a comment, read the file: in a
    /// checkout it is two directories up, and in an artifact set — where this
    /// test does not run at all — there is no source tree to read.
    #[test]
    fn slots_match_the_shared_definition() {
        let shared = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/core/src/descriptors.ts");
        let Ok(text) = std::fs::read_to_string(&shared) else {
            eprintln!("no {} — not a checkout, skipping", shared.display());
            return;
        };
        for (name, value) in
            [("HOME_LOCK_SLOT", HOME_LOCK_SLOT), ("REPO_LOCK_SLOT", REPO_LOCK_SLOT)]
        {
            let wanted = format!("export const {name} = {value};");
            assert!(
                text.contains(&wanted),
                "{} does not say `{wanted}` — the two languages disagree about where the lock \
                 arrives, so change both or neither",
                shared.display()
            );
        }
        assert!(
            text.contains(&format!("export const RUN_GIT_UNAVAILABLE = {RUN_GIT_UNAVAILABLE};")),
            "the runner's unavailable status differs between the two languages"
        );
        assert!(text.contains("export const RUN_GIT_VERB = 'run-git';"));
        assert!(text.contains(&format!(
            "export const RUN_GIT_SURVIVORS = '{RUN_GIT_SURVIVORS}';"
        )));
        assert!(text.contains("export const HOME_LOCK_FLAG = '--home-lock-fd';"));
        assert!(text.contains("export const REPO_LOCK_FLAG = '--repo-lock-fd';"));
        assert!(text.contains(&format!("export const RUN_GIT_STATUS_SLOT = {RUN_GIT_STATUS_SLOT};")));
        assert!(text.contains("export const RUN_GIT_STATUS_FLAG = '--status-fd';"));
        assert!(text.contains("export const RUN_GIT_GIT_FLAG = '--git';"));
        assert!(text.contains(&format!("export const RUN_GIT_BOUNDARY = '{RUN_GIT_BOUNDARY}';")));
    }
}
