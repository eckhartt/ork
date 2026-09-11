//! One window per canonical Ork home, and how a second launch reaches the
//! first.
//!
//! "The native application enforces one window per canonical Ork home: the
//! default home or the ORK_HOME override, resolved before comparison, so a
//! development home gets its own window. A second launch for the same home
//! focuses the existing window and forwards its Open target" (specification
//! `01M21RJYQP`, decision 7). And: "Second-launch forwarding is the native
//! chassis's own single-instance mechanism keyed on the canonical Ork home. It
//! does not pass through the daemon and works while the daemon is down"
//! (decision 4).
//!
//! Two files under the home carry it, and neither is a socket:
//!
//! - **`ui.lock`** — a kernel advisory `flock`, taken non-blocking at startup
//!   and held for the life of the window. Whoever holds it owns the window for
//!   that home. It is the same shape of proof the service host uses for the
//!   service, for the same reason: a lock is released by the kernel when its
//!   holder dies, so a crashed window leaves no stale claim behind.
//! - **`ui-open/`** — a directory of one-line requests. A second launch writes
//!   its Open target there and exits; the holder reads and removes them.
//!
//! Why not a socket. The service's own endpoint is reachable at any path length
//! only because the runtime binds it; Rust's `UnixStream` cannot address a
//! `sun_path` past 104 bytes, and an Ork home at a long path is exactly the case
//! testing gate 1 requires to work. A directory of small files has no such
//! limit, needs no `fchdir` trick, and survives a holder that is wedged rather
//! than gone — the request simply waits until it is read.
//!
//! The cost is a poll. It is a `read_dir` of a directory that is empty almost
//! always, a few times a second, in a process that is already drawing a window.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The advisory lock that says who owns this home's window.
pub const UI_LOCK: &str = "ui.lock";

/// The directory a second launch leaves its Open target in.
pub const UI_REQUESTS: &str = "ui-open";

/// Owner-only, like everything else under the home.
const HOME_MODE: u32 = 0o700;
const FILE_MODE: u32 = 0o600;

/// How often the holder looks for a forwarded Open. Fast enough that a second
/// launch feels like the window coming forward, cheap enough to be invisible.
pub const POLL: Duration = Duration::from_millis(200);

pub fn ui_lock(home: &Path) -> PathBuf {
    home.join(UI_LOCK)
}

pub fn requests_dir(home: &Path) -> PathBuf {
    home.join(UI_REQUESTS)
}

/// A forwarded launch: the repository the second launch was asked to open, or
/// nothing when it was launched with no target at all.
///
/// A targetless second launch is still a request — it means "bring the window
/// forward", and on a suppressed window it means Reconnect — so it is carried
/// rather than dropped.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct OpenRequest {
    #[serde(default)]
    pub path: Option<String>,
}

/// Take the home's window lock, or report that somebody else holds it.
///
/// The descriptor is returned and must be **held for the life of the process**:
/// a `flock` belongs to the open file description, so dropping this `File` is
/// the same as giving the window away.
pub fn claim_window(home: &Path) -> std::io::Result<Option<File>> {
    fs::create_dir_all(home)?;
    let _ = fs::set_permissions(home, fs::Permissions::from_mode(HOME_MODE));
    // Append, never truncate, and never unlinked: the inode is the identity two
    // processes agree on, and a lock file that can be replaced is not one.
    let lock = OpenOptions::new().create(true).append(true).mode(FILE_MODE).open(ui_lock(home))?;
    // SAFETY: flock(2) on a descriptor this process owns.
    let taken = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if taken == 0 {
        return Ok(Some(lock));
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::EWOULDBLOCK) => Ok(None),
        _ => Err(err),
    }
}

/// The filename a request lands under: sortable by time, unique per launch.
///
/// Time first so the holder can process a burst in the order it was asked for,
/// and the pid behind it so two launches in the same millisecond are two
/// requests rather than one overwriting the other.
pub fn request_name(millis: u128, pid: u32) -> String {
    format!("{millis:013}-{pid}.json")
}

/// Leave an Open target for the window that holds this home, and answer whether
/// it was written.
///
/// Written to a temporary name and renamed into place, so the holder never
/// reads half a document: rename is atomic within a directory, which is the
/// whole reason the temporary file is created inside the same one.
pub fn forward(home: &Path, request: &OpenRequest) -> std::io::Result<PathBuf> {
    let dir = requests_dir(home);
    fs::create_dir_all(&dir)?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(HOME_MODE));
    let millis =
        SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_millis()).unwrap_or(0);
    let pid = std::process::id();
    let target = dir.join(request_name(millis, pid));
    let temp = dir.join(format!(".{}.tmp", request_name(millis, pid)));
    let body = serde_json::to_string(request).unwrap_or_else(|_| "{}".into());
    {
        let mut file =
            OpenOptions::new().create(true).write(true).truncate(true).mode(FILE_MODE).open(&temp)?;
        file.write_all(body.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
    }
    fs::rename(&temp, &target)?;
    Ok(target)
}

/// Read and remove every forwarded Open, oldest first.
///
/// Removed as they are read, and read one at a time: a request the holder has
/// taken is one no later launch can see, so a window cannot be sent the same
/// target twice. A file that cannot be parsed is still removed — leaving it
/// would make the poll answer with it forever.
pub fn take_requests(home: &Path) -> Vec<OpenRequest> {
    let dir = requests_dir(home);
    let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        // The temporary halves of a rename in flight are not requests yet.
        .filter(|name| !name.starts_with('.') && name.ends_with(".json"))
        .collect();
    names.sort();
    let mut found = Vec::new();
    for name in names {
        let path = dir.join(&name);
        let body = fs::read_to_string(&path).unwrap_or_default();
        let _ = fs::remove_file(&path);
        match serde_json::from_str::<OpenRequest>(body.trim()) {
            Ok(request) => found.push(request),
            Err(_) => found.push(OpenRequest::default()),
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join(format!("ork-single-{name}-{}-{:?}", std::process::id(), SystemTime::now()));
        fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    #[test]
    fn the_first_launch_takes_the_home_and_a_second_finds_it_taken() {
        let home = scratch("claim");
        let held = claim_window(&home).expect("claim").expect("the first launch wins");
        // A second `flock` in this same process is a second open file
        // description, which is exactly what a second launch would be.
        assert!(
            claim_window(&home).expect("second claim").is_none(),
            "a second launch for one home must not get a window of its own"
        );
        drop(held);
        // And once the holder is gone the kernel has let go: the next launch
        // owns the home. Nothing had to clean up after the one that died.
        assert!(claim_window(&home).expect("third claim").is_some());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_different_home_is_a_different_window() {
        let one = scratch("home-one");
        let two = scratch("home-two");
        let _held = claim_window(&one).expect("claim").expect("first home");
        assert!(
            claim_window(&two).expect("claim").is_some(),
            "an ORK_HOME of its own gets a window of its own"
        );
        let _ = fs::remove_dir_all(&one);
        let _ = fs::remove_dir_all(&two);
    }

    #[test]
    fn a_forwarded_target_reaches_the_holder_once_and_only_once() {
        let home = scratch("forward");
        forward(&home, &OpenRequest { path: Some("/repos/a".into()) }).expect("forward");
        let taken = take_requests(&home);
        assert_eq!(taken, vec![OpenRequest { path: Some("/repos/a".into()) }]);
        // Taken means gone: a window is never sent the same Open twice.
        assert!(take_requests(&home).is_empty());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_burst_of_launches_arrives_in_the_order_it_was_asked_for() {
        let home = scratch("burst");
        // Written by hand rather than by `forward`, so the ordering is asserted
        // against names rather than against how fast this machine runs.
        let dir = requests_dir(&home);
        fs::create_dir_all(&dir).expect("dir");
        for (millis, path) in [(2u128, "/repos/b"), (1, "/repos/a"), (3, "/repos/c")] {
            fs::write(
                dir.join(request_name(millis, 7)),
                format!("{{\"path\":\"{path}\"}}"),
            )
            .expect("write");
        }
        let taken: Vec<Option<String>> = take_requests(&home).into_iter().map(|r| r.path).collect();
        assert_eq!(
            taken,
            vec![Some("/repos/a".into()), Some("/repos/b".into()), Some("/repos/c".into())]
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_launch_with_no_target_is_still_a_request() {
        // It means "bring the window forward", and on a suppressed window it
        // means Reconnect. Dropping it would make a second Dock launch do
        // nothing at all.
        let home = scratch("targetless");
        forward(&home, &OpenRequest::default()).expect("forward");
        assert_eq!(take_requests(&home), vec![OpenRequest { path: None }]);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_request_nothing_can_parse_is_taken_rather_than_left_to_repeat() {
        let home = scratch("garbage");
        let dir = requests_dir(&home);
        fs::create_dir_all(&dir).expect("dir");
        fs::write(dir.join(request_name(1, 7)), "not json").expect("write");
        assert_eq!(take_requests(&home), vec![OpenRequest { path: None }]);
        assert!(take_requests(&home).is_empty(), "a file left behind would poll forever");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn the_half_written_file_of_a_rename_is_not_a_request() {
        let home = scratch("partial");
        let dir = requests_dir(&home);
        fs::create_dir_all(&dir).expect("dir");
        fs::write(dir.join(format!(".{}.tmp", request_name(1, 7))), "{\"path\":\"/x\"}")
            .expect("write");
        assert!(take_requests(&home).is_empty());
        let _ = fs::remove_dir_all(&home);
    }
}
