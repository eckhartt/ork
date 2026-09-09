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
        Some(other) => Err(format!("unknown command {other}")),
        None => Err("usage: ork-service-host start [--repo DIR] [--bun BIN] [--daemon JS] \
                     | status | force-stop [--grace-ms N] [--by WHO] | proc-start --pid N"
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
/// A first look adopts whatever is recorded rather than suppressing on it. A
/// window opened long after some earlier stop is not a window that has to
/// refuse anything; what it must notice is a change from here on.
pub fn suppresses(remembered: Option<i64>, observed: Option<i64>, readable: bool) -> bool {
    if !readable {
        return true;
    }
    match (remembered, observed) {
        (_, None) => false,
        (None, Some(_)) => false,
        (Some(known), Some(now)) => now > known,
    }
}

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
        assert!(!suppresses(None, None, true));
        // A first look adopts what it finds rather than refusing on history.
        assert!(!suppresses(None, Some(3), true));
        assert!(!suppresses(Some(3), Some(3), true));
        // The sequence moved while this window was open: somebody stopped the
        // service on purpose, and this window does not bring it back.
        assert!(suppresses(Some(3), Some(4), true));
        // And a marker nobody can read suppresses on its own: "I could not
        // look" is not evidence that nothing happened.
        assert!(suppresses(Some(3), None, false));
        assert!(suppresses(None, None, false));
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
