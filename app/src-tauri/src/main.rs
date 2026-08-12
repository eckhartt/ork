// ork desktop shell.
//
// Thin Rust chassis (design decision 1): window management plus supervising
// the Node daemon as a child process. The daemon runs on *system* Node —
// never pkg-compiled — and owns everything with weight. Tauri IPC carries
// shell chrome only; the single `daemon_endpoint` command merely hands the
// webview its loopback address, which is bootstrap, not data plane.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

/// How long the webview gets to finish saving before the window goes anyway.
/// The saves are local RPC to a daemon on this machine; anything slower than
/// this is a daemon in trouble, and a daemon in trouble must not block quit.
const FLUSH_GRACE: Duration = Duration::from_millis(2000);

/// How long the daemon gets to exit on its own after SIGTERM.
const DAEMON_GRACE: Duration = Duration::from_millis(2000);

/// Asked when the window is going away.
const FLUSH_EVENT: &str = "ork:flush-drafts";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct UiEndpoint {
    port: u16,
    token: String,
}

#[derive(serde::Deserialize)]
struct DaemonHello {
    ui: Option<UiEndpoint>,
}

#[derive(Default)]
struct AppState {
    child: Mutex<Option<Child>>,
    /// The daemon's stdin, held open and never written to. Its closing is what
    /// tells a `--supervised` daemon we are gone, so this handle must outlive
    /// everything else here: drop it early and the daemon exits under us.
    daemon_stdin: Mutex<Option<ChildStdin>>,
    endpoint: Mutex<Option<UiEndpoint>>,
    /// Set once the webview has been asked to save. Both close paths check it,
    /// so the ask happens once and a second attempt is let straight through.
    closing: AtomicBool,
}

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

fn daemon_script() -> PathBuf {
    if let Ok(path) = std::env::var("ORK_DAEMON_JS") {
        return path.into();
    }
    // Dev layout: monorepo sibling. Packaged resource resolution is deferred
    // with bundling itself (bundle.active = false).
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/daemon/dist/main.js")
}

fn repo_root() -> String {
    std::env::var("ORK_REPO").unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|dir| dir.display().to_string())
            .unwrap_or_else(|_| ".".into())
    })
}

/// Start the daemon with its lifetime tied to ours.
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
fn spawn_daemon(state: &AppState) -> Result<(), String> {
    let mut child = Command::new(node_binary())
        .arg(daemon_script())
        .arg("--repo")
        .arg(repo_root())
        .arg("--supervised")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("spawning daemon: {err}"))?;

    let stdin = child.stdin.take().ok_or("daemon stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("daemon stdout unavailable")?;
    let mut hello_line = String::new();
    BufReader::new(stdout)
        .read_line(&mut hello_line)
        .map_err(|err| format!("reading daemon hello: {err}"))?;
    let hello: DaemonHello = serde_json::from_str(&hello_line)
        .map_err(|err| format!("parsing daemon hello: {err} (got: {hello_line})"))?;

    *state.endpoint.lock().unwrap() = hello.ui;
    *state.daemon_stdin.lock().unwrap() = Some(stdin);
    *state.child.lock().unwrap() = Some(child);
    Ok(())
}

#[tauri::command]
fn daemon_endpoint(state: State<AppState>) -> Option<UiEndpoint> {
    state.endpoint.lock().unwrap().clone()
}

/// The webview reports it has finished saving; nothing is holding quit now.
#[tauri::command]
fn drafts_flushed(app: AppHandle) {
    // Off this thread: exit() is dispatched through the event loop and must
    // not be issued from a command running on it.
    std::thread::spawn(move || app.exit(0));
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
fn request_flush(app: &AppHandle) -> bool {
    let state: State<AppState> = app.state();
    if state.closing.swap(true, Ordering::SeqCst) {
        return false; // already asked — this attempt goes through
    }
    if app.emit(FLUSH_EVENT, ()).is_err() {
        return false;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FLUSH_GRACE);
        app.exit(0);
    });
    true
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

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_macos_fps::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![daemon_endpoint, drafts_flushed])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if request_flush(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            // Custom menu because of one item: the default menu's Quit is the
            // predefined item, which terminates the NSApplication directly —
            // the event loop never sees ExitRequested and the flush ask below
            // never fires. Our Quit routes Cmd-Q through the same latch as
            // the window close. Everything else is rebuilt predefined items,
            // because set_menu replaces the whole bar and losing the Edit
            // menu kills copy/paste in the webview.
            let quit = MenuItemBuilder::with_id("ork-quit", "Quit ork")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?;
            let app_menu = SubmenuBuilder::new(app, "ork")
                .hide()
                .hide_others()
                .separator()
                .item(&quit)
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
            app.set_menu(MenuBuilder::new(app).items(&[&app_menu, &edit, &window]).build()?)?;

            let state: State<AppState> = app.state();
            if let Err(err) = spawn_daemon(&state) {
                eprintln!("ork: daemon failed to start: {err}");
                eprintln!("ork: the UI will show 'daemon offline'; fix and relaunch");
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id() == "ork-quit" && !request_flush(app) {
                app.exit(0); // already mid-flush or emit failed: just go
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building ork")
        .run(|app, event| match event {
            // Cmd-Q does not go through the window's close request, so the
            // same ask hangs off the app's exit as well.
            RunEvent::ExitRequested { api, .. } => {
                if request_flush(app) {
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
