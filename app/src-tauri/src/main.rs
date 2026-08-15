// ork desktop shell.
//
// Thin Rust chassis (design decision 1): window management plus supervising
// the Node daemon as a child process. The daemon runs on *system* Node —
// never pkg-compiled — and owns everything with weight. Tauri IPC carries
// shell chrome only; the single `daemon_endpoint` command merely hands the
// webview its loopback address, which is bootstrap, not data plane.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod init;
mod install;
mod launch;
mod menu;
mod recents;
mod terminal;

use std::io::{BufRead, BufReader};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{IsMenuItem, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use init::{classify_init, init_args, InitOutcome};
use install::{Occupant, Outcome, Placement, Plan, Probe, BIN_DIRS};
use launch::{
    advance, boot_repo, classify_hello, hello_timed_out, HelloOutcome, LaunchEvent, LaunchSource,
    LaunchState, UiEndpoint, ORK_DAEMON,
};
use recents::Recent;
use terminal::Terminal;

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

/// Why a flush is being asked for. The purpose rides the event to the page,
/// comes back on `drafts_flushed`, and decides what completion does: quit
/// exits, switch resolves a chassis-side continuation.
#[derive(Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum FlushPurpose {
    Quit,
    Switch,
}

/// What a switch resolves into once the page's saves have landed: terminate
/// the old daemon, spawn the new one, settle the launch state on its answer.
type Continuation = Box<dyn FnOnce(&AppHandle) + Send>;

/// One flush ask in flight.
struct FlushOp {
    purpose: FlushPurpose,
    /// Which ask this is, so a grace timer armed for an ask a quit has since
    /// superseded stands down instead of resolving the wrong operation.
    generation: u64,
    continuation: Option<Continuation>,
}

#[derive(Default)]
struct FlushState {
    current: Option<FlushOp>,
    generation: u64,
}

#[derive(Default)]
struct AppState {
    child: Mutex<Option<Child>>,
    /// The daemon's stdin, held open and never written to. Its closing is what
    /// tells a `--supervised` daemon we are gone, so this handle must outlive
    /// everything else here: drop it early and the daemon exits under us.
    daemon_stdin: Mutex<Option<ChildStdin>>,
    endpoint: Mutex<Option<UiEndpoint>>,
    /// Where the chassis stands with respect to a repo. All transitions go
    /// through `apply_launch`, which is what keeps state and page in step.
    launch: Mutex<LaunchState>,
    /// The flush ask in flight, if any. Every close path checks it, so the
    /// ask happens once per operation and a second quit attempt is let
    /// straight through.
    flush: Mutex<FlushState>,
}

/// The bin directories a Dock launch never hears about: Homebrew's prefixes,
/// Apple Silicon's first, in the same order the CLI gets linked in.
const CHILD_BIN_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// GUI apps on macOS don't inherit the shell PATH; probe the usual homes.
fn node_binary() -> String {
    if let Ok(node) = std::env::var("ORK_NODE") {
        return node;
    }
    for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
        if Path::new(candidate).exists() {
            return candidate.to_string();
        }
    }
    "node".to_string()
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

fn daemon_script(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("ORK_DAEMON_JS") {
        return path.into();
    }
    // Packaged layout: the single-file bundle (scripts/bundle-resources.mjs).
    // Chosen by probing for the file, never cfg(debug_assertions), so the
    // binary behaves the same wherever the resource actually is.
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

/// The one-shot initializer, resolved exactly the way the daemon script is —
/// override, packaged resource, dev tree — because it ships beside it and has
/// to be findable wherever that one is.
fn init_script(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("ORK_INIT_JS") {
        return path.into();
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
fn spawn_daemon(app: &AppHandle, state: &AppState, repo: &str) -> HelloOutcome {
    let failure = |message: String| HelloOutcome::Failure { code: ORK_DAEMON.into(), message };
    let mut child = match Command::new(node_binary())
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
            *state.endpoint.lock().unwrap() = Some(endpoint.clone());
            *state.daemon_stdin.lock().unwrap() = Some(stdin);
            *state.child.lock().unwrap() = Some(child);
        }
        HelloOutcome::Failure { .. } => {
            // A daemon that reported failure is exiting; one that answered
            // garbage or nothing cannot be trusted with the socket. Either
            // way terminate reaps it, and dropping `stdin` here closes the
            // supervision pipe as a second notice.
            terminate(&mut child, DAEMON_GRACE);
            *state.endpoint.lock().unwrap() = None;
        }
    }
    outcome
}

/// Apply `event` to the launch state, mirror the new state to the page, and
/// hand back what was replaced alongside what now stands. Busy applies
/// nothing and emits nothing.
fn apply_launch(
    app: &AppHandle,
    event: LaunchEvent,
) -> Result<(LaunchState, LaunchState), launch::Busy> {
    let state: State<AppState> = app.state();
    let mut current = state.launch.lock().unwrap();
    let next = advance(&current, event)?;
    let previous = std::mem::replace(&mut *current, next.clone());
    drop(current);
    let _ = app.emit(LAUNCH_EVENT, &next);
    Ok((previous, next))
}

/// Send the webview back to the app's root route. A fresh document re-runs
/// endpoint discovery via `daemon_endpoint`; nothing re-discovers in place.
/// The hash is dropped deliberately — it deep-links a node id in the
/// previous repo's graph.
fn reload_root(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let Ok(mut url) = window.url() else { return };
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    let _ = window.navigate(url);
}

/// Retire whatever daemon is up, spawn one for `path`, settle the launch
/// state on its answer, and send the page back to the root route either way:
/// on hello the fresh page discovers the new endpoint, on failure it shows
/// the failure (today's page shows offline until the welcome page lands).
/// Blocks up to the hello deadline — runs off the main thread.
fn swap_daemon(app: &AppHandle, path: &str) {
    let state: State<AppState> = app.state();
    // The stdin pipe closing is the old daemon's notice to go; terminate
    // merely hurries it.
    drop(state.daemon_stdin.lock().unwrap().take());
    let old = state.child.lock().unwrap().take();
    if let Some(mut child) = old {
        terminate(&mut child, DAEMON_GRACE);
    }
    let outcome = spawn_daemon(app, &state, path);
    // Recorded on the hello and nowhere else: a repo the daemon refused is not
    // a repo you opened, and a list of those is a list of dead ends.
    if matches!(outcome, HelloOutcome::Hello(_)) {
        note_opened(app, path);
    }
    let _ = apply_launch(app, LaunchEvent::Settled { outcome, source: LaunchSource::User });
    reload_root(app);
}

/// The user open flow, shared by open_repo and relaunch_daemon: claim the
/// state, and when a daemon is running ask the page to flush its drafts first
/// — the switch purpose — with the swap as the continuation. No running
/// daemon means nothing to save: straight to the swap, off this thread
/// (commands run on the event loop, and the swap blocks on the hello).
fn user_open(app: &AppHandle, path: String) -> Result<(), String> {
    // Claimed before the flush ask goes out: the continuation can run the
    // moment the page answers, and must find the state already `Opening`.
    let (previous, _) = apply_launch(app, LaunchEvent::Open { path: path.clone() })
        .map_err(|_| BUSY.to_string())?;
    let continuation: Continuation = {
        let path = path.clone();
        Box::new(move |app: &AppHandle| swap_daemon(app, &path))
    };
    if matches!(previous, LaunchState::Running { .. }) {
        if !request_flush(app, FlushPurpose::Switch, Some(continuation)) {
            // A quit is in flight and quit always wins: stand the claimed
            // state back down and report busy.
            let state: State<AppState> = app.state();
            *state.launch.lock().unwrap() = previous.clone();
            let _ = app.emit(LAUNCH_EVENT, &previous);
            return Err(BUSY.to_string());
        }
    } else {
        let app = app.clone();
        std::thread::spawn(move || swap_daemon(&app, &path));
    }
    Ok(())
}

#[tauri::command]
fn daemon_endpoint(state: State<AppState>) -> Option<UiEndpoint> {
    state.endpoint.lock().unwrap().clone()
}

#[tauri::command]
fn launch_state(state: State<AppState>) -> LaunchState {
    state.launch.lock().unwrap().clone()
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
    state: State<AppState>,
    terminal: State<Terminal>,
) -> Result<terminal::Endpoint, String> {
    let cwd = match &*state.launch.lock().unwrap() {
        LaunchState::Running { path, .. } => Some(path.clone()),
        _ => None,
    };
    terminal.endpoint(cwd)
}

#[tauri::command]
fn open_repo(app: AppHandle, path: String) -> Result<(), String> {
    user_open(&app, path)
}

/// Open of the current path: respawn after a failure, full restart from
/// running. From `NoRepo` there is nothing to relaunch.
#[tauri::command]
fn relaunch_daemon(app: AppHandle) -> Result<(), String> {
    let state: State<AppState> = app.state();
    let path = match &*state.launch.lock().unwrap() {
        LaunchState::Running { path, .. } | LaunchState::Failed { path, .. } => path.clone(),
        LaunchState::Opening { .. } => return Err(BUSY.into()),
        LaunchState::NoRepo => return Err("no repo to relaunch".into()),
    };
    user_open(&app, path)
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
    match Command::new(node_binary())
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
fn init_repo(app: AppHandle, path: String, create_repo: bool) -> Result<(), String> {
    let (previous, _) = apply_launch(&app, LaunchEvent::Open { path: path.clone() })
        .map_err(|_| BUSY.to_string())?;
    std::thread::spawn(move || match run_init(&app, &path, create_repo) {
        InitOutcome::Created => {
            // From here it is an ordinary open, and `user_open` claims the
            // state itself — so this command's claim is stood back down first,
            // without emitting: the page is already showing the open, and the
            // state in the gap is one it would only have to unsee. Whatever
            // user_open then makes of it, the page hears about from user_open.
            let state: State<AppState> = app.state();
            *state.launch.lock().unwrap() = previous;
            let _ = user_open(&app, path);
        }
        InitOutcome::Failed { code, message } => {
            let _ = apply_launch(
                &app,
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
/// purpose does not match the ask in flight is from an operation a quit has
/// since superseded: it resolves nothing, the live ask gets its own report.
#[tauri::command]
fn drafts_flushed(app: AppHandle, purpose: FlushPurpose) {
    let state: State<AppState> = app.state();
    let generation = {
        let flush = state.flush.lock().unwrap();
        match &flush.current {
            Some(op) if op.purpose == purpose => op.generation,
            _ => return,
        }
    };
    // Off this thread: quit's exit() is dispatched through the event loop
    // and must not be issued from a command running on it.
    std::thread::spawn(move || finish_flush(&app, generation));
}

/// Ask the webview to save what it is holding, and answer whether the caller
/// should hold the window open for it.
///
/// macOS deallocates the WKWebView on window close and on Cmd-Q without ever
/// dispatching `beforeunload` or `pagehide`, so the page gets no teardown hook
/// of its own — unsaved body text would simply go. This is the hook: the ask
/// goes out, the page saves over ordinary RPC (the window is still alive, so
/// there is no beacon quota and it can wait for the daemon), and it calls
/// `drafts_flushed` when it is done. The grace timer means a page that never
/// answers costs two seconds, not a wedged quit.
///
/// The ask names what it is for. Quit is the original path: completion exits.
/// Switch runs the same save but resolves `continuation` instead, leaving the
/// app up — the hook the repo switch will hang "terminate the old daemon,
/// spawn the new one" on. One ask is in flight at a time: a repeat of the
/// same purpose collapses into it, a switch never displaces a quit, and a
/// quit over an in-flight switch supersedes it — quit is never blocked.
fn request_flush(app: &AppHandle, purpose: FlushPurpose, continuation: Option<Continuation>) -> bool {
    let state: State<AppState> = app.state();
    let mut flush = state.flush.lock().unwrap();
    if let Some(op) = &flush.current {
        if op.purpose == purpose || op.purpose == FlushPurpose::Quit {
            return false; // already asked — this attempt goes through
        }
    }
    flush.generation += 1;
    let generation = flush.generation;
    flush.current = Some(FlushOp { purpose, generation, continuation });
    drop(flush);
    let asked = app.emit(FLUSH_EVENT, purpose).is_ok();
    // The timer runs even when the emit failed: a page the ask cannot reach
    // is a silent page, and silence costs the grace period, after which the
    // operation resolves with its own purpose — never someone else's exit.
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FLUSH_GRACE);
        finish_flush(&app, generation);
    });
    asked
}

/// Resolve the flush operation `generation`, if it is still the ask in
/// flight — the completion report and the grace timer both land here, and
/// whichever comes second finds the operation gone (or superseded by a quit)
/// and stands down.
///
/// Quit exits without clearing the latch: exit() re-enters through
/// ExitRequested, and that re-entry passing straight through the latch is
/// what lets the app actually go. Switch clears the latch — a later ask, a
/// real quit included, flushes again — and hands the app to the continuation.
fn finish_flush(app: &AppHandle, generation: u64) {
    let state: State<AppState> = app.state();
    let mut flush = state.flush.lock().unwrap();
    let purpose = match &flush.current {
        Some(op) if op.generation == generation => op.purpose,
        _ => return,
    };
    match purpose {
        FlushPurpose::Quit => {
            drop(flush);
            app.exit(0);
        }
        FlushPurpose::Switch => {
            let continuation = flush.current.take().and_then(|op| op.continuation);
            drop(flush);
            if let Some(run) = continuation {
                run(app);
            }
        }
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

/// The bundled CLI, resolved the way the daemon script is: the packaged
/// resource when it is there, else the same artifact in the source tree.
fn cli_script(app: &AppHandle) -> PathBuf {
    if let Ok(bundled) = app
        .path()
        .resolve("resources/cli/ork.mjs", tauri::path::BaseDirectory::Resource)
    {
        if bundled.exists() {
            return bundled;
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/cli/ork.mjs")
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

/// Put `ork` on the user's PATH: make the bundled CLI executable, then link to
/// it from the first bin directory that will take a write.
fn install_cli(app: &AppHandle) -> Outcome {
    let target = cli_script(app);
    let Ok(found) = std::fs::metadata(&target) else {
        return Outcome::Failed {
            message: format!("the bundled command is missing: {}", target.display()),
        };
    };
    // The bundler leaves the artifact without its x-bit, and a shebang is only
    // any use on a file the kernel will run. Inside an .app this still works:
    // the copy belongs to whoever installed it.
    let mode = found.permissions().mode() | 0o111;
    if let Err(err) = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode)) {
        return Outcome::Failed {
            message: format!("making {} executable: {err}", target.display()),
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
        Ok(()) => Outcome::Linked { dest },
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
fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let install = MenuItemBuilder::with_id("ork-install-cli", "Install 'ork' command in PATH")
        .build(app)?;
    let quit =
        MenuItemBuilder::with_id("ork-quit", "Quit ork").accelerator("CmdOrCtrl+Q").build(app)?;
    let app_menu = SubmenuBuilder::new(app, "ork")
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
    let entries: Vec<MenuItem<Wry>> = menu::recent_items(&read_recents(app))
        .into_iter()
        .map(|entry| MenuItemBuilder::with_id(entry.id, entry.label).build(app))
        .collect::<tauri::Result<_>>()?;
    let listed: Vec<&dyn IsMenuItem<Wry>> =
        entries.iter().map(|entry| entry as &dyn IsMenuItem<Wry>).collect();
    // Nothing opened yet leaves the submenu there and greyed: that is what a
    // mac menu says for "nothing to reopen", where one that opens on nothing
    // reads as a bug.
    let recent = SubmenuBuilder::new(app, "Open Recent")
        .enabled(!listed.is_empty())
        .items(&listed)
        .build()?;
    let file = SubmenuBuilder::new(app, "File").item(&open).item(&recent).build()?;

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
            pick_repo,
            recent_repos,
            relaunch_daemon,
            remove_recent,
            terminal_endpoint
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if request_flush(window.app_handle(), FlushPurpose::Quit, None) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            install_menu(app.handle())?;

            // Boot resolution: ORK_REPO, else cwd — unless cwd is "/", the
            // Finder/Dock signature, which is NoRepo without a spawn. The
            // hello wait is synchronous here on purpose: terminal launches
            // behave exactly as before, endpoint ready before the page asks.
            if let Some(repo) = boot_repo(
                std::env::var("ORK_REPO").ok(),
                std::env::current_dir().ok().as_deref(),
            ) {
                let handle = app.handle();
                let _ = apply_launch(handle, LaunchEvent::Open { path: repo.clone() });
                let state: State<AppState> = app.state();
                let outcome = spawn_daemon(handle, &state, &repo);
                if matches!(outcome, HelloOutcome::Hello(_)) {
                    note_opened(handle, &repo);
                }
                if let HelloOutcome::Failure { code, message } = &outcome {
                    eprintln!("ork: daemon failed to start: {code}: {message}");
                    eprintln!("ork: the UI will show 'daemon offline'; fix and relaunch");
                }
                let _ = apply_launch(
                    handle,
                    LaunchEvent::Settled { outcome, source: LaunchSource::Boot },
                );
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            // An Open Recent item carries its repo in its id, so it is matched
            // by prefix rather than by name — the ids are the list, and the
            // list is whatever was opened.
            if let Some(path) = menu::recent_path(event.id().as_ref()) {
                // A refused open is another in flight, which the launch state
                // is already telling the page about.
                let _ = user_open(app, path.to_string());
                return;
            }
            match event.id().as_ref() {
                "ork-quit" => {
                    if !request_flush(app, FlushPurpose::Quit, None) {
                        app.exit(0); // already mid-flush or emit failed: just go
                    }
                }
                // Off the event loop, because the picker blocks on the thread
                // that would have to run the dialog. A cancel opens nothing.
                "ork-open-repo" => {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        if let Some(path) = pick_folder(&app) {
                            let _ = user_open(&app, path);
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
            // same ask hangs off the app's exit as well.
            RunEvent::ExitRequested { api, .. } => {
                if request_flush(app, FlushPurpose::Quit, None) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                let state: State<AppState> = app.state();
                let taken = state.child.lock().unwrap().take();
                if let Some(mut child) = taken {
                    terminate(&mut child, DAEMON_GRACE);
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
