//! The pure half of the native service host, for `cargo test` in the headless
//! build. The binary includes the same file by `#[path]` from its own source.
#[path = "../../../app/src-tauri/src/service_host.rs"]
pub mod service_host;
