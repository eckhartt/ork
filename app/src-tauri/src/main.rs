// ork desktop shell.
//
// Thin Rust chassis (design decision 1): window management plus supervising
// the Node daemon as a child process. The daemon runs on *system* Node —
// never pkg-compiled — and owns everything with weight. Tauri IPC carries
// shell chrome only; the single `daemon_endpoint` command merely hands the
// webview its loopback address, which is bootstrap, not data plane.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod home;
mod init;
mod install;
mod launch;
mod menu;
mod recents;
mod service_host;
mod terminal;
mod workspace;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{IsMenuItem, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use init::{classify_init, init_args, InitOutcome};
use install::{Occupant, Outcome, Placement, Plan, Probe, BIN_DIRS};
use launch::{
    advance, boot_repo, classify_hello, hello_timed_out, no_bun_message, HelloOutcome,
    LaunchEvent, LaunchSource, LaunchState, ORK_DAEMON, ORK_NO_BUN,
};
use recents::Recent;
use terminal::Terminal;
use workspace::{
    Badge, Continuation, FlushOp, FlushPurpose, QuitState, Registry, Workspace, FIRST,
};

/// How long the webview gets to finish saving before the window goes anyway.
/// The saves are local RPC to a daemon on this machine; anything slower than
/// this is a daemon in trouble, and a daemon in trouble must not block quit.
const FLUSH_GRACE: Duration = Duration::from_millis(2000);

/// How long the daemon gets to exit on its own after SIGTERM.
const DAEMON_GRACE: Duration = Duration::from_millis(2000);

/// How long the daemon gets to answer its one stdout line. A daemon that says
/// nothing inside this is killed and reported failed — never a hung opening.
const HELLO_DEADLINE: Duration = Duration::from_secs(10);

/// Asked when the window is going away.
const FLUSH_EVENT: &str = "ork:flush-drafts";

/// Carries every launch-state transition to the page.
const LAUNCH_EVENT: &str = "ork:launch-state";

/// What open_repo/relaunch_daemon answer while another open is in flight.
const BUSY: &str = "another open is in flight";

/// How far a new workspace's window sits down and right of the one in front,
/// in logical pixels. Enough to read as a second window at a glance, small
/// enough that it is plainly the same app.
const WINDOW_CASCADE: f64 = 32.0;

/// Everything the chassis holds, and none of it once: a workspace per window
/// (`workspace.rs`), plus the one operation that is not per-window.
#[derive(Default)]
struct AppState {
    /// One workspace per open window, by label.
    workspaces: Registry,
    /// The intentional-stop sequence this chassis last adopted, and whether an
    /// automatic restart is currently refused because it changed.
    ///
    /// Application-wide rather than per window: the marker describes the home's
    /// one service, and every window in this chassis addresses that same home
    /// (specification `01M21RJYQP`, decision 2).
    stop_sequence: Mutex<Option<i64>>,
    stop_suppressed: Mutex<bool>,
    /// The quit in flight, if any. Quit asks every workspace at once and goes
    /// when the last of them has answered, so it is held here rather than in
    /// any one of them.
    quit: Mutex<QuitState>,
}

/// Whether an open may put a repo in a window when another already has it.
///
/// `Refuse` is the ordinary Open (decision `01M11DYFC3`, rule 2): the window
/// already holding the repo comes forward and nothing else happens, because
/// one daemon per repo is an invariant. `Allow` is for the paths that mean the
/// repo they name and nothing else — Relaunch, and the open a window we just
/// spawned for this very repo does.
#[derive(Clone, Copy, PartialEq)]
enum Duplicates {
    Refuse,
    Allow,
}

/// Which ask wins when two land on one window. Quit beats everything, a close
/// beats a repo switch — the window is going away, so the switch is moot —
/// and an ask that meets its own kind collapses into it.
fn precedence(purpose: FlushPurpose) -> u8 {
    match purpose {
        FlushPurpose::Quit => 2,
        FlushPurpose::Close => 1,
        FlushPurpose::Switch => 0,
    }
}

/// The one name two spellings of a repo share. What `note_opened` records, and
/// what the duplicate-open check compares, so the same repo reached by a
/// symlink, a relative path or a trailing slash is one workspace.
fn canonical(path: &str) -> String {
    std::fs::canonicalize(path)
        .map_or_else(|_| path.to_string(), |found| found.display().to_string())
}

/// Send `payload` to one window and nobody else.
///
/// `emit` on a window is still an app-wide emit in Tauri 2 — it is the
/// `Emitter` trait, and every listener registered with the default `Any`
/// target hears it whatever it was emitted from. Scoping takes `emit_to` on
/// this side AND a labelled target on the page's `listen`, which is why both
/// halves name the window: without the pair, window A's flush ask lands on
/// window B and B saves and reports for an operation it is not part of.
fn emit_to_window<S: serde::Serialize + Clone>(
    app: &AppHandle,
    label: &str,
    event: &str,
    payload: S,
) -> bool {
    app.emit_to(label, event, payload).is_ok()
}

/// The bin directories a Dock launch never hears about: Homebrew's prefixes,
/// Apple Silicon's first, in the same order the CLI gets linked in.
const CHILD_BIN_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// The Bun to spawn the daemon, the initializer and the CLI on, or every path
/// that was tried. Bun is a prerequisite, not something ork ships (decisions
/// `01M1WGV04P` and `01M21P31YA`), so the chassis's whole job here is to find
/// it and to say plainly when it cannot.
///
/// The order — `ORK_BUN`, this process's PATH, the user's own install, the
/// package managers — and the message both live in launch.rs, where they are
/// `cargo test`-covered without a filesystem. This is the half that touches
/// one: a candidate counts when it is a file that can be executed, so a `bun`
/// directory or an unreadable stub is passed over rather than spawned.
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

/// Resolving `node` ourselves only gets the children started: both of them
/// then run `git` from their own PATH, and a Dock launch hands them the
/// LaunchServices default, where that is Apple's git 2.39 — too old for the
/// `worktree add --orphan` a repo with no commits needs, so creating a graph
/// in one dies on `invalid reference: HEAD`.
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

/// The ork home this machine installs into: `ORK_HOME`, else `~/.ork`.
fn ork_home(app: &AppHandle) -> Option<PathBuf> {
    home::home_dir(std::env::var("ORK_HOME").ok(), app.path().home_dir().ok())
}

/// The bundled `resources/` directory, when this binary is running from a
/// bundle at all. Probed for the file, never `cfg(debug_assertions)`, so the
/// binary behaves the same wherever the resource actually is.
fn bundled_resources(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resolve("resources", tauri::path::BaseDirectory::Resource).ok()?;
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
/// the vite dev server and the `dist` entries the dev daemon runs from. A
/// development launch is therefore one build with one ID — not a `dev` literal
/// the daemon would refuse at the handshake (specification `01M21RJYQP`,
/// decision 4).
///
/// `installable` is a separate question from identity, and used to be
/// conflated with it. Only a bundle may be copied into `~/.ork/versions/`: a
/// checkout's `resources/` is the bundler's scratch output, and a dev session
/// that spawned an installed daemon rather than its own `dist` would be
/// testing somebody else's build.
struct ChassisBuild {
    manifest: home::BuildManifest,
    installable: bool,
}

fn chassis_build_of(app: &AppHandle) -> ChassisBuild {
    if let Some(manifest) = bundled_resources(app).and_then(|dir| home::read_manifest(&dir)) {
        return ChassisBuild { manifest, installable: true };
    }
    if let Some(manifest) = dev_checkout().and_then(|root| home::read_manifest(&root)) {
        return ChassisBuild { manifest, installable: false };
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

/// Install this bundle's artifacts into the ork home, point `current` at them
/// and drop everything older than the previous build.
///
/// Runs before the first daemon spawn, because the whole point is that the
/// daemon comes from the same place the `ork` on PATH does. Every failure is
/// reported and swallowed: a home that could not be written is a machine that
/// still has to run, and `daemon_script` falls back to the bundled resource.
fn populate_home(app: &AppHandle) {
    let chassis = chassis_build_of(app);
    if !chassis.installable {
        return; // a checkout's artifacts are not a build anyone installs
    }
    let build = chassis.manifest.id;
    let (Some(home), Some(resources)) = (ork_home(app), bundled_resources(app)) else { return };
    if let Err(err) = home::populate(&home, &resources, &build) {
        eprintln!("ork: could not install {build} into {}: {err}", home.display());
        return;
    }
    if let Err(err) = home::repoint_current(&home, &build) {
        eprintln!("ork: could not point {} at {build}: {err}", home::current_link(&home).display());
        return;
    }
    // A daemon still running from a pruned directory has its script loaded
    // already, so this cannot pull the rug from under one.
    if let Err(err) = home::prune_versions(&home, &build) {
        eprintln!("ork: could not prune old versions in {}: {err}", home.display());
    }
    // The CLI starts the shared service by running the native host out of this
    // same version directory, resolved through its own build manifest and never
    // through PATH. An install that landed without one is an install `ork
    // daemon start` cannot work from, and saying so here is the only place a
    // reader would find out before trying it.
    let host = home::service_host(&home);
    if !host.exists() {
        eprintln!(
            "ork: {} has no service host — `ork daemon start` will have nothing to run",
            host.display()
        );
    }
}

/// A script out of the ork home, for a chassis that installs into it.
///
/// A development chassis — `tauri dev`, a source tree — never populates the
/// home, so it must not read from it either: the `current` it would find is
/// whatever bundled app launched last, and a dev session that spawned the
/// installed daemon instead of the one in `packages/daemon/dist` would be
/// testing somebody else's build — and would be refused by it, since the two
/// are different builds. Only a bundle goes through `current`.
fn installed_script(app: &AppHandle, entry: fn(&Path) -> PathBuf) -> Option<PathBuf> {
    if !chassis_build_of(app).installable {
        return None;
    }
    let installed = entry(&ork_home(app)?);
    installed.exists().then_some(installed)
}

/// Where the daemon comes from: the override, then the ork home, then the
/// bundle, then the dev tree.
///
/// The home comes first because that is what the `ork` on PATH resolves
/// through, and the two agreeing is the entire point of the layout. The
/// bundled resource stays behind it as the fallback for a home that could not
/// be written.
fn daemon_script(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("ORK_DAEMON_JS") {
        return path.into();
    }
    if let Some(installed) = installed_script(app, home::daemon_main) {
        return installed;
    }
    // Packaged layout: the single-file bundle (scripts/bundle-resources.mjs).
    if let Ok(bundled) = app
        .path()
        .resolve("resources/daemon/main.mjs", tauri::path::BaseDirectory::Resource)
    {
        if bundled.exists() {
            return bundled;
        }
    }
    // Dev layout: monorepo sibling.
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/daemon/dist/main.js")
}

/// The native service host, resolved exactly the way the daemon script is.
///
/// The chassis needs it for one thing in this slice: reading the service
/// diagnostics before it restarts anything. That read must work with no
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
    if let Ok(bundled) = app
        .path()
        .resolve("resources/host/ork-service-host", tauri::path::BaseDirectory::Resource)
    {
        if bundled.exists() {
            return Some(bundled);
        }
    }
    for profile in ["release", "debug"] {
        let built = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(profile)
            .join(home::SERVICE_HOST_BIN);
        if built.exists() {
            return Some(built);
        }
    }
    None
}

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
fn service_marker(app: AppHandle, state: State<AppState>) -> ServiceMarker {
    let observed = read_service_marker(&app);
    let mut remembered = state.stop_sequence.lock().unwrap();
    let mut suppressed = state.stop_suppressed.lock().unwrap();
    if service_host::suppresses(*remembered, observed.sequence, observed.readable) {
        *suppressed = true;
    }
    // Remembered only while nothing is suppressed: adopting a sequence we are
    // refusing to restart across would clear the refusal on the next poll.
    if !*suppressed {
        *remembered = observed.sequence;
    }
    ServiceMarker { suppressed: *suppressed, ..observed }
}

/// Explicit Reconnect: the one thing that clears a suppression.
///
/// It adopts whatever is recorded now as the sequence to watch from, so the
/// next intentional stop suppresses again. Nothing else in the chassis writes
/// these two values.
#[tauri::command]
fn service_reconnect(app: AppHandle, state: State<AppState>) -> ServiceMarker {
    let observed = read_service_marker(&app);
    *state.stop_sequence.lock().unwrap() = observed.sequence;
    *state.stop_suppressed.lock().unwrap() = false;
    ServiceMarker { suppressed: false, ..observed }
}

/// Run `ork-service-host status` and read its one line. No RPC, no store.
fn read_service_marker(app: &AppHandle) -> ServiceMarker {
    let home = std::env::var("ORK_HOME").unwrap_or_default();
    let Some(host) = service_host_bin(app) else {
        return ServiceMarker {
            readable: false,
            state: "unknown".into(),
            home,
            note: Some("this build has no native service host beside it to read diagnostics with".into()),
            ..Default::default()
        };
    };
    let output = Command::new(&host).arg("status").env("PATH", child_path()).output();
    let Ok(output) = output else {
        return ServiceMarker {
            readable: false,
            state: "unknown".into(),
            home,
            note: Some(format!("running {}: failed", host.display())),
            ..Default::default()
        };
    };
    let line = String::from_utf8_lossy(&output.stdout);
    let Some(doc) = line
        .lines()
        .next()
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
        doc.get(key).and_then(serde_json::Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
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

/// The one-shot initializer, resolved exactly the way the daemon script is —
/// override, packaged resource, dev tree — because it ships beside it and has
/// to be findable wherever that one is.
fn init_script(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("ORK_INIT_JS") {
        return path.into();
    }
    if let Some(installed) = installed_script(app, home::daemon_init) {
        return installed;
    }
    if let Ok(bundled) = app
        .path()
        .resolve("resources/daemon/init.mjs", tauri::path::BaseDirectory::Resource)
    {
        if bundled.exists() {
            return bundled;
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/daemon/dist/init.js")
}

/// Wait, bounded, for the one stdout line the daemon contract promises. The
/// read happens on its own thread because `read_line` blocks unboundedly and
/// a daemon that never answers must cost the deadline, not forever; a reader
/// still holding a dead child's pipe just ends with it.
fn await_hello(stdout: ChildStdout, deadline: Duration) -> HelloOutcome {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = tx.send(match BufReader::new(stdout).read_line(&mut line) {
            Ok(0) => Ok(None), // EOF: died before saying anything
            Ok(_) => Ok(Some(line)),
            Err(err) => Err(err),
        });
    });
    match rx.recv_timeout(deadline) {
        Ok(Ok(line)) => classify_hello(line.as_deref()),
        Ok(Err(err)) => HelloOutcome::Failure {
            code: ORK_DAEMON.into(),
            message: format!("reading daemon hello: {err}"),
        },
        Err(_) => hello_timed_out(deadline),
    }
}

/// Start the daemon for `repo` with its lifetime tied to ours, and answer
/// what its one stdout line meant. On hello the child, its stdin and the
/// endpoint are installed in `state`; on anything else the child is
/// terminated and the endpoint cleared.
///
/// `terminate()` below is the polite exit, but it only runs if the event loop
/// reaches `RunEvent::Exit`, and Ctrl-C under `tauri dev` kills this process
/// tree outright so the loop never gets there.
///
/// Teaching the daemon a better signal handler cannot fix that, which is the
/// whole reason this is a pipe: the daemon already exits cleanly on SIGINT and
/// SIGTERM, it simply never receives one. `tauri dev` runs this app outside the
/// terminal's foreground process group, so a Ctrl-C reaches npm and cargo and
/// stops there. A closed pipe is the one notice that survives every way a
/// parent can die, SIGKILL of the whole tree included.
///
/// So the daemon is spawned `--supervised` with a piped stdin we hold for the
/// life of the app: however we die, that pipe closes, and the daemon takes the
/// EOF as notice to go. Without it the daemon survives as an orphan still
/// holding the socket, and the next launch cannot start.
fn spawn_daemon(app: &AppHandle, workspace: &Workspace, repo: &str) -> HelloOutcome {
    let failure = |message: String| HelloOutcome::Failure { code: ORK_DAEMON.into(), message };
    // Resolved before the spawn, so "there is no Bun here" is answered as
    // itself rather than as an ENOENT from a command line that named `bun` and
    // hoped. A Dock launch on a machine without Bun gets the install guidance
    // in the launch gate, which is the only place that user is looking.
    let bun = match bun_binary(app) {
        Ok(bun) => bun,
        Err(probed) => {
            return HelloOutcome::Failure {
                code: ORK_NO_BUN.into(),
                message: no_bun_message(&probed),
            }
        }
    };
    let mut child = match Command::new(bun)
        .arg(daemon_script(app))
        .arg("--repo")
        .arg(repo)
        .arg("--supervised")
        .env("PATH", child_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        // ENOENT still reaches here when `ORK_BUN` names a binary that is not
        // there: the override is obeyed, not validated away, so this is where
        // that mistake surfaces — with its own code and the same guidance.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return HelloOutcome::Failure {
                code: ORK_NO_BUN.into(),
                message: no_bun_message(&bun_binary(app).map_or_else(
                    |probed| probed,
                    |bun| vec![bun.display().to_string()],
                )),
            }
        }
        Err(err) => return failure(format!("spawning daemon: {err}")),
    };

    // Drained for the child's whole life, forwarded to our own stderr: the
    // daemon's prose failure line stays visible, and a chatty daemon can
    // never fill the pipe and wedge.
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                match line {
                    Ok(line) => eprintln!("{line}"),
                    Err(_) => break,
                }
            }
        });
    }

    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        terminate(&mut child, DAEMON_GRACE);
        return failure("daemon pipes unavailable".into());
    };

    let outcome = await_hello(stdout, HELLO_DEADLINE);
    match &outcome {
        HelloOutcome::Hello(endpoint) => {
            *workspace.endpoint.lock().unwrap() = Some(endpoint.clone());
            *workspace.daemon_stdin.lock().unwrap() = Some(stdin);
            *workspace.child.lock().unwrap() = Some(child);
        }
        HelloOutcome::Failure { .. } => {
            // A daemon that reported failure is exiting; one that answered
            // garbage or nothing cannot be trusted with the socket. Either
            // way terminate reaps it, and dropping `stdin` here closes the
            // supervision pipe as a second notice.
            terminate(&mut child, DAEMON_GRACE);
            *workspace.endpoint.lock().unwrap() = None;
        }
    }
    outcome
}

/// Apply `event` to this window's launch state, mirror the new state to that
/// window's page, and hand back what was replaced alongside what now stands.
/// Busy applies nothing and emits nothing.
fn apply_launch(
    window: &WebviewWindow,
    event: LaunchEvent,
) -> Result<(LaunchState, LaunchState), launch::Busy> {
    let app = window.app_handle();
    let state: State<AppState> = app.state();
    // A window whose workspace has been closed has no state left to move, and
    // a transition that made one would be a workspace for a window on its way
    // out. Busy is the honest answer: nothing was applied.
    let workspace = state.workspaces.find(window.label()).ok_or(launch::Busy)?;
    let mut current = workspace.launch.lock().unwrap();
    let next = advance(&current, event)?;
    let previous = std::mem::replace(&mut *current, next.clone());
    drop(current);
    emit_to_window(app, window.label(), LAUNCH_EVENT, &next);
    Ok((previous, next))
}

/// Send one window's webview back to the app's root route. A fresh document
/// re-runs endpoint discovery via `daemon_endpoint`; nothing re-discovers in
/// place. The hash is dropped deliberately — it deep-links a node id in the
/// previous repo's graph.
fn reload_root(window: &WebviewWindow) {
    let Ok(mut url) = window.url() else { return };
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    let _ = window.navigate(url);
}

/// Retire whatever daemon this window has up, spawn one for `path`, settle its
/// launch state on the answer, and send its page back to the root route either
/// way: on hello the fresh page discovers the new endpoint, on failure it shows
/// the failure. Blocks up to the hello deadline — runs off the main thread.
///
/// Only this window's daemon. Every other workspace keeps the one it has.
fn swap_daemon(window: &WebviewWindow, path: &str) {
    let app = window.app_handle();
    let state: State<AppState> = app.state();
    // The window closed while its hello was in flight: `finish_close` has
    // already retired the daemon this was going to replace.
    let Some(workspace) = state.workspaces.find(window.label()) else { return };
    // The stdin pipe closing is the old daemon's notice to go; terminate
    // merely hurries it.
    drop(workspace.daemon_stdin.lock().unwrap().take());
    let old = workspace.child.lock().unwrap().take();
    if let Some(mut child) = old {
        terminate(&mut child, DAEMON_GRACE);
    }
    // A count belongs to the repo it was derived from, and the page that
    // derived it is about to be navigated away. Clearing it here is what stops
    // the previous repo's queue standing in the dock over the next one.
    *workspace.badge.lock().unwrap() = None;
    apply_badge(app);
    let outcome = spawn_daemon(app, &workspace, path);
    // Recorded on the hello and nowhere else: a repo the daemon refused is not
    // a repo you opened, and a list of those is a list of dead ends.
    if matches!(outcome, HelloOutcome::Hello(_)) {
        note_opened(app, path);
    }
    let _ = apply_launch(window, LaunchEvent::Settled { outcome, source: LaunchSource::User });
    reload_root(window);
}

/// The user open flow, shared by open_repo and relaunch_daemon: refuse a repo
/// another window already has, claim this window's state, and when a daemon is
/// running ask its page to flush its drafts first — the switch purpose — with
/// the swap as the continuation. No running daemon means nothing to save:
/// straight to the swap, off this thread (commands run on the event loop, and
/// the swap blocks on the hello).
fn user_open(window: &WebviewWindow, path: String, duplicates: Duplicates) -> Result<(), String> {
    let app = window.app_handle().clone();
    let state: State<AppState> = app.state();
    if duplicates == Duplicates::Refuse {
        if let Some(label) = state.workspaces.holder_of(&path, canonical) {
            // Rule 2: bring that window forward and do nothing else. Never a
            // second daemon on one repo's socket — including this window's own
            // repo, where the answer to "open what is already open" is that it
            // already is. Relaunch is the verb for starting it again.
            focus(&app, &label);
            return Ok(());
        }
    }
    // Claimed before the flush ask goes out: the continuation can run the
    // moment the page answers, and must find the state already `Opening`.
    let (previous, _) = apply_launch(window, LaunchEvent::Open { path: path.clone() })
        .map_err(|_| BUSY.to_string())?;
    let continuation: Continuation = {
        let window = window.clone();
        let path = path.clone();
        Box::new(move || swap_daemon(&window, &path))
    };
    if matches!(previous, LaunchState::Running { .. }) {
        if !request_flush(window, FlushPurpose::Switch, Some(continuation)) {
            // A quit or a close is in flight and both win: stand the claimed
            // state back down and report busy.
            let Some(workspace) = state.workspaces.find(window.label()) else {
                return Err(BUSY.to_string());
            };
            *workspace.launch.lock().unwrap() = previous.clone();
            emit_to_window(&app, window.label(), LAUNCH_EVENT, &previous);
            return Err(BUSY.to_string());
        }
    } else {
        let window = window.clone();
        std::thread::spawn(move || swap_daemon(&window, &path));
    }
    Ok(())
}

/// Bring the window with this label forward.
fn focus(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Open `path` in a window of its own — the `Open in New Window…` verb
/// (decision `01M11DYFC3`, rule 1), and what a modified click on a recent
/// asks for. `None` opens an empty workspace on the welcome page.
///
/// Blocking: building a window dispatches to the event loop and waits, so this
/// must never be called from it — every caller is on a thread of its own.
fn new_workspace(app: &AppHandle, path: Option<String>) {
    let state: State<AppState> = app.state();
    // Rule 2 holds for the new-window verb too: a repo somebody already has
    // open never gets a second window, and never a second daemon.
    if let Some(path) = &path {
        if let Some(label) = state.workspaces.holder_of(path, canonical) {
            focus(app, &label);
            return;
        }
    }
    let label = state.workspaces.next_label();
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("ork")
        .inner_size(1440.0, 900.0)
        .resizable(true);
    // Offset from whatever is in front, so a new workspace is visibly a second
    // window rather than the same one having changed under the reader.
    if let Some(front) = front_window(app) {
        if let (Ok(at), Ok(scale)) = (front.outer_position(), front.scale_factor()) {
            let at = at.to_logical::<f64>(scale);
            builder = builder.position(at.x + WINDOW_CASCADE, at.y + WINDOW_CASCADE);
        }
    }
    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => {
            eprintln!("ork: opening a window: {err}");
            return;
        }
    };
    // Registered before the open, so the close path and the duplicate check
    // both see this workspace from the moment its window exists — and long
    // before the webview has loaded enough to ask anything.
    state.workspaces.open(&label);
    if let Some(path) = path {
        // Already checked above, and checking again would find the claim this
        // very open is about to make.
        let _ = user_open(&window, path, Duplicates::Allow);
    }
}

#[tauri::command]
fn daemon_endpoint(
    app: AppHandle,
    window: WebviewWindow,
    state: State<AppState>,
) -> Option<Bootstrap> {
    let workspace = state.workspaces.find(window.label())?;
    let endpoint = workspace.endpoint.lock().unwrap().clone()?;
    Some(Bootstrap {
        port: endpoint.port,
        token: endpoint.token,
        build: chassis_build(&app),
    })
}

/// What the page needs before it can talk to anything: the loopback address,
/// and the build of the chassis handing it over.
///
/// The build rides on the bootstrap rather than on an RPC of its own, per the
/// ticket: it is a constant for the life of the process, and the page already
/// makes exactly one call to learn where the daemon is. The page compares it
/// against the daemon's own `hello.build` — a difference means the app was
/// updated under a daemon that is still running from the old one.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    port: u16,
    token: String,
    build: String,
}

#[tauri::command]
fn launch_state(window: WebviewWindow, state: State<AppState>) -> LaunchState {
    // A window with no workspace has no repo, which is exactly what `NoRepo`
    // says — the default this falls back to.
    let Some(workspace) = state.workspaces.find(window.label()) else {
        return LaunchState::default();
    };
    let state = workspace.launch.lock().unwrap().clone();
    state
}

/// The page's needs-me count for THIS workspace, or the danger glyph for a
/// daemon connection that is down.
///
/// The chassis still knows nothing about the graph — it is handed a number it
/// does not understand, exactly as the page's own dock call used to be. What
/// it does with the number is the part the page cannot do: the macOS dock
/// badge is per app, so a page setting it directly would have every window
/// overwrite every other, last writer winning. Here each workspace's last word
/// is kept and `badge_order` sums them (decision `01M11DYFC3`, rule 3).
#[tauri::command]
fn set_badge(window: WebviewWindow, badge: Badge, state: State<AppState>) {
    // Dropped from a window that has closed. Its page outlives the close by a
    // moment and reports 'offline' as its daemon goes, which is true of a repo
    // nobody has open any more — and would leave the danger glyph standing
    // over workspaces that are perfectly well.
    let Some(workspace) = state.workspaces.find(window.label()) else { return };
    *workspace.badge.lock().unwrap() = Some(badge);
    apply_badge(window.app_handle());
}

/// Draw the sum. Any window will do — the dock tile belongs to the app, not to
/// the window the call is made on.
fn apply_badge(app: &AppHandle) {
    let state: State<AppState> = app.state();
    let order = state.workspaces.badge();
    let Some(window) = front_window(app) else { return };
    let _ = match order {
        Some(Badge::Offline) => window.set_badge_label(Some("!".into())),
        Some(Badge::Count(count)) => window.set_badge_count(Some(i64::from(count))),
        None => window.set_badge_count(None),
    };
}

/// Where the page reaches the chassis-owned PTY: a loopback ws URL carrying a
/// bearer token, exactly the bootstrap shape `daemon_endpoint` has — the
/// command hands over an address and carries no data itself.
///
/// The shell starts on the first ask and outlives every reload after it, which
/// is the whole reason it lives here rather than in the webview. It opens in
/// the repo that is up, because a terminal for this tool is a terminal for the
/// repo the tool has open — and it stays where its owner puts it after that.
///
/// The returned URL is a secret. It goes to the caller and nowhere else: not
/// to stderr, not to a log. Anything on this machine can reach 127.0.0.1, and
/// the token is the only reason reaching it is useless.
#[tauri::command]
fn terminal_endpoint(
    window: WebviewWindow,
    state: State<AppState>,
    terminal: State<Terminal>,
) -> Result<terminal::Endpoint, String> {
    // No workspace, no shell: a window on its way out asking for a terminal
    // would leave a login shell running with nothing to type into.
    let workspace =
        state.workspaces.find(window.label()).ok_or("this window has no workspace")?;
    let cwd = match &*workspace.launch.lock().unwrap() {
        LaunchState::Running { path, .. } => Some(path.clone()),
        _ => None,
    };
    terminal.endpoint(window.label(), cwd)
}

#[tauri::command]
fn open_repo(window: WebviewWindow, path: String) -> Result<(), String> {
    user_open(&window, path, Duplicates::Refuse)
}

/// The same open, in a window of its own. Async because building a window
/// waits on the event loop, and a synchronous command runs on it.
#[tauri::command]
async fn open_repo_in_new_window(app: AppHandle, path: Option<String>) {
    new_workspace(&app, path);
}

/// Open of the current path: respawn after a failure, full restart from
/// running. From `NoRepo` there is nothing to relaunch.
///
/// The one open that means this window's own repo and is not a duplicate of
/// it: "start it again" is the whole verb, so the refuse-and-focus rule would
/// turn it into a no-op that focuses the window it was invoked from.
#[tauri::command]
fn relaunch_daemon(window: WebviewWindow, state: State<AppState>) -> Result<(), String> {
    let workspace =
        state.workspaces.find(window.label()).ok_or("this window has no workspace")?;
    let path = match &*workspace.launch.lock().unwrap() {
        LaunchState::Running { path, .. } | LaunchState::Failed { path, .. } => path.clone(),
        LaunchState::Opening { .. } => return Err(BUSY.into()),
        LaunchState::NoRepo => return Err("no repo to relaunch".into()),
    };
    user_open(&window, path, Duplicates::Allow)
}

/// Run the initializer once for `repo` and answer what it reported. Blocks on
/// the child, so it is called off the event loop only. `output()` drains both
/// pipes, which is also what makes forwarding stderr safe: a chatty
/// initializer cannot fill a pipe and wedge.
///
/// The extended PATH matters twice over here: the initializer shells out to
/// git for the graph's branch, and with `create_repo` for the repository
/// itself.
fn run_init(app: &AppHandle, repo: &str, create_repo: bool) -> InitOutcome {
    let bun = match bun_binary(app) {
        Ok(bun) => bun,
        Err(probed) => {
            return InitOutcome::Failed { code: ORK_NO_BUN.into(), message: no_bun_message(&probed) }
        }
    };
    match Command::new(bun)
        .arg(init_script(app))
        .args(init_args(repo, create_repo))
        .env("PATH", child_path())
        .stdin(Stdio::null())
        .output()
    {
        Ok(done) => {
            let stderr = String::from_utf8_lossy(&done.stderr);
            eprint!("{stderr}");
            classify_init(&String::from_utf8_lossy(&done.stdout), &stderr)
        }
        Err(err) => InitOutcome::Failed {
            code: ORK_DAEMON.into(),
            message: format!("spawning the initializer: {err}"),
        },
    }
}

/// Create the graph in `path`, then open it — the whole of "I have a repo and
/// no graph" without a terminal. With `create_repo`, the same flow one rung
/// lower: `git init` in `path` first, which is the whole of "I have a folder".
///
/// The intent comes from the page and is never worked out here, because the
/// two are one confirmation apart: `create_repo` is the user having said yes
/// to an offer that named both acts, and nothing else may stand in for that.
///
/// The launch state is claimed before the initializer runs, which is what
/// makes a second open busy for as long as this takes and what gives a failure
/// somewhere to settle: a settle only lands on an `Opening`. Everything after
/// the claim is off the event loop, because the initializer is a child process
/// this waits on.
#[tauri::command]
fn init_repo(window: WebviewWindow, path: String, create_repo: bool) -> Result<(), String> {
    let (previous, _) = apply_launch(&window, LaunchEvent::Open { path: path.clone() })
        .map_err(|_| BUSY.to_string())?;
    let app = window.app_handle().clone();
    std::thread::spawn(move || match run_init(&app, &path, create_repo) {
        InitOutcome::Created => {
            // From here it is an ordinary open, and `user_open` claims the
            // state itself — so this command's claim is stood back down first,
            // without emitting: the page is already showing the open, and the
            // state in the gap is one it would only have to unsee. Whatever
            // user_open then makes of it, the page hears about from user_open.
            let state: State<AppState> = app.state();
            if let Some(workspace) = state.workspaces.find(window.label()) {
                *workspace.launch.lock().unwrap() = previous;
            }
            // A graph this window just made in a repo nobody else has open:
            // the duplicate check would only be re-reading the claim above.
            let _ = user_open(&window, path, Duplicates::Allow);
        }
        InitOutcome::Failed { code, message } => {
            let _ = apply_launch(
                &window,
                LaunchEvent::Settled {
                    outcome: HelloOutcome::Failure { code, message },
                    source: LaunchSource::User,
                },
            );
        }
    });
    Ok(())
}

/// The webview reports it has finished saving for `purpose`. A report whose
/// purpose does not match the ask in flight for that window is from an
/// operation something else has since superseded: it resolves nothing, the
/// live ask gets its own report.
#[tauri::command]
fn drafts_flushed(window: WebviewWindow, purpose: FlushPurpose, state: State<AppState>) {
    let Some(workspace) = state.workspaces.find(window.label()) else { return };
    let generation = {
        let flush = workspace.flush.lock().unwrap();
        match &flush.current {
            Some(op) if op.purpose == purpose => op.generation,
            _ => return,
        }
    };
    // Off this thread: quit's exit() is dispatched through the event loop
    // and must not be issued from a command running on it.
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    std::thread::spawn(move || finish_flush(&app, &label, generation));
}

/// Ask one window's webview to save what it is holding, and answer whether the
/// caller should hold that window open for it.
///
/// macOS deallocates the WKWebView on window close and on Cmd-Q without ever
/// dispatching `beforeunload` or `pagehide`, so the page gets no teardown hook
/// of its own — unsaved body text would simply go. This is the hook: the ask
/// goes out, the page saves over ordinary RPC (the window is still alive, so
/// there is no beacon quota and it can wait for the daemon), and it calls
/// `drafts_flushed` when it is done. The grace timer means a page that never
/// answers costs two seconds, not a wedged close.
///
/// The ask names what it is for, and it goes to ONE window: a broadcast would
/// land this window's ask on every other page, each of which would save and
/// report for an operation it is not part of. Switch is the repo swap, close
/// is the window going away, and `precedence` decides which of two asks on one
/// window stands. Quit is not here — it asks every workspace at once, from
/// `request_quit`.
fn request_flush(
    window: &WebviewWindow,
    purpose: FlushPurpose,
    continuation: Option<Continuation>,
) -> bool {
    let app = window.app_handle().clone();
    let state: State<AppState> = app.state();
    // Quit always wins, and it is already asking this very window.
    if state.quit.lock().unwrap().active {
        return false;
    }
    let Some(workspace) = state.workspaces.find(window.label()) else { return false };
    let mut flush = workspace.flush.lock().unwrap();
    if let Some(op) = &flush.current {
        if precedence(op.purpose) >= precedence(purpose) {
            return false; // already asked — this attempt goes through
        }
    }
    flush.generation += 1;
    let generation = flush.generation;
    flush.current = Some(FlushOp { purpose, generation, continuation });
    drop(flush);
    let label = window.label().to_string();
    let asked = emit_to_window(&app, &label, FLUSH_EVENT, purpose);
    // The timer runs even when the emit failed: a page the ask cannot reach
    // is a silent page, and silence costs the grace period, after which the
    // operation resolves with its own purpose — never someone else's exit.
    std::thread::spawn(move || {
        std::thread::sleep(FLUSH_GRACE);
        finish_flush(&app, &label, generation);
    });
    asked
}

/// Ask every workspace to save, and answer whether the caller should hold the
/// exit for them.
///
/// Quit is the one operation that is not per-window: the app goes when the
/// last workspace has answered, so every page is asked at once and the ask
/// supersedes whatever that window was doing. The grace period is one period
/// for the whole quit — a second window's slow page does not buy the first
/// another two seconds.
///
/// Nothing is ever cleared: `app.exit` re-enters through `ExitRequested`, and
/// that re-entry passing straight through is what lets the app actually go.
fn request_quit(app: &AppHandle) -> bool {
    let state: State<AppState> = app.state();
    // The runtime's window list, not the registry: waiting on a workspace
    // whose window has already gone would spend the whole grace period on an
    // answer that cannot arrive, and a window so new it has not issued a
    // command yet has no registry entry to be found by.
    let labels: Vec<String> = app.webview_windows().into_keys().collect();
    if !state.quit.lock().unwrap().begin(&labels) {
        return false;
    }
    let mut asked = false;
    for label in &labels {
        let Some(workspace) = state.workspaces.find(label) else { continue };
        let mut flush = workspace.flush.lock().unwrap();
        flush.generation += 1;
        let generation = flush.generation;
        // Whatever this window had in flight is superseded: its continuation
        // is dropped here, and the timer armed for it finds a generation that
        // has moved on and stands down.
        flush.current =
            Some(FlushOp { purpose: FlushPurpose::Quit, generation, continuation: None });
        drop(flush);
        asked |= emit_to_window(app, label, FLUSH_EVENT, FlushPurpose::Quit);
    }
    if !asked {
        return false; // nothing to hold the exit for
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FLUSH_GRACE);
        app.exit(0);
    });
    true
}

/// Resolve the flush operation `generation` on `label`, if it is still the ask
/// in flight there — the completion report and the grace timer both land here,
/// and whichever comes second finds the operation gone (or superseded) and
/// stands down.
///
/// Quit exits once the LAST workspace has answered, and without clearing the
/// latch. Switch and close each clear their own window's latch and hand it to
/// the continuation.
fn finish_flush(app: &AppHandle, label: &str, generation: u64) {
    let state: State<AppState> = app.state();
    let Some(workspace) = state.workspaces.find(label) else { return };
    let mut flush = workspace.flush.lock().unwrap();
    let purpose = match &flush.current {
        Some(op) if op.generation == generation => op.purpose,
        _ => return,
    };
    match purpose {
        FlushPurpose::Quit => {
            drop(flush);
            if state.quit.lock().unwrap().answered(label) {
                app.exit(0);
            }
        }
        FlushPurpose::Switch | FlushPurpose::Close => {
            let continuation = flush.current.take().and_then(|op| op.continuation);
            drop(flush);
            if let Some(run) = continuation {
                run();
            }
        }
    }
}

/// A window is being closed. Answers whether the close should be held.
///
/// The last workspace closing is the app quitting (decision `01M11DYFC3`,
/// rule 6) — no windowless process left in the Dock. Any other window flushes
/// its own drafts and takes its own daemon with it; every other workspace
/// carries on untouched.
fn close_workspace(app: &AppHandle, label: &str) -> bool {
    // The window is still on the runtime's list at CloseRequested, so one left
    // means this one. Asked of the runtime rather than the registry because
    // the runtime is the thing that actually knows what a window is.
    if app.webview_windows().len() <= 1 {
        return request_quit(app);
    }
    let Some(window) = app.get_webview_window(label) else { return false };
    let continuation: Continuation = {
        let app = app.clone();
        let label = label.to_string();
        Box::new(move || finish_close(&app, &label))
    };
    request_flush(&window, FlushPurpose::Close, Some(continuation))
}

/// The saves are in: end this workspace and let its window go.
///
/// Order is the whole point. The page has finished saving before the daemon
/// that would write those saves is signalled, and only this workspace's daemon
/// is signalled at all.
fn finish_close(app: &AppHandle, label: &str) {
    let state: State<AppState> = app.state();
    let Some(workspace) = state.workspaces.remove(label) else { return };
    end_daemon(&workspace);
    let terminal: State<Terminal> = app.state();
    terminal.close(label);
    // The window is gone from the sum the moment it is gone from the registry.
    apply_badge(app);
    if let Some(window) = app.get_webview_window(label) {
        // `destroy`, not `close`: close asks again through CloseRequested and
        // this would be a loop.
        let _ = window.destroy();
    }
    // Belt and braces for two windows closing at once, where both saw a
    // sibling still standing: an app with no workspaces left has nothing to be.
    if state.workspaces.is_empty() {
        app.exit(0);
    }
}

/// Retire one workspace's daemon. The stdin pipe closing is its notice to go;
/// terminate merely hurries it.
fn end_daemon(workspace: &Workspace) {
    drop(workspace.daemon_stdin.lock().unwrap().take());
    let taken = workspace.child.lock().unwrap().take();
    if let Some(mut child) = taken {
        terminate(&mut child, DAEMON_GRACE);
    }
}

/// SIGTERM, wait, then SIGKILL.
///
/// The daemon may be finishing the save the webview just sent: setBody is a
/// load, an atomic write and a git commit. Killing it outright is how that
/// work gets dropped. The webview's flush completing first is what actually
/// closes the race — this is the second line: a signal the daemon can be
/// taught to act on, and a bounded wait so an exit that is already under way
/// gets to finish.
fn terminate(child: &mut Child, grace: Duration) {
    #[cfg(unix)]
    // SAFETY: kill(2) with a pid we own and a valid signal number.
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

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

/// Put `ork` on the user's PATH: write the shim into the ork home, then link
/// to *it* from the first bin directory that will take a write.
///
/// The link target is the shim and never the bundle. A link into an .app
/// dangles the moment the app is replaced or moved, and while it holds it can
/// hand out a CLI from one build while the daemon comes from another — the
/// failure decision `01M1WGV04P` was ruled on. The shim resolves `current` at
/// run time instead, so it stays correct across every reinstall.
fn install_cli(app: &AppHandle) -> Outcome {
    let Some(home) = ork_home(app) else {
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
    // The shim runs whatever `current` names, and a launch is what points
    // `current` anywhere. Say so rather than linking to a path that resolves
    // to nothing — the shim's own failure would name node, not this.
    if !home::current_link(&home).exists() {
        let unstamped = !chassis_build_of(app).installable;
        return Outcome::Failed {
            message: if unstamped {
                // A source tree carries no build stamp, so there is no version
                // to install it under. This is the `tauri dev` case, and the
                // answer is `npm link` in packages/cli, not this menu item.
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

    let probes: Vec<(&str, Probe)> =
        BIN_DIRS.iter().map(|dir| (*dir, probe(Path::new(dir)))).collect();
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
        Err(err) => Outcome::Failed { message: format!("linking {}: {err}", dest.display()) },
    }
}

/// Where the recents document lives. The chassis is its only writer: the page
/// reads through `recent_repos` and edits through `remove_recent`, so there is
/// never a second process racing this file.
fn recents_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(recents::FILE))
}

fn read_recents(app: &AppHandle) -> Vec<Recent> {
    let Some(file) = recents_file(app) else { return Vec::new() };
    recents::parse(&std::fs::read_to_string(file).unwrap_or_default())
}

/// Replace the document: a temp file beside it, then a rename over it. Beside
/// it because rename is only atomic within one filesystem, and the point of the
/// rename is that a crash mid-write leaves the previous list rather than half
/// of this one.
fn write_recents(app: &AppHandle, repos: &[Recent]) {
    let Some(file) = recents_file(app) else { return };
    let Some(dir) = file.parent() else { return };
    let Ok(json) = serde_json::to_string_pretty(&recents::document(repos)) else { return };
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

/// Record a repo whose daemon just came up. Canonicalized here so that the same
/// repo reached by a symlink, a relative path or a trailing slash is one entry
/// — and so that what is stored is exactly what a later open hands the daemon
/// as `--repo`.
fn note_opened(app: &AppHandle, path: &str) {
    let path = std::fs::canonicalize(path)
        .map_or_else(|_| path.to_string(), |found| found.display().to_string());
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs());
    let name = recents::repo_name(&path);
    let entry = Recent { path, name, last_opened: recents::iso8601(seconds) };
    write_recents(app, &recents::upsert(read_recents(app), entry));
    // A bar that could not be rebuilt is a stale Open Recent, never a failed
    // open: the list on disk is what the page and the next rebuild read.
    let _ = install_menu(app);
}

#[tauri::command]
fn recent_repos(app: AppHandle) -> Vec<recents::Entry> {
    recents::flag(&read_recents(&app), |path| Path::new(path).exists())
}

/// Drop `path` and answer with what is left — the removal and the refresh in
/// one round trip.
#[tauri::command]
fn remove_recent(app: AppHandle, path: String) -> Vec<recents::Entry> {
    let repos = recents::remove(read_recents(&app), &path);
    write_recents(&app, &repos);
    let _ = install_menu(&app);
    recents::flag(&repos, |path| Path::new(path).exists())
}

/// The window a menu click acts on: whatever is in front, or the first one
/// there. A menu event carries an id and nothing else — not the window — and
/// on macOS the bar belongs to the app, so the focused window is what "this
/// window" means for File > Open.
fn front_window(app: &AppHandle) -> Option<WebviewWindow> {
    let mut windows: Vec<(String, WebviewWindow)> = app.webview_windows().into_iter().collect();
    // A HashMap has no order, and "whichever one the map happened to yield"
    // is not an answer a reader can predict when nothing is focused.
    windows.sort_by(|(a, _), (b, _)| a.cmp(b));
    windows
        .iter()
        .find(|(_, window)| window.is_focused().unwrap_or(false))
        .or_else(|| windows.first())
        .map(|(_, window)| window.clone())
}

/// The native folder picker, shown and waited on, answering the chosen path or
/// None for a cancel. Blocking, so it is called from a spawned thread and never
/// from the event loop — that is the thread that has to run the dialog.
fn pick_folder(app: &AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("Open Repo")
        .blocking_pick_folder()
        .and_then(|picked| picked.into_path().ok())
        .map(|path| path.display().to_string())
}

/// The folder picker for the welcome page's own Choose…. The page opens what
/// comes back through `open_repo`, so a cancel is a no-op it never hears about.
///
/// `async` because the picker blocks: an async command runs off the event loop,
/// which is the thread the dialog needs.
#[tauri::command]
async fn pick_repo(app: AppHandle) -> Option<String> {
    pick_folder(&app)
}

/// The whole menu bar, built from the recents list as it stands.
///
/// Rebuilt rather than edited: a Tauri menu is fixed once it is set, so Open
/// Recent can only follow the list by way of a new bar. Every write to the list
/// calls this, which is what keeps the submenu and the file one story.
///
/// Quit is ours rather than the predefined item because the predefined one
/// terminates the NSApplication directly — the event loop never sees
/// ExitRequested and the flush ask never fires — and ours routes Cmd-Q through
/// the same latch as the window close. Edit and Window are predefined items
/// rebuilt here, because set_menu replaces the whole bar and losing the Edit
/// menu kills copy/paste in the webview.
/// One Open Recent submenu, built from items that already carry their ids.
///
/// Nothing opened yet leaves the submenu there and greyed: that is what a mac
/// menu says for "nothing to reopen", where one that opens on nothing reads as
/// a bug.
fn recents_submenu(
    app: &AppHandle,
    title: &str,
    items: Vec<menu::RecentItem>,
) -> tauri::Result<tauri::menu::Submenu<Wry>> {
    let entries: Vec<MenuItem<Wry>> = items
        .into_iter()
        .map(|entry| MenuItemBuilder::with_id(entry.id, entry.label).build(app))
        .collect::<tauri::Result<_>>()?;
    let listed: Vec<&dyn IsMenuItem<Wry>> =
        entries.iter().map(|entry| entry as &dyn IsMenuItem<Wry>).collect();
    SubmenuBuilder::new(app, title).enabled(!listed.is_empty()).items(&listed).build()
}

fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let install = MenuItemBuilder::with_id("ork-install-cli", "Install 'ork' command in PATH")
        .build(app)?;
    // Disabled on purpose: it is a label, not a command. The stamp is the one
    // fact a bug report needs and the one `ork version` prints, so a glance at
    // this menu answers "which build is this?" without a terminal.
    let build =
        MenuItemBuilder::with_id("ork-build", home::menu_label(chassis_build_of(app).manifest.shown()))
        .enabled(false)
        .build(app)?;
    let quit =
        MenuItemBuilder::with_id("ork-quit", "Quit ork").accelerator("CmdOrCtrl+Q").build(app)?;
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

    let open = MenuItemBuilder::with_id("ork-open-repo", "Open Repo…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    // Both Open verbs, side by side (decision `01M11DYFC3`, rule 1): one
    // replaces the repo in this window, one spawns a workspace of its own.
    let open_new = MenuItemBuilder::with_id("ork-open-repo-new", "Open Repo in New Window…")
        .accelerator("CmdOrCtrl+Shift+O")
        .build(app)?;
    let repos = read_recents(app);
    let recent = recents_submenu(app, "Open Recent", menu::recent_items(&repos))?;
    // A native menu item cannot be Cmd-clicked — the event carries an id and
    // nothing else — so the modifier half of rule 5 is a submenu of its own
    // here. On the welcome page, where the rows are ordinary DOM, the
    // modifier and the right-click both work as the rule words them.
    let recent_new = recents_submenu(
        app,
        "Open Recent in New Window",
        menu::recent_new_window_items(&repos),
    )?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&open)
        .item(&open_new)
        .separator()
        .item(&recent)
        .item(&recent_new)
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
    let window = SubmenuBuilder::new(app, "Window").minimize().close_window().build()?;
    app.set_menu(MenuBuilder::new(app).items(&[&app_menu, &file, &edit, &window]).build()?)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_macos_fps::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .manage(Terminal::default())
        .invoke_handler(tauri::generate_handler![
            daemon_endpoint,
            drafts_flushed,
            init_repo,
            launch_state,
            open_repo,
            open_repo_in_new_window,
            pick_repo,
            recent_repos,
            relaunch_daemon,
            remove_recent,
            service_marker,
            service_reconnect,
            set_badge,
            terminal_endpoint
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if close_workspace(window.app_handle(), window.label()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle();
            // Before the menu (which reads the stamp) and before any spawn:
            // the daemon must come from the same place the `ork` on PATH does.
            populate_home(handle);
            install_menu(handle)?;

            // The window `tauri.conf.json` declares is the first workspace,
            // registered before anything can ask about it.
            let state: State<AppState> = app.state();
            let workspace = state.workspaces.open(FIRST);
            let Some(window) = handle.get_webview_window(FIRST) else { return Ok(()) };

            // Boot resolution: ORK_REPO, else cwd — unless cwd is "/", the
            // Finder/Dock signature, which is NoRepo without a spawn. The set
            // of open windows is a per-launch arrangement and is not restored
            // (decision `01M11DYFC3`, rule 4): boot opens this one repo in
            // this one window, exactly as it always did. The hello wait is
            // synchronous here on purpose: terminal launches behave exactly as
            // before, endpoint ready before the page asks.
            if let Some(repo) = boot_repo(
                std::env::var("ORK_REPO").ok(),
                std::env::current_dir().ok().as_deref(),
            ) {
                let _ = apply_launch(&window, LaunchEvent::Open { path: repo.clone() });
                let outcome = spawn_daemon(handle, &workspace, &repo);
                if matches!(outcome, HelloOutcome::Hello(_)) {
                    note_opened(handle, &repo);
                }
                if let HelloOutcome::Failure { code, message } = &outcome {
                    eprintln!("ork: daemon failed to start: {code}: {message}");
                    eprintln!("ork: the UI will show 'daemon offline'; fix and relaunch");
                }
                let _ = apply_launch(
                    &window,
                    LaunchEvent::Settled { outcome, source: LaunchSource::Boot },
                );
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            // An Open Recent item carries its repo in its id, so it is matched
            // by prefix rather than by name — the ids are the list, and the
            // list is whatever was opened. The two submenus carry two
            // prefixes, which is the whole of replace versus spawn here.
            if let Some(path) = menu::recent_new_window_path(event.id().as_ref()) {
                let app = app.clone();
                let path = path.to_string();
                std::thread::spawn(move || new_workspace(&app, Some(path)));
                return;
            }
            if let Some(path) = menu::recent_path(event.id().as_ref()) {
                // A refused open is another in flight, which the launch state
                // is already telling the page about.
                if let Some(window) = front_window(app) {
                    let _ = user_open(&window, path.to_string(), Duplicates::Refuse);
                }
                return;
            }
            match event.id().as_ref() {
                "ork-quit" => {
                    if !request_quit(app) {
                        app.exit(0); // already mid-flush or emit failed: just go
                    }
                }
                // Off the event loop, because the picker blocks on the thread
                // that would have to run the dialog. A cancel opens nothing.
                "ork-open-repo" => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let Some(path) = pick_folder(&app) else { return };
                        if let Some(window) = front_window(&app) {
                            let _ = user_open(&window, path, Duplicates::Refuse);
                        }
                    });
                }
                // Off the event loop twice over: the picker blocks, and so
                // does building the window it opens into.
                "ork-open-repo-new" => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        if let Some(path) = pick_folder(&app) {
                            new_workspace(&app, Some(path));
                        }
                    });
                }
                // Off the event loop for the same reason: blocking_show blocks
                // on the thread that would have to run the dialog.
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
            // Cmd-Q does not go through the window's close request, so the
            // same ask hangs off the app's exit as well — and it is one ask
            // per workspace, all of them before any daemon is signalled.
            RunEvent::ExitRequested { api, .. } => {
                if request_quit(app) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                let state: State<AppState> = app.state();
                for (_, workspace) in state.workspaces.all() {
                    end_daemon(&workspace);
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The LaunchServices default, near enough: what a Dock launch inherits.
    const DOCK: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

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
        assert!(path.ends_with(DOCK), "the inherited PATH is added to, never replaced: {path}");
    }

    #[test]
    fn a_path_that_already_has_homebrew_keeps_it() {
        // A terminal launch: the duplicate is harmless — the earlier entry
        // resolves and everything the user had is still behind it.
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
        // Not "ours plus an empty entry": an empty entry is the working
        // directory, and a child of ours resolving commands out of the repo
        // it was pointed at is not what any of this is for.
        assert_eq!(extended_path(Some(String::new())), "/opt/homebrew/bin:/usr/local/bin");
    }
}
