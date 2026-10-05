//! The native service host, as an executable.
//!
//!     ork-service-host start [--repo DIR] [--bun BIN] [--daemon JS] [--wait-ms N]
//!     ork-service-host status
//!     ork-service-host force-stop [--grace-ms N] [--by WHO]
//!     ork-service-host proc-start --pid N
//!
//! Prints exactly one JSON line on stdout and exits — the same shape of
//! exchange the daemon's own hello uses, so a caller parses one line and is
//! done. Exit 0 when the home has a ready service, 1 otherwise; the `error.code`
//! in the line, not the status, is the precise signal.
//!
//! The whole of the election is here, and it is four syscalls: create the home
//! owner-only, open `<home>/service.lock`, `flock(LOCK_EX|LOCK_NB)`, and — if
//! that succeeded — `fork`/`exec` the daemon with the lock descriptor
//! duplicated into an explicit slot. Everything else in this file is reporting.
//!
//! Why the lock survives this process: `flock` locks belong to the open file
//! description, not to the process or the descriptor. The daemon's slot 3 and
//! this process's descriptor name one description, so the lock is released only
//! when the *last* of them closes. This host exits immediately after election
//! and the daemon keeps the home locked — which is the point, and is what the
//! spike verified against a parent SIGKILL (runtime ruling `01M21P31YA`).
//!
//! The testable half — path derivation, argument parsing, the observation
//! verdict — is `service_host.rs`, included below so the two are one program.

#[path = "../service_host.rs"]
mod service_host;

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use service_host::{
    artifact_set, daemon_entry, daemon_log, force_target, format_start_time, home_dir, home_lock,
    home_socket, parse_args, plausible_start, run_git_plan, service_file, stop_patch,
    Command as Verb, ForceTarget, Observation, Report, ServiceDoc, FILE_MODE, FORCE_GRACE,
    FORCE_REAP, HOME_MODE, HOME_LOCK_SLOT, ORK_CONTROL_STORAGE, ORK_FORCE_IDENTITY,
    ORK_INTENTIONAL_STOP, ORK_NO_HOME, ORK_SERVICE_HOST, POLL, RUN_GIT_BOUNDARY,
    RUN_GIT_FORCED_OPTIONS, RUN_GIT_SURVIVORS, RUN_GIT_UNAVAILABLE, STARTUP_WAIT,
};
use service_host::git_exit_line;
#[cfg(target_os = "linux")]
use service_host::{linux_identity, parse_proc_stat, subtree, survivor_line};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let verb = match parse_args(&args) {
        Ok(verb) => verb,
        Err(message) => {
            eprintln!("ork-service-host: {message}");
            std::process::exit(1);
        }
    };

    // Answered before the home is touched: it is a question about a PID, not
    // about a home, and it must work for a process whose home is unreadable.
    if let Verb::ProcStart { pid } = verb {
        std::process::exit(proc_start_line(pid));
    }

    // Likewise, and for a stronger reason: `run-git` must not create,
    // canonicalize, chmod or even read the Ork home. Its whole contract is
    // that the descriptors it was handed are the locks — reopening a path and
    // assuming it is the same lock is precisely the mistake this design is
    // built to avoid, and a runner that touched the home would be doing a
    // small version of it. It runs Git and gets out of the way.
    if matches!(verb, Verb::RunGit { .. }) {
        std::process::exit(run_git(&verb));
    }

    let home = match canonical_home() {
        Ok(home) => home,
        Err((code, message)) => {
            emit(&Report::failure(Path::new(""), &code, message));
            std::process::exit(1);
        }
    };

    // Which state counts as done depends on what was asked for, so it is
    // decided from the verb rather than guessed from the report.
    let wanted = match verb {
        Verb::ForceStop { .. } => "stopped",
        _ => "ready",
    };
    let report = match verb {
        Verb::Status => Report::observed(&home, false, &observe(&home)),
        Verb::Start { repo, bun, daemon, wait, stop_sequence } => {
            start(&home, repo, bun, daemon, wait.unwrap_or(STARTUP_WAIT), stop_sequence)
        }
        Verb::ForceStop { grace, by } => {
            force_stop(&home, grace.unwrap_or(FORCE_GRACE), by.as_deref())
        }
        // Both handled above, before the home exists.
        Verb::ProcStart { .. } | Verb::RunGit { .. } => unreachable!(),
    };
    // A force-stop succeeds by reaching `stopped`; every other verb by reaching
    // `ready`. Both are "the home is in the state this command exists to put it
    // in", and in both cases the error code in the line, not the status, is the
    // precise signal.
    let done = report.error.is_none() && report.state == wanted;
    emit(&report);
    std::process::exit(if done { 0 } else { 1 });
}

/// `proc-start --pid N`: the kernel's start time for one process, on one line.
///
/// A shape of its own rather than a `Report`, because it answers a question
/// about a process rather than about a home — a report full of `null` homes
/// would be a worse contract than a small line that says what it is.
fn proc_start_line(pid: i32) -> i32 {
    match process_start(pid) {
        Some((sec, usec)) => {
            let line = serde_json::json!({
                "ork": "proc-start",
                "pid": pid,
                "startTime": format_start_time(sec, usec),
                // The same instant as milliseconds since the epoch, so the
                // caller can record a human-readable start time that came from
                // the kernel rather than from its own uptime arithmetic.
                "epochMs": sec * 1000 + i64::from(usec) / 1000,
            });
            println!("{line}");
            0
        }
        None => {
            let line = serde_json::json!({
                "ork": "proc-start",
                "pid": pid,
                "startTime": serde_json::Value::Null,
                "error": {
                    "code": ORK_SERVICE_HOST,
                    "message": format!("the kernel describes no process {pid}"),
                },
            });
            println!("{line}");
            1
        }
    }
}

/// The kernel's own start time for a PID: seconds and microseconds.
///
/// `KERN_PROC_PID` answers with a `struct kinfo_proc`, whose first member is
/// `struct extern_proc`, whose first member is in turn a union holding
/// `p_starttime` — so the timeval this wants is the first sixteen bytes of the
/// reply, `time_t` seconds then `suseconds_t` microseconds. Read as bytes
/// rather than through a struct definition so nothing here depends on a
/// particular libc binding, and sanity-checked by `plausible_start` so a
/// layout that ever moved is reported as *unavailable* rather than recorded as
/// an identity.
#[cfg(target_os = "macos")]
fn process_start(pid: i32) -> Option<(i64, i32)> {
    if pid <= 0 {
        return None;
    }
    let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
    // Generously larger than `kinfo_proc` (648 bytes on this platform); sysctl
    // reports what it actually wrote.
    let mut buf = vec![0u8; 4096];
    let mut len = buf.len();
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    // A PID nobody is using answers successfully with nothing in it.
    if rc != 0 || len < 16 {
        return None;
    }
    let sec = i64::from_ne_bytes(buf[0..8].try_into().ok()?);
    let usec = i32::from_ne_bytes(buf[8..12].try_into().ok()?);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    plausible_start(sec, now).then_some((sec, usec))
}

/// Every other platform: no identity, and therefore no force-stop that can
/// prove its target. macOS is the verified target (specification
/// `01M21RJYQP`); Linux gets this through `/proc/<pid>/stat` when a Linux build
/// is first cut.
#[cfg(not(target_os = "macos"))]
fn process_start(_pid: i32) -> Option<(i64, i32)> {
    None
}

fn emit(report: &Report) {
    let line = serde_json::to_string(report).unwrap_or_else(|_| "{}".into());
    println!("{line}");
}

/// The Ork home, brought into existence owner-only and then resolved to one
/// absolute path.
///
/// Created here rather than by the daemon because election happens before the
/// daemon exists: the lock file has to live somewhere. `create_dir_all` then a
/// `set_permissions` rather than a mode on creation, so a home that already
/// exists with a wider mode is narrowed too — a directory anyone can write is
/// a directory anyone can put a lock file in.
fn canonical_home() -> Result<PathBuf, (String, String)> {
    let home = home_dir(std::env::var("ORK_HOME").ok(), std::env::var("HOME").ok().map(PathBuf::from))
        .ok_or_else(|| {
            (
                ORK_NO_HOME.to_string(),
                "no HOME and no ORK_HOME: there is no ork home to elect an owner of".to_string(),
            )
        })?;
    std::fs::create_dir_all(&home).map_err(|err| {
        (ORK_SERVICE_HOST.to_string(), format!("creating {}: {err}", home.display()))
    })?;
    std::fs::set_permissions(&home, std::fs::Permissions::from_mode(HOME_MODE)).map_err(|err| {
        (ORK_SERVICE_HOST.to_string(), format!("securing {}: {err}", home.display()))
    })?;
    // realpath, so the home the daemon binds in and the home a client compares
    // against a `ORK_SOCKET` override are the same string through any symlink.
    home.canonicalize()
        .map_err(|err| (ORK_SERVICE_HOST.to_string(), format!("resolving {}: {err}", home.display())))
}

/// Open the election lock. Never truncated, never unlinked: its inode is the
/// thing two starters contend over, and replacing it would elect two owners.
fn open_lock(home: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).create(true).mode(FILE_MODE).open(home_lock(home))
}

/// `flock(LOCK_EX|LOCK_NB)`: true when this descriptor now holds the home.
fn take_lock(lock: &File) -> std::io::Result<bool> {
    let taken = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if taken == 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::EWOULDBLOCK) => Ok(false),
        _ => Err(err),
    }
}

/// Is anybody holding the home? A shared lock fails exactly when an exclusive
/// one is held, which is the question — and it is released the instant this
/// descriptor closes, so observing a home costs an owner nothing.
fn lock_is_free(home: &Path) -> bool {
    let Ok(lock) = open_lock(home) else { return false };
    let free = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } == 0;
    if free {
        unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_UN) };
    }
    free
}

/// Does this PID name a live process? `kill(pid, 0)` asks the kernel and sends
/// nothing. EPERM counts as alive: a process we may not signal is still there.
fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

fn read_doc(home: &Path) -> Option<ServiceDoc> {
    let text = std::fs::read_to_string(service_file(home)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Everything the host can see about a home without opening a store, a
/// database or a socket. Diagnostics stay readable when the service is broken,
/// which is when they matter.
fn observe(home: &Path) -> Observation {
    let doc = read_doc(home);
    let socket = doc
        .as_ref()
        .filter(|d| !d.socket.is_empty())
        .map(|d| PathBuf::from(&d.socket))
        .unwrap_or_else(|| home_socket(home));
    Observation {
        lock_free: lock_is_free(home),
        socket_present: socket.exists(),
        pid_alive: doc.as_ref().map(|d| pid_alive(d.pid)).unwrap_or(false),
        doc,
    }
}

/// Elect, and launch if we won.
fn start(
    home: &Path,
    repo: Option<String>,
    bun: Option<String>,
    daemon: Option<String>,
    wait: Duration,
    stop_sequence: Option<i64>,
) -> Report {
    let lock = match open_lock(home) {
        Ok(lock) => lock,
        Err(err) => {
            return Report::failure(
                home,
                ORK_SERVICE_HOST,
                format!("opening {}: {err}", home_lock(home).display()),
            )
        }
    };
    let won = match take_lock(&lock) {
        Ok(won) => won,
        Err(err) => {
            return Report::failure(
                home,
                ORK_SERVICE_HOST,
                format!("locking {}: {err}", home_lock(home).display()),
            )
        }
    };

    if won {
        // The second half of the intentional-stop comparison, and the half
        // that matters: the caller compared the marker before it asked for
        // this launch, and between then and now a `ork daemon stop` may have
        // landed. We hold the home lock, so nothing can record a further stop
        // while this read happens — which is what makes this comparison
        // final rather than another guess (specification `01M21RJYQP`,
        // decision 2). Nothing is spawned, and the lock goes when we do.
        if let Some(known) = stop_sequence {
            let seen = observe(home);
            let marker = seen.doc.as_ref().and_then(|doc| doc.stop.as_ref());
            let recorded = marker.map(|stop| stop.sequence).unwrap_or(0);
            if recorded > known {
                let kind = marker
                    .map(|stop| stop.kind.clone())
                    .filter(|kind| !kind.is_empty())
                    .unwrap_or_else(|| "stop".into());
                let mut report = Report::refused(
                    home,
                    &seen,
                    ORK_INTENTIONAL_STOP,
                    format!(
                        "the service for {} was stopped on purpose ({kind} #{recorded}) since the \
                         caller last looked (#{known}); nothing was started",
                        home.display()
                    ),
                );
                // The observation was taken while *we* hold the lock, so the
                // verdict would read `starting` — an owner coming up. Nobody is
                // coming up: we are about to let go and spawn nothing, and
                // `stopped` is what this home is the moment we exit.
                report.state = "stopped".into();
                return report;
            }
        }
        // A leftover `service.json` from a killed owner would otherwise be read
        // by our own wait below and mistaken for this launch coming up. We hold
        // the lock, so no live owner can be describing itself here.
        clear_for_election(home);
        if let Err(report) = spawn_daemon(home, &lock, repo, bun, daemon) {
            return report;
        }
    }

    // Winner and loser wait the same way and for the same thing: the elected
    // owner announcing itself ready in the diagnostics. The winner is waiting
    // on the daemon it just launched; the loser on one somebody else launched,
    // possibly moments ago. Neither ever kills the owner it is waiting for.
    let deadline = Instant::now() + wait;
    loop {
        let seen = observe(home);
        let report = Report::observed(home, won, &seen);
        if report.state == "ready" {
            return report;
        }
        // A free lock while we are the winner means our daemon died and let go
        // of the descriptor it inherited. Saying "stopped" is the truth and
        // there is nothing left to wait for.
        if won && seen.lock_free {
            return report.not_ready_after(wait);
        }
        if Instant::now() >= deadline {
            return report.not_ready_after(wait);
        }
        std::thread::sleep(POLL);
    }
}

/// Launch the daemon detached, with the lock descriptor handed over in an
/// explicit slot.
///
/// Three things happen in the child between `fork` and `exec`:
///
/// 1. `setsid` — a new session and a new process group, so the daemon is not in
///    the starter's job control and survives its terminal, its starter, and
///    this host. It is a plain child of a plain process inside the user's login
///    session; nothing is registered with the system to restart it.
/// 2. `dup2` of the lock onto `HOME_LOCK_SLOT` — which also clears `FD_CLOEXEC` on
///    the copy, so it survives the `exec` that follows. When the lock already
///    *is* the slot, `dup2` would be a no-op that left the flag set, so that
///    case clears the flag directly.
/// 3. stdio: `/dev/null` in, the home's log out and err. The host is about to
///    exit, so a pipe here would leave the daemon writing into a closed one.
fn spawn_daemon(
    home: &Path,
    lock: &File,
    repo: Option<String>,
    bun: Option<String>,
    daemon: Option<String>,
) -> Result<(), Report> {
    let exe = std::env::current_exe()
        .map_err(|err| Report::failure(home, ORK_SERVICE_HOST, format!("locating myself: {err}")))?;
    let entry = match daemon {
        Some(path) => PathBuf::from(path),
        None => daemon_entry(&exe).ok_or_else(|| {
            Report::failure(
                home,
                ORK_SERVICE_HOST,
                format!("no daemon entry beside {}", exe.display()),
            )
        })?,
    };
    if !entry.exists() {
        return Err(Report::failure(
            home,
            ORK_SERVICE_HOST,
            format!(
                "the daemon entry {} is missing from this artifact set ({})",
                entry.display(),
                artifact_set(&exe).unwrap_or_default().display()
            ),
        ));
    }
    // No search, and no default: the caller names the runtime. The CLI passes
    // the interpreter it is itself executing on, which has already satisfied
    // the Bun preflight, so the daemon cannot be launched on a runtime the
    // caller was not itself running.
    let bun = bun.ok_or_else(|| {
        Report::failure(
            home,
            ORK_SERVICE_HOST,
            "no --bun: the service host is told which runtime to launch the daemon on".into(),
        )
    })?;

    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(FILE_MODE)
        .open(daemon_log(home))
        .map_err(|err| {
            Report::failure(
                home,
                ORK_SERVICE_HOST,
                format!("opening {}: {err}", daemon_log(home).display()),
            )
        })?;
    let errlog = log.try_clone().map_err(|err| {
        Report::failure(home, ORK_SERVICE_HOST, format!("duplicating the log: {err}"))
    })?;

    let mut command = Command::new(&bun);
    command
        .arg(&entry)
        .arg("--home")
        .arg(home)
        .arg("--home-lock-fd")
        .arg(HOME_LOCK_SLOT.to_string())
        // No `--no-ui`: the elected service opens its loopback listener at
        // start, because that endpoint is what the chassis asks for through
        // the CLI's credentials mode (`ork ui-credentials`) when it opens a
        // window. A service that had to be restarted to grow one could not
        // answer that ask.
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(errlog));
    if let Some(repo) = repo.as_deref() {
        command.arg("--repo").arg(repo);
    }

    let lock_fd = lock.as_raw_fd();
    unsafe {
        command.pre_exec(move || {
            // Already a group leader (a detached starter's direct child) makes
            // setsid fail with EPERM, and that is fine: the session we want is
            // then the one we are already in.
            libc::setsid();
            if lock_fd == HOME_LOCK_SLOT {
                if libc::fcntl(HOME_LOCK_SLOT, libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if libc::dup2(lock_fd, HOME_LOCK_SLOT) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    match command.spawn() {
        Ok(mut child) => {
            // Reaped only so this host does not leave a zombie behind while it
            // waits; the daemon is in its own session and outlives us either
            // way. A child that is still running is the ordinary case.
            let _ = child.try_wait();
            Ok(())
        }
        Err(err) => {
            let mut note = std::fs::OpenOptions::new().append(true).open(daemon_log(home));
            if let Ok(file) = note.as_mut() {
                let _ = writeln!(file, "ork-service-host: spawning {bun} {}: {err}", entry.display());
            }
            Err(Report::failure(
                home,
                ORK_SERVICE_HOST,
                format!("spawning the daemon on {bun}: {err}"),
            ))
        }
    }
}

/// Clear the previous owner's description of itself, and keep its stop marker.
///
/// The document has to go — our own wait below reads it, and a leftover
/// `ready` from a killed owner would be mistaken for this launch coming up —
/// but the intentional-stop sequence in it must **not**. It is history, not
/// state: an already-open UI decides whether to restart by comparing the
/// sequence it remembers with the one recorded now, and a marker that vanished
/// on the next election would let that UI conclude nothing ever happened.
///
/// So the file is rewritten with everything about the old process cleared and
/// the marker carried across. Only if that cannot be written is the file
/// removed, which is the old behaviour and still better than leaving a stale
/// `ready` in place.
fn clear_for_election(home: &Path) {
    let existing = std::fs::read_to_string(service_file(home))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let marker = existing.as_ref().and_then(|doc| doc.get("stop")).cloned();
    let Some(marker) = marker.filter(|marker| !marker.is_null()) else {
        let _ = std::fs::remove_file(service_file(home));
        return;
    };
    let cleared = serde_json::json!({
        "ork": "service",
        "version": 1,
        // An empty state reads as `starting` in the verdict, exactly as an
        // absent document does: an owner holds the lock and has not announced
        // itself yet.
        "state": "",
        "pid": 0,
        "startedAt": "",
        "startTime": serde_json::Value::Null,
        "epoch": "",
        "home": home.display().to_string(),
        "build": "",
        "socket": "",
        "repo": serde_json::Value::Null,
        "pending": { "operations": 0, "commits": 0 },
        "stop": marker,
    });
    if write_diagnostics(home, &cleared).is_err() {
        let _ = std::fs::remove_file(service_file(home));
    }
}

/// Write `service.json` durably, or say why not.
///
/// Whole document, temp file, fsync, rename, fsync the directory — the same
/// ordering the daemon uses (`packages/core/src/service.ts`), because the two
/// write the same file and a marker is only a marker if it survives losing
/// power. The rename is what makes a reader see one document or the other and
/// never half of one.
fn write_diagnostics(home: &Path, doc: &serde_json::Value) -> std::io::Result<()> {
    let target = service_file(home);
    let temp = home.join(format!("service.json.{}.tmp", std::process::id()));
    let text = format!("{}\n", serde_json::to_string_pretty(doc)?);
    {
        let mut file =
            OpenOptions::new().create(true).write(true).truncate(true).mode(FILE_MODE).open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
    }
    if let Err(err) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    // Best effort: a filesystem that will not fsync a directory has still
    // committed the file itself.
    if let Ok(dir) = File::open(home) {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// Record the intentional-stop sequence, and prove it landed.
///
/// Read, patch, write, then **read back and check the sequence**: a write that
/// appeared to succeed and did not is exactly what this ordering exists to
/// catch. Nothing is signalled until this has returned the marker it wrote —
/// the specification's rule is that no intentional stop is ever reported
/// without its durable marker, and force-stop is an intentional stop.
fn record_stop(home: &Path, kind: &str, by: Option<&str>) -> Result<i64, String> {
    let existing = std::fs::read_to_string(service_file(home))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let doc = stop_patch(existing.as_ref(), home, kind, &service_host::iso8601(service_host::now_ms()), by);
    let wrote = doc
        .get("stop")
        .and_then(|stop| stop.get("sequence"))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    write_diagnostics(home, &doc).map_err(|err| format!("{err}"))?;
    let back = std::fs::read_to_string(service_file(home))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|doc| doc.get("stop").and_then(|s| s.get("sequence")).and_then(serde_json::Value::as_i64));
    if back != Some(wrote) {
        return Err("the document read back does not carry the marker that was just written".into());
    }
    Ok(wrote)
}

/// `force-stop`: end the owner without asking it.
///
/// The order is the specification's, and each step is a refusal point:
///
/// 1. Nobody holding the lock means nothing to stop — and nothing to record
///    either, because bumping the sequence would suppress an open UI's restart
///    over a stop that never happened.
/// 2. Record the intentional-stop sequence, exactly as graceful stop does. If
///    it cannot be written, refuse: the operator repairs the storage or ends
///    the process by hand, and admission is left exactly as it was.
/// 3. Verify the target by PID **and** kernel start time, both recorded at
///    election. Any mismatch refuses without signalling anything.
/// 4. Signal the process group — SIGTERM, then SIGKILL if it is still there
///    after the grace. The group, not the process: the daemon was given a
///    session of its own at election, so its group is exactly it and the
///    children it spawned.
///
/// It speaks no RPC anywhere in that, which is what makes it work against a
/// service of another build, a wedged service, or one whose socket is gone.
fn force_stop(home: &Path, grace: Duration, by: Option<&str>) -> Report {
    let seen = observe(home);
    if seen.lock_free {
        // Already stopped. Idempotent by design: an operator running this twice
        // should not be told they broke something.
        return Report::observed(home, false, &seen);
    }

    let sequence = match record_stop(home, "force", by) {
        Ok(sequence) => sequence,
        Err(message) => {
            return Report::refused(
                home,
                &seen,
                ORK_CONTROL_STORAGE,
                format!(
                    "the intentional-stop sequence could not be recorded in {}: {message} — \
                     nothing was signalled and the service is untouched; repair the storage, or \
                     end the process explicitly",
                    service_file(home).display()
                ),
            )
        }
    };

    let kernel = seen
        .doc
        .as_ref()
        .and_then(|doc| process_start(doc.pid))
        .map(|(sec, usec)| format_start_time(sec, usec));
    let pid = match force_target(seen.lock_free, seen.doc.as_ref(), kernel.as_deref()) {
        ForceTarget::Signal(pid) => pid,
        ForceTarget::Nothing => return Report::observed(home, false, &seen),
        ForceTarget::Refuse(message) => {
            let mut report = Report::refused(home, &seen, ORK_FORCE_IDENTITY, message);
            report.stop_sequence = Some(sequence);
            return report;
        }
    };

    // Negative PID: the process group, which is the daemon and every child it
    // still has. `setsid` at election made that group exactly this service.
    unsafe { libc::kill(-pid, libc::SIGTERM) };
    let mut signal = "SIGTERM";
    if !wait_for_exit(home, pid, grace) {
        unsafe { libc::kill(-pid, libc::SIGKILL) };
        signal = "SIGKILL";
        wait_for_exit(home, pid, FORCE_REAP);
    }

    let after = observe(home);
    let mut report = Report::observed(home, false, &after);
    report.signal = Some(signal.into());
    report.stop_sequence = Some(sequence);
    if !after.lock_free {
        report.error = Some(service_host::ReportError {
            code: ORK_FORCE_IDENTITY.into(),
            message: format!(
                "PID {pid} was sent {signal} and the home lock is still held — the process, or a \
                 child holding a duplicate of its descriptor, has not exited"
            ),
        });
    }
    report
}

/// Wait for the signalled owner to be gone: the lock free, or the PID no longer
/// a live process. The lock is the real answer — it is what a next election
/// contends for — and the PID is what answers first when a child still holds a
/// duplicate descriptor.
fn wait_for_exit(home: &Path, pid: i32, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    loop {
        if !pid_alive(pid) && lock_is_free(home) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL);
    }
}


/// `run-git`: one Git child, with the caller's locks still open.
///
/// The daemon — and the managed API service — spawn this for every Git
/// process and hand down two descriptors: the home lock in slot 3 and, where
/// the caller owns one, the repository (graph) lock in slot 4. The order of
/// what happens here is the contract:
///
/// 1. **Prove the slots arrived.** `fstat` each named slot. A runner told it
///    holds a lock and holding nothing would run an unfenced Git child under a
///    caller that believes otherwise, so it refuses instead, with
///    `RUN_GIT_UNAVAILABLE` — a status the caller reads as runner loss rather
///    than as a Git failure.
/// 2. **Clear `FD_CLOEXEC` on them**, so they survive the `exec` into Git —
///    and **set** it on the status channel, the one descriptor Git must not
///    inherit, so nothing below this runner can forge or hold it.
/// 3. **Take a process group of our own**, so a signal aimed at the caller's
///    group cannot tear a `git commit` in half.
/// 4. **On Linux, become a child subreaper** (`PR_SET_CHILD_SUBREAPER`) before
///    Git exists, so every orphan below Git — a `setsid` escapee included — is
///    re-parented here and stays waitable (survivor ruling `01M433BGE8`, §1).
///    Failing to is failing to supervise, and refuses like a missing slot.
/// 5. **Spawn Git and wait for Git.** With `maintenance.autoDetach=false` and
///    `gc.autoDetach=false` ahead of the caller's arguments (§2), so automatic
///    maintenance runs inside the command rather than daemonizing.
/// 6. **Report Git's result at Git's exit** (§3): the boundary marker on stdout
///    and stderr, then `git-exit=` on the status channel. The caller answers
///    its operation now; nothing below Git can hold the answer hostage.
/// 7. **Then wait for the whole subtree** (Linux): name every survivor on the
///    status channel and stderr — PID, process identity, `comm` — and
///    `waitpid(-1)` until there are no children at all. This process's
///    lifetime is the lifetime of everything that inherited the locks from it,
///    and the caller's drain waits for exactly that.
///
/// Nothing is killed: a writer that outlived Git is still a writer, and ending
/// it would be this host deciding to corrupt a repository to make a lock look
/// free. There is no unlock anywhere in here, and no path is reopened.
fn run_git(verb: &Verb) -> i32 {
    let plan = match run_git_plan(verb) {
        Ok(plan) => plan,
        Err(message) => {
            eprintln!("ork-service-host: {message}");
            return RUN_GIT_UNAVAILABLE;
        }
    };

    for slot in &plan.slots {
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(*slot, &mut stat) } != 0 {
            eprintln!(
                "ork-service-host: descriptor slot {slot} names no open file — this git child was \
                 to run holding the caller's locks and was handed none, so it was not run"
            );
            return RUN_GIT_UNAVAILABLE;
        }
        // Survive the exec into git. The spawning side already cleared this by
        // dup2ing into the slot; saying it again is one syscall against a
        // silent unfencing.
        if unsafe { libc::fcntl(*slot, libc::F_SETFD, 0) } == -1 {
            eprintln!(
                "ork-service-host: could not clear FD_CLOEXEC on slot {slot}: {}",
                std::io::Error::last_os_error()
            );
            return RUN_GIT_UNAVAILABLE;
        }
    }

    // The status channel: ours alone. Close-on-exec before Git exists, so the
    // only writer it will ever have is this process.
    let mut status: Option<File> = None;
    if let Some(fd) = plan.status_fd {
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut stat) } != 0
            || unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == -1
        {
            eprintln!(
                "ork-service-host: status slot {fd} is not an open descriptor this runner can keep \
                 to itself: {}",
                std::io::Error::last_os_error()
            );
            return RUN_GIT_UNAVAILABLE;
        }
        status = Some(unsafe { File::from_raw_fd(fd) });
    }

    // Our own process group, before the child exists, so the child is born
    // into it. Already being a group leader makes this fail harmlessly.
    unsafe { libc::setpgid(0, 0) };
    let group = std::process::id() as i32;

    #[cfg(target_os = "linux")]
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        eprintln!(
            "ork-service-host: could not become a child subreaper ({}) — a descendant git left \
             behind would escape supervision while holding the locks, so git was not run",
            std::io::Error::last_os_error()
        );
        return RUN_GIT_UNAVAILABLE;
    }

    // And this runner does not leave before Git does: an ordinary termination
    // signal must not turn a live writer into an orphan whose supervisor has
    // already reported it finished. SIGKILL still ends this process, and the
    // locks survive that in Git's own descriptors.
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        unsafe { libc::signal(signal as libc::c_int, libc::SIG_IGN) };
    }

    let mut command = Command::new(&plan.git);
    command
        .args(RUN_GIT_FORCED_OPTIONS)
        .args(&plan.args)
        .current_dir(&plan.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    // Git itself keeps the default dispositions: an ignored signal is
    // inherited across `exec`, and a `git` that could not be interrupted at
    // all would be this runner deciding something about Git that is not its
    // to decide. Git is in our group, which no ordinary signal reaches.
    unsafe {
        command.pre_exec(|| {
            for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                libc::signal(signal as libc::c_int, libc::SIG_DFL);
            }
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            eprintln!("ork-service-host: running {} in {}: {err}", plan.git, plan.cwd);
            return RUN_GIT_UNAVAILABLE;
        }
    };
    let git_pid = child.id();

    let exit = match child.wait() {
        Ok(exit) => exit,
        Err(err) => {
            eprintln!("ork-service-host: waiting for git: {err}");
            return RUN_GIT_UNAVAILABLE;
        }
    };
    use std::os::unix::process::ExitStatusExt;
    let code = match exit.code() {
        Some(code) => code,
        // Killed by a signal. 128+N is the shell's convention and what every
        // caller of a process already reads that way.
        None => exit.signal().map(|sig| 128 + sig).unwrap_or(RUN_GIT_UNAVAILABLE),
    };

    // Git's result, now. Everything Git wrote happened before it exited, and
    // so before these markers; a descendant still writing writes after them.
    if let Some(channel) = status.as_mut() {
        let nonce = boundary_nonce();
        let marker = format!("{RUN_GIT_BOUNDARY}{nonce}\n");
        let _ = std::io::stdout().write_all(marker.as_bytes());
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().write_all(marker.as_bytes());
        let _ = channel.write_all(git_exit_line(code, git_pid, &nonce).as_bytes());
        let _ = channel.flush();
    }

    settle_subtree(group, &plan.cwd, status.as_mut());
    code
}

/// A nonce for the boundary marker, from the kernel's random source.
///
/// Never on a command line or in the environment, where something Git starts
/// could read it and print a boundary of its own.
fn boundary_nonce() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut random) = File::open("/dev/urandom") {
        use std::io::Read;
        let _ = random.read_exact(&mut bytes);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// After Git: name what it left behind, then wait for every bit of it.
///
/// Linux only has the mechanism for this (the subreaper adopted every orphan
/// below Git, so the runner's subtree is exactly the survivors). Each is named
/// once with its process identity; then the runner waits until it has no
/// children at all. The status channel ends with `drained`, and the runner's
/// exit follows — the caller's `settle()` and drain wait for that exit.
#[cfg(target_os = "linux")]
fn settle_subtree(group: i32, cwd: &str, mut status: Option<&mut File>) {
    let me = std::process::id() as i32;
    let survivors = subtree(me, &proc_table());
    if !survivors.is_empty() {
        eprintln!("{RUN_GIT_SURVIVORS}{} pgid={group} cwd={cwd}", survivors.len());
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok();
        let namespace = std::fs::metadata("/proc/self/ns/pid").ok().map(|m| {
            use std::os::unix::fs::MetadataExt;
            m.ino()
        });
        for entry in &survivors {
            let identity = match (&boot, namespace) {
                (Some(boot), Some(ns)) => Some(linux_identity(boot, ns, entry.start_ticks)),
                _ => None,
            };
            let line = survivor_line(entry, identity.as_deref());
            eprint!("ork-run-git: {line}");
            if let Some(channel) = status.as_mut() {
                let _ = channel.write_all(line.as_bytes());
                let _ = channel.flush();
            }
        }
    }
    let mut reaped = 0usize;
    loop {
        let mut wstatus: i32 = 0;
        let rc = unsafe { libc::waitpid(-1, &mut wstatus, 0) };
        if rc > 0 {
            reaped += 1;
            continue;
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        // ECHILD: nothing below this runner is left.
        break;
    }
    if let Some(channel) = status {
        let _ = channel.write_all(format!("drained reaped={reaped}\n").as_bytes());
        let _ = channel.flush();
    }
}

/// Every process this user can see in `/proc`, parsed; unreadable entries
/// (exited mid-scan, or another user's under `hidepid`) are skipped — the
/// subtree below this runner is always this user's own and always readable.
#[cfg(target_os = "linux")]
fn proc_table() -> Vec<service_host::ProcStat> {
    let mut table = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return table;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(format!("/proc/{name}/stat")) {
            if let Some(parsed) = parse_proc_stat(&text) {
                table.push(parsed);
            }
        }
    }
    table
}

/// macOS keeps the report it had: survivors in the runner's process group,
/// counted through `KERN_PROC_PGRP`, then the runner exits. There is no
/// subreaper there; naming holders through `proc_pidinfo` is the ruling's
/// later macOS work, and until then they are reported unnamed.
#[cfg(target_os = "macos")]
fn settle_subtree(group: i32, cwd: &str, status: Option<&mut File>) {
    let survivors = group_survivors(group);
    if survivors > 0 {
        eprintln!("{RUN_GIT_SURVIVORS}{survivors} pgid={group} cwd={cwd}");
    }
    if let Some(channel) = status {
        let _ = channel.write_all(format!("drained reaped=0 unnamed={survivors}\n").as_bytes());
        let _ = channel.flush();
    }
}

/// Any other Unix: no verified way to see what Git left behind, so the report
/// says it does not know rather than counting zero.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn settle_subtree(group: i32, cwd: &str, status: Option<&mut File>) {
    eprintln!("{RUN_GIT_SURVIVORS}unknown pgid={group} cwd={cwd}");
    if let Some(channel) = status {
        let _ = channel.write_all(b"drained reaped=0 unnamed=unknown\n");
        let _ = channel.flush();
    }
}

/// How many processes are in our group besides this one? (macOS)
///
/// A process a Git child started and left behind is re-parented away from us
/// when Git exits, so it stops being waitable here — but it keeps its process
/// group, and it keeps the duplicates of the lock descriptors it inherited.
/// The group is therefore the honest question, and `KERN_PROC_PGRP` is the one
/// that answers it: `sysctl` reports how many bytes of `kinfo_proc` it would
/// write, and that divided by the struct size is the membership.
///
/// Our own zombies are reaped first, so a child that has already exited is not
/// counted as a live writer.
#[cfg(target_os = "macos")]
fn group_survivors(group: i32) -> usize {
    loop {
        let mut status: i32 = 0;
        if unsafe { libc::waitpid(-group, &mut status, libc::WNOHANG) } <= 0 {
            break;
        }
    }
    group_members(group).saturating_sub(1)
}

#[cfg(target_os = "macos")]
fn group_members(group: i32) -> usize {
    // The size of one `kinfo_proc` is asked of the kernel rather than declared
    // here: `KERN_PROC_PID` for a process that certainly exists — this one —
    // writes exactly one record. Nothing in this file then depends on a struct
    // layout it cannot check.
    let record = sysctl_bytes(&mut [
        libc::CTL_KERN,
        libc::KERN_PROC,
        libc::KERN_PROC_PID,
        std::process::id() as i32,
    ]);
    if record == 0 {
        return 0;
    }
    let group_bytes =
        sysctl_bytes(&mut [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PGRP, group]);
    group_bytes / record
}

/// How many bytes `sysctl` writes for this query, or 0 if it will not answer.
///
/// The buffer is real rather than a null size probe: `KERN_PROC` answers a
/// size probe with a padded estimate, which is fine for allocating and useless
/// for counting. Written bytes are exact.
#[cfg(target_os = "macos")]
fn sysctl_bytes(mib: &mut [i32; 4]) -> usize {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let mut len: libc::size_t = buf.len();
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr() as *mut libc::c_void,
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 {
            return len;
        }
        // The process table grew between sizing and reading, which on a busy
        // machine is ordinary. Try once more with room.
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOMEM)
            && buf.len() < 8 * 1024 * 1024
        {
            buf = vec![0u8; buf.len() * 4];
            continue;
        }
        return 0;
    }
}
