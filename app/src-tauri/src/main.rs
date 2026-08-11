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
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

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
    endpoint: Mutex<Option<UiEndpoint>>,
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

fn spawn_daemon(state: &AppState) -> Result<(), String> {
    let mut child = Command::new(node_binary())
        .arg(daemon_script())
        .arg("--repo")
        .arg(repo_root())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("spawning daemon: {err}"))?;

    let stdout = child.stdout.take().ok_or("daemon stdout unavailable")?;
    let mut hello_line = String::new();
    BufReader::new(stdout)
        .read_line(&mut hello_line)
        .map_err(|err| format!("reading daemon hello: {err}"))?;
    let hello: DaemonHello = serde_json::from_str(&hello_line)
        .map_err(|err| format!("parsing daemon hello: {err} (got: {hello_line})"))?;

    *state.endpoint.lock().unwrap() = hello.ui;
    *state.child.lock().unwrap() = Some(child);
    Ok(())
}

#[tauri::command]
fn daemon_endpoint(state: State<AppState>) -> Option<UiEndpoint> {
    state.endpoint.lock().unwrap().clone()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_macos_fps::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![daemon_endpoint])
        .setup(|app| {
            let state: State<AppState> = app.state();
            if let Err(err) = spawn_daemon(&state) {
                eprintln!("ork: daemon failed to start: {err}");
                eprintln!("ork: the UI will show 'daemon offline'; fix and relaunch");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ork")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let state: State<AppState> = app.state();
                let taken = state.child.lock().unwrap().take();
                if let Some(mut child) = taken {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        });
}
