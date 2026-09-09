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
pub const LOCK_SLOT: i32 = 3;

/// How long a starter — winner or loser — waits for the elected owner to
/// become ready before reporting what it observed. It never kills the owner.
pub const STARTUP_WAIT: Duration = Duration::from_secs(10);

/// How often the wait re-reads the diagnostics.
pub const POLL: Duration = Duration::from_millis(50);

/// Not ready within the startup wait; carries the observed state.
pub const ORK_SERVICE_STARTING: &str = "ORK_SERVICE_STARTING";

/// There is no home directory to derive an Ork home from.
pub const ORK_NO_HOME: &str = "ORK_NO_HOME";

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
    },
    /// Report the home's service without starting anything.
    Status,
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
                    other => return Err(format!("unknown option {other}")),
                }
            }
            Ok(Command::Start { repo, bun, daemon, wait })
        }
        Some("status") => match rest.next() {
            None => Ok(Command::Status),
            Some(other) => Err(format!("unknown option {other}")),
        },
        Some(other) => Err(format!("unknown command {other}")),
        None => Err("usage: ork-service-host start [--repo DIR] [--bun BIN] [--daemon JS] | status".into()),
    }
}

/// The `service.json` document, as this host reads it. Permissive on purpose:
/// diagnostics written by a later build must still be *readable* by this one,
/// because reading them is how a mismatch gets diagnosed at all.
#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDoc {
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub pid: i32,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub home: String,
    #[serde(default)]
    pub build: String,
    #[serde(default)]
    pub socket: String,
    #[serde(default)]
    pub repo: Option<String>,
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
    pub build: Option<String>,
    pub repo: Option<String>,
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
            build: None,
            repo: None,
            log: None,
            error: Some(ReportError { code: code.into(), message }),
        }
    }

    /// The report for an observed home. `elected` is this invocation's own
    /// answer and is never inferred from the observation: winning the lock is
    /// something only the winner knows.
    pub fn observed(home: &Path, elected: bool, seen: &Observation) -> Self {
        let doc = seen.doc.clone().unwrap_or_default();
        let state = verdict(seen).to_string();
        Report {
            ork: "service-host",
            elected,
            state,
            home: home.display().to_string(),
            socket: (!doc.socket.is_empty()).then(|| doc.socket.clone()),
            pid: (doc.pid > 0).then_some(doc.pid),
            started_at: (!doc.started_at.is_empty()).then(|| doc.started_at.clone()),
            build: (!doc.build.is_empty()).then(|| doc.build.clone()),
            repo: doc.repo.clone(),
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
    fn start_takes_its_three_options_and_refuses_anything_else() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            parse_args(&args(&["start", "--repo", "/r", "--bun", "/b", "--daemon", "/d.mjs"])),
            Ok(Command::Start {
                repo: Some("/r".into()),
                bun: Some("/b".into()),
                daemon: Some("/d.mjs".into()),
                wait: None,
            })
        );
        assert_eq!(parse_args(&args(&["status"])), Ok(Command::Status));
        assert_eq!(
            parse_args(&args(&["start", "--wait-ms", "250"])),
            Ok(Command::Start { repo: None, bun: None, daemon: None, wait: Some(Duration::from_millis(250)) })
        );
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
    fn a_report_names_the_endpoint_and_the_owner_the_loser_should_join() {
        let report = Report::observed(Path::new("/h"), false, &seen(false, "ready", true, true));
        assert!(!report.elected);
        assert_eq!(report.state, "ready");
        assert_eq!(report.socket.as_deref(), Some("/h/daemon.sock"));
        assert_eq!(report.pid, Some(42));
        assert!(report.error.is_none());
    }
}
