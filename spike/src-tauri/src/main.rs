// ork step-0 webview spike.
//
// Deliberately empty chassis: no commands, no IPC beyond Tauri's defaults.
// The spike measures what the webview itself can render; the design doc
// reserves Tauri IPC for shell chrome, so the chassis has nothing to say in
// the data plane. Sole exception: the macos-fps plugin below, a perf
// experiment against WKWebView's near-60fps rendering-update heuristic.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_macos_fps::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
