// ork step-0 webview spike.
//
// Deliberately empty chassis: no commands, no plugins, no IPC beyond Tauri's
// defaults. The spike measures what the webview itself can render; the design
// doc reserves Tauri IPC for shell chrome, so the chassis has nothing to say
// in the data plane.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
