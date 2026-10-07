// ork desktop shell.
//
// Thin Rust chassis (design decision 1): one window, the dialogs, the menu bar
// and the terminal PTY. It owns no graph store, no SQLite and — since the
// single-daemon cutover — no daemon either.
//
// A launch joins the one shared service for this Ork home, or elects one
// through the native service host, and obtains the UI's loopback credentials by
// running the packaged CLI in credentials mode over the private socket. The
// chassis never opens `daemon.sock` itself (specification `01M21RJYQP`,
// decision 2): the socket is spoken by the runtime the daemon and CLI run on,
// and a second native implementation of a private wire contract, for one
// exchange, would be a second thing to keep in step.
//
// Closing the window leaves the service and its agents running.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod device_state;
mod home;
mod init;
mod install;
mod launch;
mod local_nav;
mod menu;
mod native_actions;
mod recents;
mod remote_graph;
mod service_host;
mod single;
mod terminal;
mod window;

use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{IsMenuItem, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use init::{classify_init, init_args, InitOutcome};
use install::{Occupant, Outcome, Placement, Plan, Probe, BIN_DIRS};
use launch::{
    boot_repo, classify_credentials, last_json_line, no_bun_message, Credentials, UiEndpoint,
    ORK_NO_BUN, ORK_SERVICE,
};
use recents::Recent;
use single::OpenRequest;
use terminal::Terminal;
use window::{after_flush, AfterFlush, Badge, FlushOp, FlushReport, FlushState, LABEL};

/// How long the webview gets to answer a flush ask before the chassis stops
/// believing an answer is coming.
///
/// Not a deadline on the *saves*: the page answers `blocked` when a save fails
/// or a recovery copy is unresolved, so a slow daemon delays the answer without
/// ever removing it. Reaching this means the page is not running JavaScript at
/// all — a wedged or dead webview — and what happens then is a native question,
/// never an exit (`window::after_flush`).
const FLUSH_GRACE: Duration = Duration::from_secs(10);

/// How long a child of ours gets to answer before we give up on it. The host's
/// own startup wait is ten seconds and it prints a report either way, so this
/// is the outer bound on a child that has wedged rather than answered.
const CHILD_DEADLINE: Duration = Duration::from_secs(30);

/// Asked when the window is going away. Carries the ask's generation, which the
/// page names again in its report.
const FLUSH_EVENT: &str = "ork:flush-drafts";

/// Carries the repository this window is to show, and any failure creating one.
const TARGET_EVENT: &str = "ork:launch-target";

/// Asks the page to reconnect. Raised by a second launch arriving on a window
/// that stopped retrying after an intentional stop: "if that window is
/// suppressed after an intentional stop, the second launch counts as Reconnect"
/// (specification `01M21RJYQP`, decision 7).
const RECONNECT_EVENT: &str = "ork:reconnect";

/// What an open answers while a quit or another open is in flight.
const BUSY: &str = "another open is in flight";

/// Everything the chassis holds. All of it once: there is one window per
/// canonical Ork home, and the service it talks to belongs to that home.
struct AppState {
    /// The canonical Ork home this launch owns, resolved before anything is
    /// compared against it.
    home: PathBuf,
    /// The window lock for `home`, held for the life of the process. A `flock`
    /// belongs to the open file description, so this must never be dropped
    /// early: dropping it gives the window away.
    _window_lock: Mutex<Option<File>>,
    /// The local navigation lock (`local_nav.rs`), held for the life of the
    /// process by the window that owns `home`, and only by it. While it is
    /// held, `ork zoom` for a migrated graph reaches this window; without it,
    /// the CLI answers `ORK_NO_UI`.
    nav_lock: Mutex<Option<File>>,
    /// The navigations handed to the page and not yet answered.
    nav_pending: local_nav::Pending,
    /// The repository this window was last pointed at, and the failure
    /// creating one, if any.
    target: Mutex<LaunchTarget>,
    /// The checkout this window lifetime was *launched* with, recorded once and
    /// never moved.
    ///
    /// Distinct from `target`, which follows every Open. The terminal's working
    /// directory follows "the valid explicit launch checkout, otherwise the
    /// selected available checkout, otherwise the user's home" (specification
    /// `01M21RJYQP`, decision 7), and the first of those is this — not whatever
    /// repository the reader has opened since.
    launch_checkout: Option<String>,
    /// The intentional-stop sequence this chassis last adopted, and whether an
    /// automatic restart is currently refused because it changed.
    stop_sequence: Mutex<Option<i64>>,
    stop_suppressed: Mutex<bool>,
    /// The flush ask in flight, if any.
    flush: Mutex<FlushState>,
    /// What the page last told the Dock.
    badge: Mutex<Option<Badge>>,
    /// A quit is going out; every other ask stands down.
    quitting: Mutex<bool>,
}

/// The repository this window is to show, as the page reads it.
///
/// It is not a launch *state*: the chassis no longer knows whether a repository
/// opened, because opening one is `repo.open` on the shared service and the
/// page is the client that makes it. What the chassis knows is which repository
/// was asked for, who asked, and — for the one operation it still performs on a
/// repository's behalf — whether creating a graph in it failed.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LaunchTarget {
    /// Null for a launch with no repository at all: the Dock launch that shows
    /// the welcome page.
    path: Option<String>,
    /// `boot` or `user`. The welcome page words the two differently.
    source: String,
    /// Why the graph could not be created, where a create was asked for and
    /// refused. Null otherwise, including while one is in flight.
    failure: Option<Failure>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Failure {
    code: String,
    message: String,
}

impl LaunchTarget {
    fn boot(path: Option<String>) -> Self {
        LaunchTarget {
            path,
            source: "boot".into(),
            failure: None,
        }
    }

    fn user(path: String) -> Self {
        LaunchTarget {
            path: Some(path),
            source: "user".into(),
            failure: None,
        }
    }

    fn refused(path: String, code: String, message: String) -> Self {
        LaunchTarget {
            path: Some(path),
            source: "user".into(),
            failure: Some(Failure { code, message }),
        }
    }
}

/// The one name two spellings of a repository share, so the same directory
/// reached by a symlink, a relative path or a trailing slash is one entry.
fn canonical(path: &str) -> String {
    std::fs::canonicalize(path)
        .map_or_else(|_| path.to_string(), |found| found.display().to_string())
}

/// Send `payload` to the window. Scoped rather than broadcast, because the
/// page's listeners are scoped: `emit` on a window is still an app-wide emit in
/// Tauri 2, and only `emit_to` here plus a labelled target on the page's
/// `listen` make a pair.
fn emit_to_window<S: serde::Serialize + Clone>(app: &AppHandle, event: &str, payload: S) -> bool {
    app.emit_to(LABEL, event, payload).is_ok()
}

/// The bin directories a Dock launch never hears about: Homebrew's prefixes,
/// Apple Silicon's first, in the same order the CLI gets linked in.
const CHILD_BIN_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// The Bun to run the CLI on, or every path that was tried. Bun is a
/// prerequisite, not something ork ships (decisions `01M1WGV04P` and
/// `01M21P31YA`), so the chassis's whole job here is to find it and to say
/// plainly when it cannot.
fn bun_binary(app: &AppHandle) -> Result<PathBuf, Vec<String>> {
    if let Some(notice) = launch::stale_override_notice(std::env::var("ORK_NODE").ok()) {
        eprintln!("{notice}");
    }
    launch::locate_bun(
        std::env::var(launch::BUN_OVERRIDE).ok(),
        std::env::var("PATH").ok(),
        app.path().home_dir().ok().as_deref(),
        &executable,
    )
}

/// A path that names a file this process may execute.
fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

/// Resolving Bun ourselves only gets the children started: they then run `git`
/// from their own PATH, and a Dock launch hands them the LaunchServices
/// default, where that is Apple's git 2.39 — too old for the `worktree add
/// --orphan` a repository with no commits needs.
///
/// Prepended to what we inherited, never replacing it: a terminal launch keeps
/// everything it came with, and a directory already on the PATH loses nothing
/// by also winning earlier.
fn extended_path(inherited: Option<String>) -> String {
    let ours = CHILD_BIN_DIRS.join(":");
    match inherited.filter(|path| !path.is_empty()) {
        Some(inherited) => format!("{ours}:{inherited}"),
        None => ours,
    }
}

/// What every child is spawned with.
fn child_path() -> String {
    extended_path(std::env::var("PATH").ok())
}

/// The Ork home this launch means: `ORK_HOME`, else `~/.ork`.
///
/// Read from the environment rather than through Tauri, because the single
/// window is claimed before Tauri is built: the whole point of the claim is
/// that a second launch never gets as far as a window.
fn ork_home_path() -> Option<PathBuf> {
    home::home_dir(
        std::env::var("ORK_HOME").ok(),
        std::env::var("HOME").ok().map(PathBuf::from),
    )
}

/// The same directory, resolved so that two launches naming it two ways agree
/// about which home they mean. Created first: realpath answers about a
/// directory that exists.
fn canonical_home(home: &Path) -> PathBuf {
    let _ = std::fs::create_dir_all(home);
    std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf())
}

/// The bundled `resources/` directory, when this binary is running from a
/// bundle at all. Probed for the file, never `cfg(debug_assertions)`, so the
/// binary behaves the same wherever the resource actually is.
fn bundled_resources(app: &AppHandle) -> Option<PathBuf> {
    let dir = app
        .path()
        .resolve("resources", tauri::path::BaseDirectory::Resource)
        .ok()?;
    dir.is_dir().then_some(dir)
}

/// The checkout this binary was compiled in, where it still exists. `tauri
/// dev` and `cargo test` run from one; a shipped bundle does not.
fn dev_checkout() -> Option<PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    root.is_dir().then(|| root)
}

/// The build this chassis belongs to, and whether it is one that installs.
///
/// Both launches read a manifest, which is the whole point: an installed
/// chassis reads the one bundled beside its artifacts, and a development one
/// reads the checkout's, which the same `scripts/build-manifest.mjs` wrote for
/// the vite dev server and the `dist` entries the dev CLI runs from. A
/// development launch is therefore one build with one ID — not a `dev` literal
/// the daemon would refuse at the handshake (specification `01M21RJYQP`,
/// decision 4).
struct ChassisBuild {
    manifest: home::BuildManifest,
    installable: bool,
}

fn chassis_build_of(app: &AppHandle) -> ChassisBuild {
    if let Some(manifest) = bundled_resources(app).and_then(|dir| home::read_manifest(&dir)) {
        return ChassisBuild {
            manifest,
            installable: true,
        };
    }
    if let Some(manifest) = dev_checkout().and_then(|root| home::read_manifest(&root)) {
        return ChassisBuild {
            manifest,
            installable: false,
        };
    }
    ChassisBuild {
        manifest: home::BuildManifest {
            id: home::UNKNOWN_BUILD.to_string(),
            revision: home::UNKNOWN_BUILD.to_string(),
            digest: String::new(),
            built_at: String::new(),
            label: "unknown (no build manifest)".to_string(),
        },
        installable: false,
    }
}

/// The build ID of the artifact set this chassis belongs to.
fn chassis_build(app: &AppHandle) -> String {
    chassis_build_of(app).manifest.id
}

/// Install this bundle's artifacts into the Ork home, point `current` at them
/// and drop everything older than the previous build.
///
/// Runs before the first join, because the whole point is that the service this
/// window talks to comes from the same place the `ork` on PATH does. Every
/// failure is reported and swallowed: a home that could not be written is a
/// machine that still has to run, and the resolvers fall back to the bundle.
fn populate_home(app: &AppHandle) {
    let chassis = chassis_build_of(app);
    if !chassis.installable {
        return; // a checkout's artifacts are not a build anyone installs
    }
    let build = chassis.manifest.id;
    let (Some(home), Some(resources)) = (ork_home_path(), bundled_resources(app)) else {
        return;
    };
    if let Err(err) = home::populate(&home, &resources, &build) {
        eprintln!(
            "ork: could not install {build} into {}: {err}",
            home.display()
        );
        return;
    }
    if let Err(err) = home::repoint_current(&home, &build) {
        eprintln!(
            "ork: could not point {} at {build}: {err}",
            home::current_link(&home).display()
        );
        return;
    }
    // A daemon still running from a pruned directory has its script loaded
    // already, so this cannot pull the rug from under one.
    if let Err(err) = home::prune_versions(&home, &build) {
        eprintln!(
            "ork: could not prune old versions in {}: {err}",
            home.display()
        );
    }
    // This chassis starts the shared service by running the native host out of
    // this same version directory, resolved through its own build manifest and
    // never through PATH. An install that landed without one is an install this
    // window cannot join a service from.
    let host = home::service_host(&home);
    if !host.exists() {
        eprintln!(
            "ork: {} has no service host — this window will have nothing to elect a service with",
            host.display()
        );
    }
}

/// A script out of the Ork home, for a chassis that installs into it.
///
/// A development chassis — `tauri dev`, a source tree — never populates the
/// home, so it must not read from it either: the `current` it would find is
/// whatever bundled app launched last, and a dev session that ran the installed
/// CLI instead of the one in `packages/cli/dist` would be running somebody
/// else's build — and would be refused by the service, since the two are
/// different builds.
fn installed_script(app: &AppHandle, entry: fn(&Path) -> PathBuf) -> Option<PathBuf> {
    if !chassis_build_of(app).installable {
        return None;
    }
    let installed = entry(&ork_home_path()?);
    installed.exists().then_some(installed)
}

/// Where the packaged CLI comes from: the override, then the Ork home, then the
/// bundle, then the dev tree.
///
/// The home comes first because that is what the `ork` on PATH resolves
/// through, and the two agreeing is the entire point of the layout.
fn cli_script(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("ORK_CLI_JS") {
        return path.into();
    }
    if let Some(installed) = installed_script(app, home::cli_main) {
        return installed;
    }
    if let Ok(bundled) = app.path().resolve(
        "resources/cli/ork.mjs",
        tauri::path::BaseDirectory::Resource,
    ) {
        if bundled.exists() {
            return bundled;
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/cli/dist/main.js")
}

/// The native service host, resolved exactly the way the CLI entry is.
///
/// The chassis needs it for two things: electing the service, and reading the
/// service diagnostics before it restarts anything. That read must work with no
/// SQLite, no Git and no live daemon (specification `01M21RJYQP`, decision 2),
/// which is exactly what the host's `status` is — a lock probe, a file read and
/// a `kill(pid, 0)`.
///
/// `None` where this build has no host beside it: a checkout that has never run
/// cargo. The caller treats that as an unreadable marker, which suppresses
/// automatic restart, because "I could not look" is not evidence that nothing
/// happened.
fn service_host_bin(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(path) = std::env::var("ORK_SERVICE_HOST_BIN") {
        return Some(path.into());
    }
    if let Some(installed) = installed_script(app, home::service_host) {
        return Some(installed);
    }
    if let Ok(bundled) = app.path().resolve(
        "resources/host/ork-service-host",
        tauri::path::BaseDirectory::Resource,
    ) {
        if bundled.exists() {
            return Some(bundled);
        }
    }
    // A checkout has both profiles and the older one is a host from before the
    // change in hand, so the newest wins rather than a fixed order. An artifact
    // set has exactly one and nothing here changes for it.
    let mut newest: Option<(SystemTime, PathBuf)> = None;
    for profile in ["release", "debug"] {
        let built = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(profile)
            .join(home::SERVICE_HOST_BIN);
        let Ok(at) = std::fs::metadata(&built).and_then(|meta| meta.modified()) else {
            continue;
        };
        if newest.as_ref().map(|(seen, _)| at > *seen).unwrap_or(true) {
            newest = Some((at, built));
        }
    }
    newest.map(|(_, path)| path)
}

// ── the shared service ──────────────────────────────────────────────────

/// What the chassis knows about this home's service, and whether that forbids
/// bringing it back automatically.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceMarker {
    /// Could the diagnostics be read at all? False suppresses on its own.
    readable: bool,
    /// The state the host observed: `ready`, `draining`, `stopped`, …
    state: String,
    home: String,
    /// The intentional-stop sequence, where one has ever been recorded.
    sequence: Option<i64>,
    kind: Option<String>,
    reason: Option<String>,
    /// Is automatic restart suppressed until an explicit Reconnect?
    suppressed: bool,
    /// Why it could not be read, where it could not.
    note: Option<String>,
}

/// Ask the host what this home's service is doing, and decide whether an
/// automatic restart is allowed.
///
/// This is the read the specification puts *before* any automatic restart. The
/// page calls it before each retry of a dropped connection; a suppression is
/// sticky until `service_reconnect`, so a lost notification cannot un-suppress
/// it and neither can a later poll that happens to read a fresher file.
#[tauri::command]
async fn service_marker(app: AppHandle) -> ServiceMarker {
    let handle = app.clone();
    blocking(move || observe_marker(&handle))
        .await
        .unwrap_or_default()
}

/// The body of the command, on a thread that may block on a child process.
fn observe_marker(app: &AppHandle) -> ServiceMarker {
    let state: State<AppState> = app.state();
    let observed = read_service_marker(app);
    let mut remembered = state.stop_sequence.lock().unwrap();
    let mut suppressed = state.stop_suppressed.lock().unwrap();
    if service_host::suppresses(
        *remembered,
        observed.sequence,
        observed.readable,
        observed.kind.as_deref(),
        &observed.state,
    ) {
        *suppressed = true;
    }
    // Remembered only while nothing is suppressed: adopting a sequence we are
    // refusing to restart across would clear the refusal on the next poll.
    if !*suppressed {
        *remembered = observed.sequence;
    }
    ServiceMarker {
        suppressed: *suppressed,
        ..observed
    }
}

/// Explicit Reconnect: the one thing that clears a suppression.
///
/// It adopts whatever is recorded now as the sequence to watch from, so the
/// next intentional stop suppresses again. Nothing else in the chassis clears
/// these two values.
#[tauri::command]
async fn service_reconnect(app: AppHandle) -> ServiceMarker {
    let handle = app.clone();
    blocking(move || reconnect_now(&handle))
        .await
        .unwrap_or_default()
}

fn reconnect_now(app: &AppHandle) -> ServiceMarker {
    let state: State<AppState> = app.state();
    let observed = read_service_marker(app);
    *state.stop_sequence.lock().unwrap() = observed.sequence;
    *state.stop_suppressed.lock().unwrap() = false;
    ServiceMarker {
        suppressed: false,
        ..observed
    }
}

/// Run `ork-service-host status` and read its one line. No RPC, no store, and
/// nothing that needs the socket — which is the point: a home is diagnosable
/// with SQLite corrupt and Git absent.
fn read_service_marker(app: &AppHandle) -> ServiceMarker {
    let state: State<AppState> = app.state();
    let home = state.home.display().to_string();
    let Some(host) = service_host_bin(app) else {
        return ServiceMarker {
            readable: false,
            state: "unknown".into(),
            home,
            note: Some(
                "this build has no native service host beside it to read diagnostics with".into(),
            ),
            ..Default::default()
        };
    };
    let output = Command::new(&host)
        .arg("status")
        .env("PATH", child_path())
        .output();
    let Ok(output) = output else {
        return ServiceMarker {
            readable: false,
            state: "unknown".into(),
            home,
            note: Some(format!("running {}: failed", host.display())),
            ..Default::default()
        };
    };
    let printed = String::from_utf8_lossy(&output.stdout);
    let Some(doc) = last_json_line(&printed)
        .and_then(|line| serde_json::from_str::<serde_json::Value>(line).ok())
    else {
        return ServiceMarker {
            readable: false,
            state: "unknown".into(),
            home,
            note: Some("the service host said nothing this build understands".into()),
            ..Default::default()
        };
    };
    let text = |key: &str| {
        doc.get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    ServiceMarker {
        readable: true,
        state: text("state").unwrap_or_else(|| "unknown".into()),
        home: text("home").unwrap_or(home),
        sequence: doc.get("stopSequence").and_then(serde_json::Value::as_i64),
        kind: text("stopKind"),
        reason: text("stopReason"),
        suppressed: false,
        note: None,
    }
}

/// What the page needs before it can talk to anything: the loopback address,
/// and the build of the chassis handing it over.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    port: u16,
    token: String,
    build: String,
}

/// Why the window could not join a service. Carries the code, so the page can
/// tell a service that is starting from one that was stopped on purpose.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct JoinError {
    code: String,
    message: String,
}

/// Join this home's service — electing one through the native host if none is
/// running — and answer with the UI's loopback credentials.
///
/// Two children, in this order and for two different reasons.
///
/// **The host elects.** It is the only thing that takes the home lock, and it
/// is handed the intentional-stop sequence this window remembers so that the
/// comparison happens again *under that lock*, before anything is spawned: a
/// stop that landed between our read and the election must suppress the launch
/// it would otherwise have raced (specification `01M21RJYQP`, decision 2).
///
/// **The CLI hands over the credentials.** It runs on Bun, connects over the
/// private socket and prints one JSON line. The chassis does not open that
/// socket, and there is no code here that could: the elected daemon's stdout is
/// a log file, so the bearer cannot ride there either, which is why this
/// exchange exists at all (decision 4, and testing gate 13).
fn join_service(app: &AppHandle) -> Result<Bootstrap, JoinError> {
    let state: State<AppState> = app.state();
    let build = chassis_build(app);
    if *state.stop_suppressed.lock().unwrap() {
        return Err(JoinError {
            code: service_host::ORK_INTENTIONAL_STOP.into(),
            message: "this window is not restarting the service on its own — Reconnect to try"
                .into(),
        });
    }
    let bun = bun_binary(app).map_err(|probed| JoinError {
        code: ORK_NO_BUN.into(),
        message: no_bun_message(&probed),
    })?;
    let Some(host) = service_host_bin(app) else {
        return Err(JoinError {
            code: service_host::ORK_SERVICE_HOST.into(),
            message: "this build ships no native service host, so it has nothing to elect a \
                      service with"
                .into(),
        });
    };

    let target = state.target.lock().unwrap().path.clone();
    let remembered = *state.stop_sequence.lock().unwrap();
    let mut election = Command::new(&host);
    election
        .arg("start")
        .arg("--bun")
        .arg(&bun)
        .env("PATH", child_path());
    if let Some(repo) = &target {
        election.arg("--repo").arg(repo);
    }
    if let Some(sequence) = remembered {
        election.arg("--stop-sequence").arg(sequence.to_string());
    }
    let report = run_child(&mut election, &host)?;
    let doc = last_json_line(&report)
        .and_then(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .ok_or_else(|| JoinError {
            code: service_host::ORK_SERVICE_HOST.into(),
            message: "the service host said nothing this build understands".into(),
        })?;
    if let Some(error) = doc.get("error") {
        let code = error
            .get("code")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(service_host::ORK_SERVICE_HOST)
            .to_string();
        let message = error
            .get("message")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("the service host refused to start a service")
            .to_string();
        // The one refusal that is not a retry: somebody stopped this service on
        // purpose after we last looked, and only Reconnect gets past it.
        if code == service_host::ORK_INTENTIONAL_STOP {
            *state.stop_suppressed.lock().unwrap() = true;
        }
        return Err(JoinError { code, message });
    }
    let observed = doc
        .get("state")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    if observed != "ready" {
        return Err(JoinError {
            code: service_host::ORK_SERVICE_STARTING.into(),
            message: format!("the ork service for this home is {observed}"),
        });
    }

    let mut credentials = Command::new(&bun);
    credentials.arg(cli_script(app)).env("PATH", child_path());
    if let Some(repo) = &target {
        credentials.arg("--repo").arg(repo);
    }
    credentials.arg("ui-credentials");
    let printed = run_child(&mut credentials, &bun)?;
    match classify_credentials(last_json_line(&printed)) {
        Credentials::Ok(UiEndpoint { port, token }) => {
            // A join that worked is a baseline: from here on, a marker newer
            // than this one is a stop this window must not restart across.
            let seen = read_service_marker(app);
            if !*state.stop_suppressed.lock().unwrap() {
                *state.stop_sequence.lock().unwrap() = seen.sequence;
            }
            Ok(Bootstrap { port, token, build })
        }
        Credentials::Failure { code, message } => Err(JoinError { code, message }),
    }
}

/// Run one child to completion, bounded, answering its stdout.
///
/// Both children print one line and exit; a child that does neither is a child
/// that has wedged, and the deadline is what keeps this window from wedging
/// with it. Their stderr is forwarded rather than swallowed, because a failure
/// nobody can see is a failure nobody can fix.
fn run_child(command: &mut Command, what: &Path) -> Result<String, JoinError> {
    let spawned = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        // ENOENT still reaches here when an override names a binary that is not
        // there: the override is obeyed, not validated away.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(JoinError {
                code: ORK_NO_BUN.into(),
                message: no_bun_message(&[what.display().to_string()]),
            })
        }
        Err(err) => {
            return Err(JoinError {
                code: ORK_SERVICE.into(),
                message: format!("running {}: {err}", what.display()),
            })
        }
    };
    let deadline = std::time::Instant::now() + CHILD_DEADLINE;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(JoinError {
                    code: ORK_SERVICE.into(),
                    message: format!(
                        "{} did not answer within {}s",
                        what.display(),
                        CHILD_DEADLINE.as_secs()
                    ),
                });
            }
            Err(err) => {
                return Err(JoinError {
                    code: ORK_SERVICE.into(),
                    message: format!("waiting for {}: {err}", what.display()),
                })
            }
        }
    }
    let output = child.wait_with_output().map_err(|err| JoinError {
        code: ORK_SERVICE.into(),
        message: format!("reading {}: {err}", what.display()),
    })?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        eprint!("{stderr}");
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Where the page gets its loopback endpoint. Asked once per connection attempt
/// — including every retry — so that a window coming back after a drop elects
/// again rather than reusing credentials from a service that is gone.
#[tauri::command]
async fn daemon_endpoint(app: AppHandle) -> Result<Bootstrap, JoinError> {
    let handle = app.clone();
    blocking(move || join_service(&handle))
        .await
        .unwrap_or_else(|| {
            Err(JoinError {
                code: ORK_SERVICE.into(),
                message: "the chassis could not run the join".into(),
            })
        })
}

/// Run `work` off the async runtime, because it waits on child processes.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(work).await.ok()
}

/// One ClientPersistence request from the page: this device's open graphs,
/// selection, preferences or a graph's view (`01M44WRCFC`).
///
/// Runs the CLI's `device-state bridge` on a blocking thread; no service is
/// elected or contacted, so it answers with the daemon down. A rejection
/// means nothing was confirmed saved, and the page keeps the save pending.
#[tauri::command]
async fn device_state(
    app: AppHandle,
    request: serde_json::Value,
) -> Result<serde_json::Value, device_state::BridgeError> {
    let handle = app.clone();
    let answered = blocking(move || run_device_state(&handle, &request)).await;
    answered.unwrap_or_else(|| Err(device_state::unfinished()))
}

/// The body of the command, on a thread that may block on a child process.
fn run_device_state(
    app: &AppHandle,
    request: &serde_json::Value,
) -> Result<serde_json::Value, device_state::BridgeError> {
    let bun = match bun_binary(app) {
        Ok(bun) => bun,
        Err(probed) => return Err(device_state::no_bun(no_bun_message(&probed))),
    };
    device_state::run(&bun, &cli_script(app), &child_path(), request)
}

/// **Test-only**: the device-state graph associations this chassis was
/// launched with (`ORK_TEST_DEVICE_STATE_ASSOCIATIONS`), or none. Only these
/// move the page's arrangement off the daemon adapter.
#[tauri::command]
fn device_state_test_associations() -> Option<serde_json::Value> {
    device_state::test_associations(std::env::var(device_state::TEST_ASSOCIATIONS_ENV).ok())
}

// ── migrated graphs (`01M44WRMWZ`) ──────────────────────────────────────

/// One graph request from the page for a migrated graph: a read, a recorded
/// write, a receipt, a durable draft step, or the device's routing and mode.
///
/// Runs the CLI's `remote-graph bridge` on a blocking thread. That process
/// looks the key up in the OS credential store and makes the authenticated
/// call; the page gets the service's answer and never the key. No local
/// service is elected or contacted, and a failure is the answer — the
/// rejection is the CLI's whole error object (code, outcome, operation ID,
/// receipt), or the bridge's own `ORK_REMOTE_BRIDGE` when it gave none.
#[tauri::command]
async fn remote_graph(
    app: AppHandle,
    request: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let handle = app.clone();
    let answered = blocking(move || run_remote_graph(&handle, &request)).await;
    answered.unwrap_or_else(|| {
        let failed = remote_graph::unfinished();
        Err(serde_json::json!({ "code": failed.code, "message": failed.message }))
    })
}

fn run_remote_graph(
    app: &AppHandle,
    request: &serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let bun = match bun_binary(app) {
        Ok(bun) => bun,
        Err(probed) => {
            let failed = remote_graph::no_bun(no_bun_message(&probed));
            return Err(serde_json::json!({ "code": failed.code, "message": failed.message }));
        }
    };
    remote_graph::run(&bun, &cli_script(app), &child_path(), request)
}

/// The event a stream's lines reach the page on, scoped to this window.
const REMOTE_STREAM_EVENT: &str = "ork:remote-stream";

#[derive(Clone, serde::Serialize)]
struct RemoteStreamLine {
    stream: u64,
    line: String,
}

/// Open one stream connection on a profile: a `remote-graph stream` process
/// that holds the key, the single-use ticket and the WebSocket. Its frames
/// arrive on `ork:remote-stream`, tagged with the number this answers.
#[tauri::command]
async fn remote_stream_open(
    app: AppHandle,
    streams: State<'_, Arc<remote_graph::Streams>>,
    profile_id: String,
) -> Result<u64, remote_graph::BridgeError> {
    let bun = bun_binary(&app).map_err(|probed| remote_graph::no_bun(no_bun_message(&probed)))?;
    let handle = app.clone();
    let deliver = move |stream: u64, line: String| {
        let payload = RemoteStreamLine { stream, line };
        emit_to_window(&handle, REMOTE_STREAM_EVENT, payload);
    };
    let script = cli_script(&app);
    let streams = Arc::clone(streams.inner());
    streams.open(&bun, &script, &child_path(), &profile_id, deliver)
}

/// Hand a subscribe or unsubscribe frame to a stream.
#[tauri::command]
fn remote_stream_send(
    streams: State<'_, Arc<remote_graph::Streams>>,
    stream: u64,
    frame: serde_json::Value,
) -> Result<(), remote_graph::BridgeError> {
    streams.send(stream, &frame)
}

/// End a stream connection. Idempotent; the process is this window's own.
#[tauri::command]
async fn remote_stream_close(
    streams: State<'_, Arc<remote_graph::Streams>>,
    stream: u64,
) -> Result<(), ()> {
    let streams = Arc::clone(streams.inner());
    blocking(move || streams.close(stream)).await;
    Ok(())
}

// ── local zoom and native actions for migrated graphs (`01M44WRW8H`) ────

/// Carries one local navigation to the page: service, graph and node IDs, the
/// form and the navigation ID — never a path.
const LOCAL_NAV_EVENT: &str = "ork:local-navigate";

/// Hand every waiting `ork zoom` request to the page, answer the ones this
/// window will not act on, and forget delivered ones past their deadline.
///
/// Only the window holding the local navigation lock takes requests: without
/// it, no CLI would have written one.
fn take_navigations(app: &AppHandle) {
    let state: State<AppState> = app.state();
    if state.nav_lock.lock().unwrap().is_none() {
        return;
    }
    let now = std::time::Instant::now();
    state.nav_pending.expire(now);
    for taken in local_nav::take(&state.home) {
        match taken {
            local_nav::Taken::Navigate(navigation) => {
                state.nav_pending.deliver(&navigation.navigation, now);
                let id = navigation.navigation.clone();
                if !emit_to_window(app, LOCAL_NAV_EVENT, navigation) {
                    // Not delivered, so this is known: nothing moved.
                    state.nav_pending.settle(&id, now);
                    let _ = local_nav::answer(
                        &state.home,
                        &id,
                        "refused",
                        Some("the ork window has no page to navigate yet"),
                    );
                }
            }
            local_nav::Taken::Invalid { navigation, reason } => {
                let _ = local_nav::answer(&state.home, &navigation, "invalid", Some(&reason));
            }
        }
    }
}

/// The page's answer to a local navigation it was handed: navigated, refused
/// or invalid, with its reason. Accepted only for a navigation this window
/// delivered, once, within the deadline — anything else writes nothing.
#[tauri::command]
fn local_navigation_answer(
    state: State<AppState>,
    navigation: String,
    outcome: String,
    reason: Option<String>,
) -> Result<(), String> {
    if !local_nav::OUTCOMES.contains(&outcome.as_str()) {
        return Err(format!("'{outcome}' is not a navigation outcome"));
    }
    if !state
        .nav_pending
        .settle(&navigation, std::time::Instant::now())
    {
        return Err("no navigation with that ID is waiting for this window's answer".into());
    }
    local_nav::answer(&state.home, &navigation, &outcome, reason.as_deref())
        .map_err(|err| format!("the answer could not be left for the CLI: {err}"))
}

/// The terminal for a window on migrated graphs.
///
/// A shell the window already has is the window's, and it is returned as it
/// is: graph navigation never moves, restarts or refuses it. A new one opens
/// only in the checkout this device associates with the graph on screen —
/// checked through the CLI's own routing before anything starts — and
/// otherwise the answer is `ORK_NATIVE_UNAVAILABLE` with the reason. There is
/// no fallback to the launch directory or the user's home for a migrated
/// graph, and nothing is ever asked of the service.
#[tauri::command]
async fn direct_terminal_endpoint(
    app: AppHandle,
    terminal: State<'_, Terminal>,
    graph: Option<native_actions::DirectGraph>,
    checkout: Option<String>,
    shell: Option<String>,
) -> Result<terminal::Endpoint, native_actions::Unavailable> {
    if let Some(endpoint) = terminal.existing(LABEL) {
        return Ok(endpoint);
    }
    let handle = app.clone();
    let verified = blocking(move || {
        native_actions::verified_checkout(
            graph.as_ref(),
            checkout.as_deref(),
            |request| match bun_binary(&handle) {
                Ok(bun) => remote_graph::run(&bun, &cli_script(&handle), &child_path(), request),
                Err(probed) => Err(serde_json::json!({ "message": no_bun_message(&probed) })),
            },
            |path| Path::new(path).is_dir(),
        )
    })
    .await
    .unwrap_or_else(|| {
        Err(native_actions::Unavailable {
            code: native_actions::ORK_NATIVE_UNAVAILABLE.into(),
            message:
                "the chassis could not check the checkout association; no terminal was started"
                    .into(),
        })
    })?;
    let mode = terminal::ShellMode::parse(shell.as_deref());
    terminal
        .endpoint(
            LABEL,
            terminal::Launch {
                cwd: Some(verified),
                mode,
                path: child_path(),
            },
        )
        .map_err(|message| native_actions::Unavailable {
            code: "ORK_TERMINAL".into(),
            message,
        })
}

// ── the repository this window shows ────────────────────────────────────

#[tauri::command]
fn launch_target(state: State<AppState>) -> LaunchTarget {
    state.target.lock().unwrap().clone()
}

/// Point the window at `target`, immediately.
///
/// There is no flush before it any more, and that is the switcher's doing: an
/// Open no longer *replaces* the repository this window is showing, it adds one
/// to the list the page is holding. Nothing is closed, so there is nothing to
/// save first — "navigation switches immediately; pending drafts continue
/// saving through their original registration and handle acquisition"
/// (specification `01M21RJYQP`, decision 7). What a repository *close* flushes
/// is that repository's drafts, and the page orders that itself.
fn switch_to(window: &WebviewWindow, target: LaunchTarget) -> Result<(), String> {
    let app = window.app_handle().clone();
    let state: State<AppState> = app.state();
    if *state.quitting.lock().unwrap() {
        return Err(BUSY.to_string());
    }
    apply_target(&app, target);
    Ok(())
}

/// Record the target and tell the page. Recorded before it is announced, so a
/// page that asks the moment it hears finds the same answer.
fn apply_target(app: &AppHandle, target: LaunchTarget) {
    {
        let state: State<AppState> = app.state();
        *state.target.lock().unwrap() = target.clone();
    }
    // Recorded on a repository the window is actually being pointed at, and not
    // on one whose graph could not be made: a list of those is a list of dead
    // ends.
    if let (Some(path), None) = (&target.path, &target.failure) {
        note_opened(app, path);
    }
    emit_to_window(app, TARGET_EVENT, &target);
}

#[tauri::command]
fn open_repo(window: WebviewWindow, path: String) -> Result<(), String> {
    switch_to(&window, LaunchTarget::user(canonical(&path)))
}

/// Create the graph in `path`, then show it — the whole of "I have a repo and
/// no graph" without a terminal. With `create_repo`, the same flow one rung
/// lower: `git init` in `path` first, which is the whole of "I have a folder".
///
/// The graph itself is created by the packaged CLI, through the elected
/// service: no production init helper opens a store any more (specification
/// `01M21RJYQP`, decision 1), which also means the repository lock is taken and
/// the Git children are fenced exactly as they are for every other write.
///
/// `git init` stays here, and only here. It runs before there is a repository
/// at all, so there is no repository lock for it to be fenced by and nothing
/// for it to race; and it is the user's answer to an offer that named both
/// acts, never inferred from a failure.
#[tauri::command]
fn init_repo(window: WebviewWindow, path: String, create_repo: bool) -> Result<(), String> {
    let app = window.app_handle().clone();
    {
        let state: State<AppState> = app.state();
        if *state.quitting.lock().unwrap() {
            return Err(BUSY.to_string());
        }
    }
    std::thread::spawn(move || {
        let outcome = run_init(&app, &path, create_repo);
        let target = match outcome {
            InitOutcome::Created => LaunchTarget::user(canonical(&path)),
            InitOutcome::Failed { code, message } => LaunchTarget::refused(path, code, message),
        };
        apply_target(&app, target);
    });
    Ok(())
}

fn run_init(app: &AppHandle, repo: &str, create_repo: bool) -> InitOutcome {
    let bun = match bun_binary(app) {
        Ok(bun) => bun,
        Err(probed) => {
            return InitOutcome::Failed {
                code: ORK_NO_BUN.into(),
                message: no_bun_message(&probed),
            }
        }
    };
    if create_repo {
        // Only where there is no repository to be inside: run in a
        // subdirectory of one, `git init` would nest a second repository under
        // it, and the graph the user asked for belongs on the one they are in.
        let inside = Command::new("git")
            .current_dir(repo)
            .args(["rev-parse", "--show-toplevel"])
            .env("PATH", child_path())
            .stdin(Stdio::null())
            .output()
            .map(|done| done.status.success())
            .unwrap_or(false);
        if !inside {
            let made = Command::new("git")
                .current_dir(repo)
                .arg("init")
                .env("PATH", child_path())
                .stdin(Stdio::null())
                .output();
            match made {
                Ok(done) if !done.status.success() => {
                    return InitOutcome::Failed {
                        code: ORK_SERVICE.into(),
                        message: String::from_utf8_lossy(&done.stderr).trim().to_string(),
                    }
                }
                Err(err) => {
                    return InitOutcome::Failed {
                        code: ORK_SERVICE.into(),
                        message: format!("running git init in {repo}: {err}"),
                    }
                }
                Ok(_) => {}
            }
        }
    }
    match Command::new(bun)
        .arg(cli_script(app))
        .args(init_args(repo))
        .env("PATH", child_path())
        .stdin(Stdio::null())
        .output()
    {
        Ok(done) => {
            let stderr = String::from_utf8_lossy(&done.stderr);
            eprint!("{stderr}");
            classify_init(
                &String::from_utf8_lossy(&done.stdout),
                &stderr,
                done.status.success(),
            )
        }
        Err(err) => InitOutcome::Failed {
            code: ORK_SERVICE.into(),
            message: format!("running the ork CLI: {err}"),
        },
    }
}

/// The folder picker for the welcome page's own Choose…. The page opens what
/// comes back through `open_repo`, so a cancel is a no-op it never hears about.
#[tauri::command]
async fn pick_repo(app: AppHandle) -> Option<String> {
    pick_folder(&app)
}

// ── the window ──────────────────────────────────────────────────────────

/// Bring the window forward.
fn focus(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// A second launch for this home arrived. Focus, count it as Reconnect if this
/// window had stopped retrying, and take its Open target.
///
/// Reconnect first, and unconditionally on a suppressed window: "if that window
/// is suppressed after an intentional stop, the second launch counts as
/// Reconnect: it clears the suppression and runs the normal election"
/// (specification `01M21RJYQP`, decision 7). Somebody launching the app again
/// is asking for it to work, which is the same ask the button makes.
fn forwarded(app: &AppHandle, request: OpenRequest) {
    focus(app);
    let suppressed = {
        let state: State<AppState> = app.state();
        let held = *state.stop_suppressed.lock().unwrap();
        held
    };
    if suppressed {
        reconnect_now(app);
        emit_to_window(app, RECONNECT_EVENT, ());
    }
    if let Some(path) = request.path {
        let Some(window) = app.get_webview_window(LABEL) else {
            return;
        };
        let _ = switch_to(&window, LaunchTarget::user(canonical(&path)));
    }
}

/// The page's needs-me count, or the danger glyph for a service connection that
/// is down.
///
/// The chassis knows nothing about the graph — it is handed a number it does
/// not understand. What it does with the number is the part the page cannot do:
/// the macOS Dock badge belongs to the application, not to a document.
#[tauri::command]
fn set_badge(app: AppHandle, badge: Badge, state: State<AppState>) {
    *state.badge.lock().unwrap() = Some(badge);
    apply_badge(&app);
}

fn apply_badge(app: &AppHandle) {
    let shown = {
        let state: State<AppState> = app.state();
        let badge = *state.badge.lock().unwrap();
        window::badge_shown(badge)
    };
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let _ = match shown {
        Some(Badge::Offline) => window.set_badge_label(Some("!".into())),
        Some(Badge::Count(count)) => window.set_badge_count(Some(i64::from(count))),
        // A total that is only part of the answer is drawn as one: a plain
        // number would tell the reader it was all of it (specification
        // `01M21RJYQP`, decision 7).
        Some(Badge::Partial(count)) => window.set_badge_label(Some(window::partial_label(count))),
        None => window.set_badge_count(None),
    };
}

/// Where the page reaches the chassis-owned PTY: a loopback ws URL carrying a
/// bearer token, exactly the bootstrap shape `daemon_endpoint` has.
///
/// The shell starts on the first ask and outlives every reload after it, which
/// is the whole reason it lives here rather than in the webview. The returned
/// URL is a secret: it goes to the caller and nowhere else.
#[tauri::command]
fn terminal_endpoint(
    app: AppHandle,
    state: State<AppState>,
    terminal: State<Terminal>,
    selected: Option<String>,
    shell: Option<String>,
) -> Result<terminal::Endpoint, String> {
    let home = app
        .path()
        .home_dir()
        .ok()
        .map(|home| home.display().to_string());
    let cwd = terminal_cwd(
        state.launch_checkout.as_deref(),
        selected.as_deref(),
        home.as_deref(),
        |path| Path::new(path).is_dir(),
    );
    // The page's stored preference decides what a NEW shell is; an existing
    // one is what it is, and the endpoint says which.
    let mode = terminal::ShellMode::parse(shell.as_deref());
    terminal.endpoint(
        LABEL,
        terminal::Launch {
            cwd,
            mode,
            path: child_path(),
        },
    )
}

/// Where a new window lifetime's login shell opens: "the valid explicit launch
/// checkout, otherwise the selected available checkout, otherwise the user's
/// home" (specification `01M21RJYQP`, decision 7).
///
/// *Valid* is the word doing the work in the first two: a launch target that is
/// not a directory any more — a repository that moved, a path typed wrong — is
/// not somewhere a shell can open, and falling through to the selected
/// repository is better than a shell that inherits whatever directory the Dock
/// launched this process in. `exists` is injected so the rule can be pinned
/// without a filesystem.
fn terminal_cwd(
    launch: Option<&str>,
    selected: Option<&str>,
    home: Option<&str>,
    exists: impl Fn(&str) -> bool,
) -> Option<String> {
    [launch, selected, home]
        .into_iter()
        .flatten()
        .find(|path| !path.is_empty() && exists(path))
        .map(str::to_string)
}

/// The page reports what became of flush ask `generation`.
///
/// A report naming an ask that is not the one in flight is from an operation
/// something else has since superseded, or from a quit the reader already
/// cancelled: it resolves nothing.
#[tauri::command]
fn drafts_flushed(app: AppHandle, generation: u64, report: FlushReport, state: State<AppState>) {
    {
        let flush = state.flush.lock().unwrap();
        match &flush.current {
            Some(op) if op.generation == generation => {}
            _ => return,
        }
    }
    // Off this thread: `app.exit` is dispatched through the event loop and must
    // not be issued from a command running on it, and the native question below
    // blocks the thread it is shown from.
    std::thread::spawn(move || finish_flush(&app, generation, Some(report)));
}

/// The page asks to quit — the Retry on its own blocked-quit banner.
///
/// The same path Cmd-Q takes, deliberately: a Retry is not "finish the quit I
/// refused", it is a fresh ask that flushes again and can be refused again. The
/// alternative would be a chassis holding a half-finished quit while the reader
/// copies text out of a recovery row, and an Open refused for as long as they
/// take over it.
#[tauri::command]
fn quit_window(app: AppHandle) {
    std::thread::spawn(move || {
        // Refused means an ask is already in flight, which is the answer the
        // reader wanted anyway. Never an exit: a Retry that quit *without*
        // flushing would be the discard they did not choose.
        let _ = request_quit(&app);
    });
}

/// The reader chose Quit and discard, at the banner that told them what was
/// unsaved.
///
/// The page has already dropped what it was holding — that is all discard is,
/// "discard applies to remaining in-memory state only and does not undo
/// acknowledged graph/SQLite writes" (specification `01M21RJYQP`, decision 7) —
/// so there is nothing left here but to end the shell and go. Nothing is asked
/// of the daemon: it, and every CLI operation it has accepted, outlive this
/// window.
#[tauri::command]
fn quit_discarding(app: AppHandle) {
    std::thread::spawn(move || go(&app));
}

/// Ask the webview to save what it is holding, and answer whether the caller
/// should hold the window open for it.
///
/// macOS deallocates the WKWebView on window close and on Cmd-Q without ever
/// dispatching `beforeunload` or `pagehide`, so the page gets no teardown hook
/// of its own — unsaved body text would simply go. This is the hook: the ask
/// goes out, the page saves over ordinary RPC (the window is still alive, so it
/// can wait for the daemon), and it reports back naming this ask.
///
/// One window holds many repositories now, so what the page flushes on this ask
/// is every one of them plus the window's own pending view state, and the
/// report says whether all of it landed.
fn request_flush(window: &WebviewWindow) -> bool {
    let app = window.app_handle().clone();
    let state: State<AppState> = app.state();
    let mut flush = state.flush.lock().unwrap();
    if flush.current.is_some() {
        return false; // already asked — this attempt goes through
    }
    flush.generation += 1;
    let generation = flush.generation;
    flush.current = Some(FlushOp { generation });
    drop(flush);
    let asked = emit_to_window(&app, FLUSH_EVENT, generation);
    // The timer runs even when the emit failed: a page the ask cannot reach is
    // a silent page, and silence is answered by asking the reader.
    std::thread::spawn(move || {
        std::thread::sleep(FLUSH_GRACE);
        finish_flush(&app, generation, None);
    });
    asked
}

/// Ask the page to save, and answer whether the caller should hold the exit.
///
/// Nothing is ever cleared on the way out: `app.exit` re-enters through
/// `ExitRequested`, and that re-entry passing straight through is what lets the
/// app actually go. A *refused* quit is cleared, though — `finish_flush` puts
/// the window back the way it was, so the reader can go on working, fix what
/// could not be saved, and ask again.
///
/// The daemon is not signalled, here or anywhere. "Successful closure ends the
/// terminal shell and disconnects subscriptions, not the daemon" (specification
/// `01M21RJYQP`, decision 7): a CLI sync in flight goes on running, and so do
/// the agents.
fn request_quit(app: &AppHandle) -> bool {
    {
        let state: State<AppState> = app.state();
        let mut quitting = state.quitting.lock().unwrap();
        if *quitting {
            return false;
        }
        *quitting = true;
    }
    let Some(window) = app.get_webview_window(LABEL) else {
        return false;
    };
    // There is no timer behind this one any more. The old handshake exited when
    // the grace ran out whatever the page had managed to save; the window now
    // goes only when something says it may.
    request_flush(&window)
}

/// End the shell and exit. The one way out, from every path that has decided.
///
/// `quitting` is raised first and never lowered again: `app.exit` re-enters
/// through `ExitRequested`, and that re-entry finding a quit already under way
/// is what lets it pass straight through instead of asking the page to flush a
/// second time.
fn go(app: &AppHandle) {
    {
        let state: State<AppState> = app.state();
        *state.quitting.lock().unwrap() = true;
    }
    let terminal: State<Terminal> = app.state();
    terminal.close(LABEL);
    app.exit(0);
}

/// Resolve flush ask `generation`, if it is still the ask in flight — the
/// report and the grace timer both land here, and whichever comes second finds
/// the operation gone and stands down.
fn finish_flush(app: &AppHandle, generation: u64, report: Option<FlushReport>) {
    {
        let state: State<AppState> = app.state();
        let mut flush = state.flush.lock().unwrap();
        match &flush.current {
            Some(op) if op.generation == generation => {}
            _ => return,
        }
        flush.current = None;
    }
    match after_flush(report) {
        AfterFlush::Go => go(app),
        AfterFlush::Stay => {
            // The page is showing the reader what is unsaved, with its own
            // Retry and Quit-and-discard. Nothing to add here but the window.
            let state: State<AppState> = app.state();
            *state.quitting.lock().unwrap() = false;
        }
        AfterFlush::Ask => {
            {
                let state: State<AppState> = app.state();
                *state.quitting.lock().unwrap() = false;
            }
            if ask_about_a_silent_page(app) {
                go(app);
            }
        }
    }
}

/// The window did not answer. Ask the reader, natively, because the page that
/// would have drawn the question is the thing that is not answering.
///
/// True when they chose to go anyway. `blocking_show` is why this is only ever
/// called from a spawned thread: it runs a modal loop.
fn ask_about_a_silent_page(app: &AppHandle) -> bool {
    app.dialog()
        .message(
            "The window has not confirmed that your unsaved text and window arrangement were \
             saved. Quitting now may lose anything typed since the last save.",
        )
        .title("Ork is not answering")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Quit and discard".to_string(),
            "Keep the window open".to_string(),
        ))
        .blocking_show()
}

// ── installing the CLI ──────────────────────────────────────────────────

/// Will `dir` take a file? Asked by writing one, because existence is not the
/// question: /usr/local/bin is there on every mac and root-owned on most.
fn probe(dir: &Path) -> Probe {
    let probe = dir.join(".ork-install-probe");
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            Probe::Writable
        }
        Err(_) if dir.is_dir() => Probe::Present,
        Err(_) => Probe::Missing,
    }
}

/// What holds the name, without following it — a link to a CLI that has since
/// moved is still a link, and replacing it is the repair.
fn occupant(path: &Path) -> Occupant {
    match std::fs::symlink_metadata(path) {
        Ok(found) if found.file_type().is_symlink() => Occupant::Symlink,
        Ok(_) => Occupant::Other,
        Err(_) => Occupant::Nothing,
    }
}

/// Put `ork` on the user's PATH: write the shim into the Ork home, then link to
/// *it* from the first bin directory that will take a write.
fn install_cli(app: &AppHandle) -> Outcome {
    let Some(home) = ork_home_path() else {
        return Outcome::Failed {
            message: "there is no home directory to install ork into".into(),
        };
    };
    let target = match home::write_shim(&home) {
        Ok(path) => path,
        Err(err) => {
            return Outcome::Failed {
                message: format!("writing {}: {err}", home::shim_path(&home).display()),
            }
        }
    };
    if !home::current_link(&home).exists() {
        let unstamped = !chassis_build_of(app).installable;
        return Outcome::Failed {
            message: if unstamped {
                format!(
                    "This is an unbundled build, so it has nothing to install into {}.\n\n\
                     Run a bundled ork, or link the CLI from the source tree yourself.",
                    home::versions_dir(&home).display()
                )
            } else {
                format!(
                    "Nothing is installed in {} yet — this build could not be copied there \
                     on launch.\n\nRelaunch ork and try again.",
                    home.display()
                )
            },
        };
    }

    let probes: Vec<(&str, Probe)> = BIN_DIRS
        .iter()
        .map(|dir| (*dir, probe(Path::new(dir))))
        .collect();
    let dest = match install::plan(&target, &probes) {
        Plan::ByHand { command } => return Outcome::ByHand { command },
        Plan::Link { dest } => dest,
    };
    match install::placement(occupant(&dest)) {
        Placement::Refuse => return Outcome::Occupied { dest },
        Placement::Replace => {
            if let Err(err) = std::fs::remove_file(&dest) {
                return Outcome::Failed {
                    message: format!("removing {}: {err}", dest.display()),
                };
            }
        }
        Placement::Create => {}
    }
    match std::os::unix::fs::symlink(&target, &dest) {
        Ok(()) => Outcome::Linked { dest, target },
        Err(err) => Outcome::Failed {
            message: format!("linking {}: {err}", dest.display()),
        },
    }
}

// ── recents and the menu bar ────────────────────────────────────────────

/// Where the recents document lives. The chassis is its only writer.
fn recents_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(recents::FILE))
}

fn read_recents(app: &AppHandle) -> Vec<Recent> {
    let Some(file) = recents_file(app) else {
        return Vec::new();
    };
    recents::parse(&std::fs::read_to_string(file).unwrap_or_default())
}

/// Replace the document: a temp file beside it, then a rename over it.
fn write_recents(app: &AppHandle, repos: &[Recent]) {
    let Some(file) = recents_file(app) else {
        return;
    };
    let Some(dir) = file.parent() else { return };
    let Ok(json) = serde_json::to_string_pretty(&recents::document(repos)) else {
        return;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let temp = file.with_extension("json.tmp");
    if std::fs::write(&temp, json).is_err() {
        return;
    }
    if std::fs::rename(&temp, &file).is_err() {
        let _ = std::fs::remove_file(&temp);
    }
}

/// Record a repository the window is being pointed at.
fn note_opened(app: &AppHandle, path: &str) {
    let path = canonical(path);
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    let name = recents::repo_name(&path);
    let entry = Recent {
        path,
        name,
        last_opened: recents::iso8601(seconds),
    };
    write_recents(app, &recents::upsert(read_recents(app), entry));
    let _ = install_menu(app);
}

#[tauri::command]
fn recent_repos(app: AppHandle) -> Vec<recents::Entry> {
    recents::flag(&read_recents(&app), |path| Path::new(path).exists())
}

/// Drop `path` and answer with what is left.
#[tauri::command]
fn remove_recent(app: AppHandle, path: String) -> Vec<recents::Entry> {
    let repos = recents::remove(read_recents(&app), &path);
    write_recents(&app, &repos);
    let _ = install_menu(&app);
    recents::flag(&repos, |path| Path::new(path).exists())
}

/// The native folder picker, shown and waited on. Blocking, so it is called
/// from a spawned thread and never from the event loop.
fn pick_folder(app: &AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("Open Repo")
        .blocking_pick_folder()
        .and_then(|picked| picked.into_path().ok())
        .map(|path| path.display().to_string())
}

/// One Open Recent submenu, built from items that already carry their ids.
fn recents_submenu(
    app: &AppHandle,
    title: &str,
    items: Vec<menu::RecentItem>,
) -> tauri::Result<tauri::menu::Submenu<Wry>> {
    let entries: Vec<MenuItem<Wry>> = items
        .into_iter()
        .map(|entry| MenuItemBuilder::with_id(entry.id, entry.label).build(app))
        .collect::<tauri::Result<_>>()?;
    let listed: Vec<&dyn IsMenuItem<Wry>> = entries
        .iter()
        .map(|entry| entry as &dyn IsMenuItem<Wry>)
        .collect();
    SubmenuBuilder::new(app, title)
        .enabled(!listed.is_empty())
        .items(&listed)
        .build()
}

fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let install =
        MenuItemBuilder::with_id("ork-install-cli", "Install 'ork' command in PATH").build(app)?;
    // Disabled on purpose: it is a label, not a command.
    let build = MenuItemBuilder::with_id(
        "ork-build",
        home::menu_label(chassis_build_of(app).manifest.shown()),
    )
    .enabled(false)
    .build(app)?;
    let quit = MenuItemBuilder::with_id("ork-quit", "Quit ork")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "ork")
        .item(&build)
        .separator()
        .item(&install)
        .separator()
        .hide()
        .hide_others()
        .separator()
        .item(&quit)
        .build()?;

    // One Open verb, and one Open Recent. The new-window entries went with the
    // multi-window model (specification `01M21RJYQP`, decision 7): every
    // repository opens into the one window this home has.
    let open = MenuItemBuilder::with_id("ork-open-repo", "Open Repo…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let repos = read_recents(app);
    let recent = recents_submenu(app, "Open Recent", menu::recent_items(&repos))?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&open)
        .separator()
        .item(&recent)
        .build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .close_window()
        .build()?;
    app.set_menu(
        MenuBuilder::new(app)
            .items(&[&app_menu, &file, &edit, &window])
            .build()?,
    )?;
    Ok(())
}

fn main() {
    // Before Tauri, because the whole point is that a second launch never gets
    // as far as a window: one window per canonical Ork home (specification
    // `01M21RJYQP`, decision 7). A home this launch cannot even claim is one it
    // runs in anyway — a chassis that refused to start because it could not
    // take a lock would be worse than two windows.
    let home = ork_home_path().map(|home| canonical_home(&home));
    let target = boot_repo(
        std::env::var("ORK_REPO").ok(),
        std::env::current_dir().ok().as_deref(),
    );
    let held = match &home {
        Some(home) => match single::claim_window(home) {
            Ok(Some(lock)) => Some(lock),
            Ok(None) => {
                // Somebody else owns this home's window. Hand over the target
                // and go: focusing and forwarding are the holder's to do, and
                // it can do both while the daemon is down.
                let request = OpenRequest {
                    path: target.clone(),
                };
                if let Err(err) = single::forward(home, &request) {
                    eprintln!("ork: could not forward this launch to the open window: {err}");
                    std::process::exit(1);
                }
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!(
                    "ork: could not claim the window for {}: {err}",
                    home.display()
                );
                None
            }
        },
        None => None,
    };
    // Local navigation belongs to the window that owns the home, and to no
    // other process: a home this launch could not claim takes no `ork zoom`.
    let nav_lock = match (&home, &held) {
        (Some(home), Some(_)) => match local_nav::claim(home) {
            Ok(lock) => Some(lock),
            Err(err) => {
                eprintln!("ork: local navigation is unavailable for this window: {err}");
                None
            }
        },
        _ => None,
    };
    let home = home.unwrap_or_else(|| PathBuf::from("."));

    tauri::Builder::default()
        .plugin(tauri_plugin_macos_fps::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            home,
            _window_lock: Mutex::new(held),
            nav_lock: Mutex::new(nav_lock),
            nav_pending: local_nav::Pending::default(),
            target: Mutex::new(LaunchTarget::boot(target.clone())),
            launch_checkout: target,
            stop_sequence: Mutex::new(None),
            stop_suppressed: Mutex::new(false),
            flush: Mutex::new(FlushState::default()),
            badge: Mutex::new(None),
            quitting: Mutex::new(false),
        })
        .manage(Terminal::default())
        .manage(Arc::new(remote_graph::Streams::default()))
        .invoke_handler(tauri::generate_handler![
            daemon_endpoint,
            device_state,
            device_state_test_associations,
            direct_terminal_endpoint,
            drafts_flushed,
            init_repo,
            launch_target,
            local_navigation_answer,
            open_repo,
            pick_repo,
            quit_discarding,
            quit_window,
            recent_repos,
            remote_graph,
            remote_stream_close,
            remote_stream_open,
            remote_stream_send,
            remove_recent,
            service_marker,
            service_reconnect,
            set_badge,
            terminal_endpoint
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // One window: closing it is quitting (decision `01M11DYFC3`,
                // rule 6, and unchanged by the cutover — no windowless process
                // is left in the Dock). The service is not signalled.
                if request_quit(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle();
            // Before the menu (which reads the stamp) and before the first
            // join: the service must come from the same place the `ork` on
            // PATH does.
            populate_home(handle);
            install_menu(handle)?;

            // A fresh launch is a fresh window, and "a fresh app launch or
            // fresh CLI invocation may start normally" (specification
            // `01M21RJYQP`, decision 2). So it adopts whatever marker it finds
            // rather than being born refusing one — and from that baseline, a
            // stop recorded while it is open suppresses.
            let seeding = handle.clone();
            std::thread::spawn(move || {
                reconnect_now(&seeding);
            });

            // Second launches, forwarded, and `ork zoom` for a migrated graph
            // (`local_nav.rs`). A poll rather than a socket: an Ork home may
            // sit at a path longer than a `sun_path`, which is exactly the
            // case testing gate 1 requires to work, and Rust's own
            // `UnixStream` cannot address one.
            let watching = handle.clone();
            let home = {
                let state: State<AppState> = app.state();
                state.home.clone()
            };
            std::thread::spawn(move || loop {
                for request in single::take_requests(&home) {
                    forwarded(&watching, request);
                }
                take_navigations(&watching);
                std::thread::sleep(single::POLL);
            });
            Ok(())
        })
        .on_menu_event(|app, event| {
            if let Some(path) = menu::recent_path(event.id().as_ref()) {
                if let Some(window) = app.get_webview_window(LABEL) {
                    // A refused open is another already in flight, which the
                    // page is already showing.
                    let _ = open_repo(window, path.to_string());
                }
                return;
            }
            match event.id().as_ref() {
                "ork-quit" => {
                    // A refused ask is one already in flight — the page is
                    // saving, or it is showing the reader what it could not
                    // save — and a second Cmd-Q must not walk past either of
                    // those. It costs a keystroke; the alternative costs text.
                    let _ = request_quit(app);
                }
                // Off the event loop, because the picker blocks on the thread
                // that would have to run the dialog. A cancel opens nothing.
                "ork-open-repo" => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let Some(path) = pick_folder(&app) else {
                            return;
                        };
                        if let Some(window) = app.get_webview_window(LABEL) {
                            let _ = open_repo(window, path);
                        }
                    });
                }
                "ork-install-cli" => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let outcome = install_cli(&app);
                        app.dialog()
                            .message(outcome.body())
                            .title(outcome.title())
                            .kind(if outcome.installed() {
                                MessageDialogKind::Info
                            } else {
                                MessageDialogKind::Error
                            })
                            .blocking_show();
                    });
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building ork")
        .run(|app, event| match event {
            // Cmd-Q does not go through the window's close request, so the same
            // ask hangs off the app's exit as well.
            RunEvent::ExitRequested { api, .. } => {
                if request_quit(app) {
                    api.prevent_exit();
                }
            }
            // Nothing to retire. The service outlives this window on purpose,
            // and the agents outlive it with the service. A remote stream is
            // this window's own connection, so it goes with the window.
            RunEvent::Exit => app.state::<Arc<remote_graph::Streams>>().close_all(),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The LaunchServices default, near enough: what a Dock launch inherits.
    const DOCK: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

    // ── where the window's one shell opens ──────────────────────────────

    /// Every directory named here is there, except `/gone`.
    fn there(path: &str) -> bool {
        !path.starts_with("/gone")
    }

    #[test]
    fn the_shell_opens_in_the_checkout_the_window_was_launched_with() {
        assert_eq!(
            terminal_cwd(
                Some("/work/ork"),
                Some("/work/atc"),
                Some("/home/me"),
                there
            ),
            Some("/work/ork".to_string()),
            "the explicit launch target wins over whatever has been selected since"
        );
    }

    #[test]
    fn a_dock_launch_opens_in_the_selected_checkout() {
        // No launch target at all: the window came up on the welcome page and
        // the reader opened something.
        assert_eq!(
            terminal_cwd(None, Some("/work/atc"), Some("/home/me"), there),
            Some("/work/atc".to_string())
        );
    }

    #[test]
    fn a_launch_target_that_is_gone_falls_through_to_the_selection() {
        // Valid is the word doing the work: a shell cannot open in a directory
        // that is not there, and inheriting whatever directory the Dock
        // launched this process in would be worse than the selected repository.
        assert_eq!(
            terminal_cwd(
                Some("/gone/ork"),
                Some("/work/atc"),
                Some("/home/me"),
                there
            ),
            Some("/work/atc".to_string())
        );
    }

    #[test]
    fn a_window_with_nothing_open_opens_in_the_user_home() {
        assert_eq!(
            terminal_cwd(None, None, Some("/home/me"), there),
            Some("/home/me".to_string())
        );
    }

    #[test]
    fn a_selection_that_is_gone_falls_through_to_home_as_well() {
        assert_eq!(
            terminal_cwd(Some("/gone/a"), Some("/gone/b"), Some("/home/me"), there),
            Some("/home/me".to_string())
        );
    }

    #[test]
    fn nothing_valid_anywhere_names_no_directory_rather_than_a_wrong_one() {
        assert_eq!(
            terminal_cwd(Some("/gone/a"), None, Some("/gone/home"), there),
            None
        );
        assert_eq!(terminal_cwd(None, None, None, there), None);
    }

    #[test]
    fn an_empty_path_is_not_a_directory_to_open_in() {
        assert_eq!(
            terminal_cwd(Some(""), Some("/work/atc"), None, there),
            Some("/work/atc".to_string())
        );
    }

    #[test]
    fn the_homebrew_prefixes_come_first() {
        assert_eq!(
            extended_path(Some(DOCK.into())),
            format!("/opt/homebrew/bin:/usr/local/bin:{DOCK}")
        );
    }

    #[test]
    fn what_was_inherited_survives_intact() {
        let path = extended_path(Some(DOCK.into()));
        assert!(
            path.ends_with(DOCK),
            "the inherited PATH is added to, never replaced: {path}"
        );
    }

    #[test]
    fn a_path_that_already_has_homebrew_keeps_it() {
        let inherited = format!("/opt/homebrew/bin:{DOCK}");
        assert_eq!(
            extended_path(Some(inherited.clone())),
            format!("/opt/homebrew/bin:/usr/local/bin:{inherited}")
        );
    }

    #[test]
    fn no_inherited_path_is_just_ours() {
        assert_eq!(extended_path(None), "/opt/homebrew/bin:/usr/local/bin");
    }

    #[test]
    fn an_empty_path_is_nothing_to_keep() {
        assert_eq!(
            extended_path(Some(String::new())),
            "/opt/homebrew/bin:/usr/local/bin"
        );
    }

    #[test]
    fn the_home_a_launch_means_is_the_override_where_there_is_one() {
        // Read from the environment rather than through Tauri, because the
        // window is claimed before Tauri exists.
        assert_eq!(
            home::home_dir(
                Some("/scratch/home".into()),
                Some(PathBuf::from("/Users/me"))
            ),
            Some(PathBuf::from("/scratch/home"))
        );
        assert_eq!(
            home::home_dir(None, Some(PathBuf::from("/Users/me"))),
            Some(PathBuf::from("/Users/me/.ork"))
        );
    }

    #[test]
    fn a_target_is_worded_the_way_the_page_reads_it() {
        let boot = serde_json::to_value(LaunchTarget::boot(Some("/repos/a".into()))).unwrap();
        assert_eq!(boot["path"], "/repos/a");
        assert_eq!(boot["source"], "boot");
        assert!(boot["failure"].is_null());

        let refused =
            LaunchTarget::refused("/repos/b".into(), "ORK_NO_REPO".into(), "not a repo".into());
        let json = serde_json::to_value(&refused).unwrap();
        assert_eq!(json["source"], "user");
        assert_eq!(json["failure"]["code"], "ORK_NO_REPO");
        assert_eq!(json["failure"]["message"], "not a repo");
    }

    #[test]
    fn a_launch_with_no_repository_is_a_target_with_no_path() {
        let none = serde_json::to_value(LaunchTarget::boot(None)).unwrap();
        assert!(
            none["path"].is_null(),
            "the welcome page is a target with nothing in it"
        );
    }

    #[test]
    fn a_join_error_is_worded_the_way_the_page_reads_it() {
        // The code is what the page branches on: an intentional stop is a
        // refusal to be shown, a starting service is a retry.
        let refused = JoinError {
            code: service_host::ORK_INTENTIONAL_STOP.into(),
            message: "stopped on purpose".into(),
        };
        let json = serde_json::to_value(&refused).unwrap();
        assert_eq!(json["code"], "ORK_INTENTIONAL_STOP");
        assert_eq!(json["message"], "stopped on purpose");
    }
}
