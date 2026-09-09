//! The native service host, as an executable.
//!
//!     ork-service-host start [--repo DIR] [--bun BIN] [--daemon JS] [--wait-ms N]
//!     ork-service-host status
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
use std::os::unix::io::AsRawFd;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use service_host::{
    artifact_set, daemon_entry, daemon_log, home_dir, home_lock, home_socket, parse_args,
    service_file, Command as Verb, Observation, Report, ServiceDoc, FILE_MODE, HOME_MODE,
    LOCK_SLOT, ORK_NO_HOME, ORK_SERVICE_HOST, POLL, STARTUP_WAIT,
};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let verb = match parse_args(&args) {
        Ok(verb) => verb,
        Err(message) => {
            eprintln!("ork-service-host: {message}");
            std::process::exit(1);
        }
    };

    let home = match canonical_home() {
        Ok(home) => home,
        Err((code, message)) => {
            emit(&Report::failure(Path::new(""), &code, message));
            std::process::exit(1);
        }
    };

    let report = match verb {
        Verb::Status => Report::observed(&home, false, &observe(&home)),
        Verb::Start { repo, bun, daemon, wait } => {
            start(&home, repo, bun, daemon, wait.unwrap_or(STARTUP_WAIT))
        }
    };
    let ready = report.state == "ready" && report.error.is_none();
    emit(&report);
    std::process::exit(if ready { 0 } else { 1 });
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
        // A leftover `service.json` from a killed owner would otherwise be read
        // by our own wait below and mistaken for this launch coming up. We hold
        // the lock, so no live owner can be describing itself here.
        let _ = std::fs::remove_file(service_file(home));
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
/// 2. `dup2` of the lock onto `LOCK_SLOT` — which also clears `FD_CLOEXEC` on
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
        .arg(LOCK_SLOT.to_string())
        .arg("--no-ui")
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
            if lock_fd == LOCK_SLOT {
                if libc::fcntl(LOCK_SLOT, libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if libc::dup2(lock_fd, LOCK_SLOT) == -1 {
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
