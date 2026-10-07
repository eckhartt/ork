//! Local zoom for a migrated graph: how `ork zoom` reaches this home's open
//! window with no daemon anywhere (ticket `01M44WRW8H`; specification
//! `01M44SZ5ZZ` §4 — "`zoom` becomes local desktop navigation" — and §8).
//!
//! "Local zoom uses owner-only IPC to a compatible open GUI, carrying
//! service/graph/node IDs and a navigation ID; it returns navigated, refused,
//! invalid target or unknown delivery, and no UI returns `ORK_NO_UI`. This
//! narrow IPC has no graph write, process-control or ATC operation."
//!
//! It is the shape `single.rs` already uses for a second launch, for the same
//! reasons: an Ork home may sit at a path longer than a `sun_path`, and a
//! directory of small owner-only files needs no socket, no listener and no
//! daemon. Three things under the home carry it:
//!
//! - **`ui-nav-v1.lock`** — an exclusive `flock` the window takes after it
//!   owns the home's window (`ui.lock`) and holds for its life. It is how the
//!   CLI tells "a compatible window is open" from "none is": it probes with a
//!   shared, non-blocking lock it drops at once. The kernel releases the lock
//!   when the window dies, so a crashed window is never mistaken for an open
//!   one. The version is in the name: a window that speaks another version
//!   holds another file, and to this CLI that is no compatible window at all.
//!   It is a separate file from `ui.lock` so the CLI's probe can never make a
//!   window launching at that instant think another one owns the home.
//! - **`ui-nav-v1/requests/`** — the CLI leaves one request here, written to
//!   a hidden temporary name and renamed into place.
//! - **`ui-nav-v1/answers/`** — the window leaves the page's answer here
//!   under the navigation ID.
//!
//! **Taking is a rename.** The window claims a request by renaming it into
//! `taken/`; the CLI withdraws one it has given up on by unlinking it. Exactly
//! one of those succeeds, so a withdrawn request is one the window never saw
//! (nothing navigated) and a taken one that never got an answer is an unknown
//! delivery — the move may well have happened.
//!
//! **What a request may say.** Exactly seven keys: the protocol version, the
//! navigation ID, the service, graph and node IDs, the form (`plain` or
//! `new-tab`) and when it was issued. Anything else — a path, a checkout, a
//! command, an operation — makes the request invalid. Nothing here writes a
//! graph, starts or signals a process, or speaks to ATC: a request becomes an
//! event to the page, and the page's answer becomes a file.
//!
//! Tauri-free on purpose, so all of it is exercised without a webview.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The protocol this window speaks. The lock and the directory carry it.
pub const PROTOCOL: u64 = 1;

/// The lock a compatible window holds for its life.
pub const NAV_LOCK: &str = "ui-nav-v1.lock";

/// The directory requests and answers pass through.
pub const NAV_DIR: &str = "ui-nav-v1";

pub const REQUESTS: &str = "requests";
pub const TAKEN: &str = "taken";
pub const ANSWERS: &str = "answers";

/// How long a request is worth acting on, and how long a delivered one waits
/// for the page. The CLI waits the same five seconds the daemon's navigation
/// exchange always did; a request older than that has a caller that already
/// gave up, and moving the window for it now would be a move nobody asked for.
pub const DEADLINE: Duration = Duration::from_secs(5);

/// A request is seven short fields. Anything larger is not one.
pub const MAX_REQUEST_BYTES: u64 = 4096;

/// The page's reason, as far as it is carried.
pub const MAX_REASON_CHARS: usize = 500;

const DIR_MODE: u32 = 0o700;
const FILE_MODE: u32 = 0o600;

/// The three answers a window gives, in the wire's own words.
pub const OUTCOMES: [&str; 3] = ["navigated", "refused", "invalid"];

/// The two forms a zoom takes: the active tab, or a tab of its own.
pub const FORMS: [&str; 2] = ["plain", "new-tab"];

/// The only keys a request may carry.
const REQUEST_KEYS: [&str; 7] = [
    "v",
    "navigation",
    "serviceId",
    "graphId",
    "nodeId",
    "form",
    "issuedAt",
];

pub fn nav_lock(home: &Path) -> PathBuf {
    home.join(NAV_LOCK)
}

pub fn nav_dir(home: &Path) -> PathBuf {
    home.join(NAV_DIR)
}

/// One navigation for the page: identities and a form, and nothing else.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Navigation {
    pub navigation: String,
    pub service_id: String,
    pub graph_id: String,
    pub node_id: String,
    pub form: String,
}

/// What taking one request produced.
#[derive(Clone, Debug, PartialEq)]
pub enum Taken {
    /// A well-formed, current request: hand it to the page.
    Navigate(Navigation),
    /// A request that names its navigation but is not one this window will
    /// perform: answered `invalid` with the reason, and nothing moves.
    Invalid { navigation: String, reason: String },
}

// ── identifier grammars (the remote contract's, restated) ───────────────

const CROCKFORD: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// A full node or graph ID: a ULID, `NODE_ID_RE` in `@ork/core/remote`.
pub fn is_ulid(value: &str) -> bool {
    value.len() == 26
        && value.chars().enumerate().all(|(index, c)| {
            if index == 0 {
                ('0'..='7').contains(&c)
            } else {
                CROCKFORD.contains(c)
            }
        })
}

/// A service ID: the operation-ID grammar, `SERVICE_ID_RE`.
pub fn is_service_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A navigation ID: a lowercase UUID, as `randomUUID` writes one. It becomes
/// a file name, so nothing looser is accepted.
pub fn is_navigation_id(value: &str) -> bool {
    value.len() == 36
        && value.chars().enumerate().all(|(index, c)| match index {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_digit() || ('a'..='f').contains(&c),
        })
}

fn millis_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0)
}

fn own_uid() -> u32 {
    // SAFETY: geteuid(2) takes nothing and cannot fail.
    unsafe { libc::geteuid() }
}

/// A directory this window may use: a real directory (never a symlink to one
/// somebody else chose), owned by this user, open to nobody else.
fn private_dir(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_dir() || meta.uid() != own_uid() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("{} is not a private directory of this user", path.display()),
                ));
            }
            if meta.mode() & 0o077 != 0 {
                fs::set_permissions(path, fs::Permissions::from_mode(DIR_MODE))?;
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path)?;
            fs::set_permissions(path, fs::Permissions::from_mode(DIR_MODE))
        }
        Err(err) => Err(err),
    }
}

/// Empty one of this window's directories. What is in it is from before this
/// window existed: a CLI only writes a request after it has seen the lock
/// held, and the lock is taken after this.
fn clear(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let _ = fs::remove_file(entry.path());
    }
}

/// Take local navigation for this home, and hold it.
///
/// Called by the window that owns `ui.lock`, once, at startup. The returned
/// descriptor holds the lock and **must be kept for the life of the window**.
/// The directories are made private and emptied *before* the lock is taken,
/// so nothing a CLI writes after seeing the lock held can be swept away.
///
/// The lock is contended only by a CLI's probe, which holds a shared lock for
/// the length of one system call, so a short retry is all it takes.
pub fn claim(home: &Path) -> std::io::Result<File> {
    let dir = nav_dir(home);
    private_dir(&dir)?;
    for sub in [REQUESTS, TAKEN, ANSWERS] {
        private_dir(&dir.join(sub))?;
        clear(&dir.join(sub));
    }
    let lock = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(FILE_MODE)
        .custom_flags(libc::O_NOFOLLOW)
        .open(nav_lock(home))?;
    let meta = lock.metadata()?;
    if !meta.is_file() || meta.uid() != own_uid() || meta.mode() & 0o077 != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "the local navigation lock is not an owner-only file of this user",
        ));
    }
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        // SAFETY: flock(2) on a descriptor this process owns.
        let taken = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if taken == 0 {
            return Ok(lock);
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EWOULDBLOCK) || Instant::now() >= deadline {
            return Err(err);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Read one taken request: a regular owner-only file of this user, small, and
/// never through a symlink.
fn read_private(path: &Path) -> Result<String, String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|err| format!("the request could not be opened: {err}"))?;
    let meta = file
        .metadata()
        .map_err(|err| format!("the request could not be read: {err}"))?;
    if !meta.is_file() || meta.uid() != own_uid() || meta.mode() & 0o077 != 0 {
        return Err("the request is not an owner-only file of this user".into());
    }
    if meta.len() > MAX_REQUEST_BYTES {
        return Err("the request is larger than a navigation".into());
    }
    let mut text = String::new();
    file.take(MAX_REQUEST_BYTES)
        .read_to_string(&mut text)
        .map_err(|err| format!("the request could not be read: {err}"))?;
    Ok(text)
}

/// Judge one request's text. `now` is milliseconds since the epoch.
///
/// `Ok(None)` is a request with no navigation ID worth answering, or one too
/// old to act on: there is nobody to answer, so it is dropped.
pub fn judge(text: &str, now: u128) -> Option<Taken> {
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let object = value.as_object()?;
    let navigation = object.get("navigation").and_then(|v| v.as_str())?;
    if !is_navigation_id(navigation) {
        return None;
    }
    let invalid = |reason: &str| {
        Some(Taken::Invalid {
            navigation: navigation.to_string(),
            reason: reason.to_string(),
        })
    };
    if let Some(extra) = object
        .keys()
        .find(|key| !REQUEST_KEYS.contains(&key.as_str()))
    {
        return invalid(&format!(
            "a local navigation carries identities only, and this one also carried '{extra}'"
        ));
    }
    if object.get("v").and_then(|v| v.as_u64()) != Some(PROTOCOL) {
        return invalid("the request speaks another local navigation version");
    }
    let Some(issued) = object.get("issuedAt").and_then(|v| v.as_u64()) else {
        return invalid("the request does not say when it was issued");
    };
    let deadline = DEADLINE.as_millis();
    let issued = u128::from(issued);
    if now > issued && now - issued > deadline {
        // Its caller has already given up; moving now is a move nobody asked for.
        return None;
    }
    if issued > now && issued - now > deadline {
        return invalid("the request is dated in the future");
    }
    let field = |name: &str| object.get(name).and_then(|v| v.as_str()).unwrap_or("");
    let (service, graph, node, form) = (
        field("serviceId"),
        field("graphId"),
        field("nodeId"),
        field("form"),
    );
    if !is_service_id(service) {
        return invalid("the request does not name a service ID");
    }
    if !is_ulid(graph) {
        return invalid("the request does not name a graph ID");
    }
    if !is_ulid(node) {
        return invalid("the request does not name a full node ID");
    }
    if !FORMS.contains(&form) {
        return invalid("the request's form is neither 'plain' nor 'new-tab'");
    }
    Some(Taken::Navigate(Navigation {
        navigation: navigation.to_string(),
        service_id: service.to_string(),
        graph_id: graph.to_string(),
        node_id: node.to_string(),
        form: form.to_string(),
    }))
}

/// Take every waiting request, oldest first.
///
/// Each is renamed into `taken/` before it is read — the step a CLI's
/// withdrawal races, and exactly one of the two wins — and removed once read.
/// A request this window will not act on is answered `invalid` when it names
/// its navigation, and dropped when it does not.
pub fn take(home: &Path) -> Vec<Taken> {
    let dir = nav_dir(home);
    let Ok(entries) = fs::read_dir(dir.join(REQUESTS)) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        // The temporary halves of a rename in flight are not requests yet.
        .filter(|name| !name.starts_with('.') && name.ends_with(".json"))
        .collect();
    names.sort();
    let now = millis_now();
    let mut found = Vec::new();
    for name in names {
        let taken = dir.join(TAKEN).join(&name);
        if fs::rename(dir.join(REQUESTS).join(&name), &taken).is_err() {
            // Withdrawn by its CLI a moment ago: it was never seen here.
            continue;
        }
        let text = read_private(&taken);
        let _ = fs::remove_file(&taken);
        // An unreadable request names no navigation this window can trust.
        if let Ok(text) = text {
            found.extend(judge(&text, now));
        }
    }
    found
}

/// Leave the page's answer for the CLI waiting on `navigation`.
///
/// Written to a hidden temporary name and renamed into place, so the CLI
/// never reads half an answer. Refuses an ID or outcome outside the protocol
/// rather than writing it.
pub fn answer(
    home: &Path,
    navigation: &str,
    outcome: &str,
    reason: Option<&str>,
) -> std::io::Result<()> {
    if !is_navigation_id(navigation) || !OUTCOMES.contains(&outcome) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a navigation answer",
        ));
    }
    let reason: Option<String> = reason.map(|text| text.chars().take(MAX_REASON_CHARS).collect());
    let body = serde_json::json!({
        "v": PROTOCOL,
        "navigation": navigation,
        "outcome": outcome,
        "reason": reason,
    });
    let dir = nav_dir(home).join(ANSWERS);
    let target = dir.join(format!("{navigation}.json"));
    let temp = dir.join(format!(".{navigation}.tmp"));
    {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(FILE_MODE)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temp)?;
        file.write_all(body.to_string().as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
    }
    fs::rename(&temp, &target)
}

/// The navigations handed to the page and not yet answered.
///
/// The page may answer only a navigation this window delivered, once, and
/// within the deadline: an answer for anything else names nothing and writes
/// nothing. That keeps the page's one IPC command from becoming a way to
/// write arbitrary answers — or files — under the home.
#[derive(Default)]
pub struct Pending {
    delivered: Mutex<HashMap<String, Instant>>,
}

impl Pending {
    pub fn deliver(&self, navigation: &str, now: Instant) {
        self.delivered
            .lock()
            .unwrap()
            .insert(navigation.to_string(), now);
    }

    /// Settle one navigation. True only for one delivered, unanswered and
    /// still within its deadline; it is forgotten either way.
    pub fn settle(&self, navigation: &str, now: Instant) -> bool {
        match self.delivered.lock().unwrap().remove(navigation) {
            Some(at) => now.duration_since(at) <= DEADLINE,
            None => false,
        }
    }

    /// Forget every navigation past its deadline. Its CLI has already said
    /// the delivery is unknown; a late answer would contradict that.
    pub fn expire(&self, now: Instant) {
        self.delivered
            .lock()
            .unwrap()
            .retain(|_, at| now.duration_since(*at) <= DEADLINE);
    }

    pub fn len(&self) -> usize {
        self.delivered.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAV: &str = "0b5e0c1e-6f6a-4e43-9a51-6f0d0f2b7c11";
    const SERVICE: &str = "svc_0123456789abcdef";
    const GRAPH: &str = "01M44WRW8H2J0K13FKP91F56ZB";
    const NODE: &str = "01M44WRXYPBQMJ77QHXC35JV03";

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ork-local-nav-{name}-{}-{:?}",
            std::process::id(),
            SystemTime::now()
        ));
        fs::create_dir_all(&dir).expect("scratch");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("mode");
        dir
    }

    fn request(now: u128) -> serde_json::Value {
        serde_json::json!({
            "v": 1, "navigation": NAV, "serviceId": SERVICE, "graphId": GRAPH,
            "nodeId": NODE, "form": "plain", "issuedAt": now as u64,
        })
    }

    /// Leave a request the way the CLI does: owner-only, renamed into place.
    fn leave(home: &Path, name: &str, body: &str) {
        let dir = nav_dir(home).join(REQUESTS);
        let temp = dir.join(format!(".{name}.tmp"));
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .mode(FILE_MODE)
            .open(&temp)
            .expect("temp");
        file.write_all(body.as_bytes()).expect("write");
        fs::rename(&temp, dir.join(name)).expect("rename");
    }

    fn flock_probe(home: &Path) -> bool {
        // The CLI's probe: shared, non-blocking, dropped at once. True when a
        // window holds the lock.
        let Ok(file) = File::open(nav_lock(home)) else {
            return false;
        };
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        rc != 0
    }

    #[test]
    fn a_claimed_home_reads_as_a_compatible_window_until_it_goes() {
        let home = scratch("claim");
        assert!(!flock_probe(&home), "nothing is open yet");
        let held = claim(&home).expect("claim");
        assert!(flock_probe(&home), "the probe sees the window");
        // The probe is a shared lock held for one call: it never stops the
        // window that owns the home from holding its own.
        assert!(flock_probe(&home));
        for sub in [REQUESTS, TAKEN, ANSWERS] {
            let meta = fs::symlink_metadata(nav_dir(&home).join(sub)).expect("dir");
            assert!(meta.is_dir());
            assert_eq!(meta.mode() & 0o777, 0o700, "{sub} is owner-only");
        }
        drop(held);
        assert!(!flock_probe(&home), "a window that is gone is no window");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn what_was_left_before_the_window_is_swept_before_the_lock_is_taken() {
        let home = scratch("sweep");
        let first = claim(&home).expect("claim");
        leave(&home, "1-1.json", &request(millis_now()).to_string());
        drop(first);
        let _again = claim(&home).expect("claim again");
        assert!(take(&home).is_empty(), "a stale request is not acted on");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_request_carries_identities_and_becomes_one_navigation_once() {
        let home = scratch("take");
        let _held = claim(&home).expect("claim");
        leave(&home, "1-1.json", &request(millis_now()).to_string());
        assert_eq!(
            take(&home),
            vec![Taken::Navigate(Navigation {
                navigation: NAV.into(),
                service_id: SERVICE.into(),
                graph_id: GRAPH.into(),
                node_id: NODE.into(),
                form: "plain".into(),
            })]
        );
        assert!(take(&home).is_empty(), "taken means gone");
        assert_eq!(fs::read_dir(nav_dir(&home).join(TAKEN)).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_path_or_a_command_in_a_request_makes_it_invalid_and_nothing_moves() {
        let now = millis_now();
        for extra in ["checkout", "path", "command", "op", "session"] {
            let mut body = request(now);
            body[extra] = serde_json::json!("/Users/someone/elsewhere");
            match judge(&body.to_string(), now) {
                Some(Taken::Invalid { navigation, reason }) => {
                    assert_eq!(navigation, NAV);
                    assert!(reason.contains(extra), "{reason}");
                }
                other => panic!("{extra}: {other:?}"),
            }
        }
    }

    #[test]
    fn identities_are_checked_against_the_contract_grammars() {
        let now = millis_now();
        for (field, value) in [
            ("serviceId", "short"),
            ("serviceId", "has a space in it, long enough"),
            ("graphId", "not-a-ulid"),
            ("graphId", "81M44WRW8H2J0K13FKP91F56ZB"),
            ("nodeId", "01M44WRW8H"),
            ("nodeId", "01M44WRW8H2J0K13FKP91F56ZI"),
            ("form", "follow"),
            ("v", "1"),
        ] {
            let mut body = request(now);
            body[field] = serde_json::json!(value);
            assert!(
                matches!(judge(&body.to_string(), now), Some(Taken::Invalid { .. })),
                "{field}={value} must be invalid"
            );
        }
    }

    #[test]
    fn a_request_with_no_trustworthy_navigation_id_is_dropped_unanswered() {
        let now = millis_now();
        assert_eq!(judge("not json", now), None);
        assert_eq!(judge("[]", now), None);
        let mut body = request(now);
        body["navigation"] = serde_json::json!("../../escape");
        assert_eq!(judge(&body.to_string(), now), None);
        body["navigation"] = serde_json::json!(NAV.to_uppercase());
        assert_eq!(judge(&body.to_string(), now), None);
    }

    #[test]
    fn a_request_its_caller_gave_up_on_is_not_acted_on() {
        let now = millis_now();
        let stale = request(now - DEADLINE.as_millis() - 1);
        assert_eq!(judge(&stale.to_string(), now), None);
        let future = request(now + DEADLINE.as_millis() + 1_000);
        assert!(matches!(
            judge(&future.to_string(), now),
            Some(Taken::Invalid { .. })
        ));
    }

    #[test]
    fn a_request_another_user_could_have_written_is_not_read() {
        let home = scratch("mode");
        let _held = claim(&home).expect("claim");
        leave(&home, "1-1.json", &request(millis_now()).to_string());
        fs::set_permissions(
            nav_dir(&home).join(REQUESTS).join("1-1.json"),
            fs::Permissions::from_mode(0o644),
        )
        .expect("chmod");
        assert!(
            take(&home).is_empty(),
            "a group- or world-readable request is not owner-only"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_symlinked_request_is_not_followed() {
        let home = scratch("symlink");
        let _held = claim(&home).expect("claim");
        let elsewhere = home.join("elsewhere.json");
        fs::write(&elsewhere, request(millis_now()).to_string()).expect("write");
        std::os::unix::fs::symlink(&elsewhere, nav_dir(&home).join(REQUESTS).join("1-1.json"))
            .expect("symlink");
        assert!(take(&home).is_empty());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_withdrawn_request_is_never_seen() {
        let home = scratch("withdrawn");
        let _held = claim(&home).expect("claim");
        leave(&home, "1-1.json", &request(millis_now()).to_string());
        fs::remove_file(nav_dir(&home).join(REQUESTS).join("1-1.json")).expect("withdraw");
        assert!(take(&home).is_empty());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn an_answer_is_owner_only_whole_and_only_in_the_protocol() {
        let home = scratch("answer");
        let _held = claim(&home).expect("claim");
        answer(&home, NAV, "refused", Some(&"x".repeat(2_000))).expect("answer");
        let path = nav_dir(&home).join(ANSWERS).join(format!("{NAV}.json"));
        let meta = fs::metadata(&path).expect("answer file");
        assert_eq!(meta.mode() & 0o777, 0o600);
        let body: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("json");
        assert_eq!(body["v"], 1);
        assert_eq!(body["navigation"], NAV);
        assert_eq!(body["outcome"], "refused");
        assert_eq!(
            body["reason"].as_str().unwrap().chars().count(),
            MAX_REASON_CHARS
        );
        assert!(answer(&home, NAV, "killed", None).is_err());
        assert!(answer(&home, "../../x", "navigated", None).is_err());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn the_page_answers_only_what_it_was_given_once_and_in_time() {
        let pending = Pending::default();
        let start = Instant::now();
        assert!(!pending.settle(NAV, start), "never delivered");
        pending.deliver(NAV, start);
        assert!(pending.settle(NAV, start + Duration::from_secs(1)));
        assert!(
            !pending.settle(NAV, start + Duration::from_secs(1)),
            "answered once"
        );
        pending.deliver(NAV, start);
        assert!(
            !pending.settle(NAV, start + DEADLINE + Duration::from_millis(1)),
            "too late"
        );
        pending.deliver(NAV, start);
        pending.expire(start + DEADLINE + Duration::from_millis(1));
        assert_eq!(pending.len(), 0);
    }

    #[test]
    fn the_grammars_match_the_contract() {
        assert!(is_ulid(GRAPH) && is_ulid(NODE));
        assert!(
            !is_ulid("01m44wrw8h2j0k13fkp91f56zb"),
            "lowercase is not the canonical form"
        );
        assert!(is_service_id(SERVICE) && !is_service_id("a/b-0123456789abcdef"));
        assert!(is_navigation_id(NAV) && !is_navigation_id("0b5e0c1e6f6a4e439a516f0d0f2b7c11"));
    }
}
