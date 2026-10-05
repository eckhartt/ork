//! The chassis's native bridge to ClientPersistence (`01M44WRCFC`): the
//! window's open graphs, selection, preferences and per-graph views, kept on
//! this device with no daemon.
//!
//! The store itself is the CLI's — one TypeScript implementation of the
//! format, the lock and the validators — so the chassis runs one
//! `ork device-state bridge` per request: one JSON request on stdin, one
//! JSON line back, bounded by a deadline. Nothing here elects or contacts the
//! service, and the home is the one this process runs under (`ORK_HOME`,
//! else `~/.ork`), inherited by the child; the webview cannot name one.
//!
//! Deliberately free of Tauri, so its logic and its real-process round trip
//! can be compiled and tested on a machine that cannot build the GUI.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

/// How long one request may take. A store write is a lock, two fsyncs and a
/// rename; this is for a stuck process, not a slow disk.
pub const DEVICE_STATE_DEADLINE: Duration = Duration::from_secs(15);

/// The only operations a webview may ask for.
pub const DEVICE_STATE_OPS: [&str; 4] = ["readState", "patchState", "readView", "writeView"];

/// The bridge itself failed: no answer, an unreadable one, or none in time.
/// A write that ends here was not confirmed saved — the page keeps it pending.
pub const ORK_DEVICE_STATE_BRIDGE: &str = "ORK_DEVICE_STATE_BRIDGE";
const ORK_BAD_REQUEST: &str = "ORK_BAD_REQUEST";
const ORK_NO_BUN: &str = "ORK_NO_BUN";

/// What the page receives as the rejection: the store's own code where it
/// answered, or the bridge's.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct BridgeError {
    pub code: String,
    pub message: String,
}

fn error(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError { code: code.into(), message: message.into() }
}

/// The request as the line written to the child, or why it is not one.
///
/// Checked here as well as in the CLI so a request naming anything but the
/// four operations never starts a process at all.
pub fn request_line(request: &Value) -> Result<String, BridgeError> {
    let object = request
        .as_object()
        .ok_or_else(|| error(ORK_BAD_REQUEST, "a device-state request is not an object"))?;
    let op = object.get("op").and_then(Value::as_str).unwrap_or("");
    if !DEVICE_STATE_OPS.contains(&op) {
        return Err(error(ORK_BAD_REQUEST, format!("'{op}' is not a device-state bridge operation")));
    }
    let mut line = serde_json::to_string(request).map_err(|err| error(ORK_BAD_REQUEST, err.to_string()))?;
    line.push('\n');
    Ok(line)
}

/// The child's answer: its result, its refusal, or — for anything else — a
/// bridge failure that says nothing was confirmed.
pub fn parse_answer(stdout: &str) -> Result<Value, BridgeError> {
    let line = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
    let unreadable = || {
        error(
            ORK_DEVICE_STATE_BRIDGE,
            "the device-state bridge gave no readable answer, so nothing is confirmed saved",
        )
    };
    let answer: Value = serde_json::from_str(line).map_err(|_| unreadable())?;
    match answer.get("ok").and_then(Value::as_bool) {
        Some(true) => answer.get("result").cloned().ok_or_else(unreadable),
        Some(false) => {
            let failure = answer.get("error").ok_or_else(unreadable)?;
            let code = failure.get("code").and_then(Value::as_str).ok_or_else(unreadable)?;
            let message = failure.get("message").and_then(Value::as_str).unwrap_or("");
            Err(error(code, message))
        }
        None => Err(unreadable()),
    }
}

/// Run one request through `bun <cli> device-state bridge`.
pub fn run(bun: &Path, cli: &Path, path_env: &str, request: &Value) -> Result<Value, BridgeError> {
    run_with_deadline(bun, cli, path_env, request, DEVICE_STATE_DEADLINE)
}

pub fn run_with_deadline(
    bun: &Path,
    cli: &Path,
    path_env: &str,
    request: &Value,
    deadline: Duration,
) -> Result<Value, BridgeError> {
    let line = request_line(request)?;
    let spawned = Command::new(bun)
        .arg(cli)
        .args(["device-state", "bridge"])
        .env("PATH", path_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(error(ORK_NO_BUN, format!("could not run {}: {err}", bun.display())))
        }
        Err(err) => {
            return Err(error(ORK_DEVICE_STATE_BRIDGE, format!("could not run {}: {err}", bun.display())))
        }
    };
    // Read both pipes on their own threads: an answer larger than a pipe
    // buffer must not wedge the child against a parent that is only waiting.
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let out = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let err = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    if let Some(mut stdin) = child.stdin.take() {
        // A child that died before reading answers through its stdout below.
        let _ = stdin.write_all(line.as_bytes());
    }
    let until = Instant::now() + deadline;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error(
                    ORK_DEVICE_STATE_BRIDGE,
                    format!(
                        "the device-state bridge did not answer within {} s; whether it saved is unknown",
                        deadline.as_secs()
                    ),
                ));
            }
            Err(err) => return Err(error(ORK_DEVICE_STATE_BRIDGE, err.to_string())),
        }
    }
    let printed = out.join().unwrap_or_default();
    let diagnostics = err.join().unwrap_or_default();
    if !diagnostics.trim().is_empty() {
        eprintln!("ork device-state bridge: {}", diagnostics.trim());
    }
    parse_answer(&printed)
}

/// **Test-only** opt-in: the environment variable a tester sets on the chassis
/// to put the window's arrangement on ClientPersistence, with the graph
/// associations they choose — `{"graphs":[{"checkout","serviceId","graphId"}]}`.
/// Unset, the production daemon adapter stays; nothing derives an identity.
pub const TEST_ASSOCIATIONS_ENV: &str = "ORK_TEST_DEVICE_STATE_ASSOCIATIONS";

/// The tester's associations as JSON, or `None` for "not opted in". The page
/// checks the shape strictly; unparseable text is reported and ignored.
pub fn test_associations(raw: Option<String>) -> Option<Value> {
    let raw = raw.filter(|text| !text.trim().is_empty())?;
    match serde_json::from_str::<Value>(&raw) {
        Ok(value) => Some(value),
        Err(err) => {
            eprintln!("ork: ignoring {TEST_ASSOCIATIONS_ENV}: {err}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_four_operations_become_a_request() {
        assert!(request_line(&json!({ "op": "readState" })).unwrap().ends_with('\n'));
        for bad in [json!({ "op": "exec" }), json!({}), json!("readState"), json!({ "op": 3 })] {
            assert_eq!(request_line(&bad).unwrap_err().code, ORK_BAD_REQUEST);
        }
    }

    #[test]
    fn an_answer_is_a_result_a_refusal_or_unconfirmed() {
        assert_eq!(parse_answer("{\"ok\":true,\"result\":{\"revision\":2}}\n").unwrap(), json!({ "revision": 2 }));
        let refused = parse_answer(
            "noise\n{\"ok\":false,\"error\":{\"code\":\"ORK_DEVICE_STATE_WRITE_FAILED\",\"message\":\"nothing was saved\"}}\n",
        )
        .unwrap_err();
        assert_eq!(refused.code, "ORK_DEVICE_STATE_WRITE_FAILED");
        for bad in ["", "not json", "{\"ok\":true}", "{\"result\":1}", "{\"ok\":false,\"error\":{}}"] {
            assert_eq!(parse_answer(bad).unwrap_err().code, ORK_DEVICE_STATE_BRIDGE, "{bad}");
        }
    }

    #[test]
    fn the_test_opt_in_is_off_unless_set_to_json() {
        assert_eq!(test_associations(None), None);
        assert_eq!(test_associations(Some("  ".into())), None);
        assert_eq!(test_associations(Some("{not json".into())), None);
        assert_eq!(
            test_associations(Some("{\"graphs\":[]}".into())),
            Some(json!({ "graphs": [] }))
        );
    }

    #[test]
    fn a_missing_bun_is_named() {
        let failed = run(
            Path::new("/nonexistent/bun"),
            Path::new("/nonexistent/ork.mjs"),
            "/usr/bin",
            &json!({ "op": "readState" }),
        )
        .unwrap_err();
        assert_eq!(failed.code, ORK_NO_BUN);
    }

    /// The real round trip: Bun, the CLI, ClientPersistence on disk, and a
    /// fresh process for every request — every read is a restart. Runs where
    /// `ORK_TEST_BUN` and `ORK_TEST_CLI_JS` name them and `ORK_HOME` is a
    /// disposable home; skipped otherwise.
    #[test]
    fn a_patch_survives_into_a_new_process() {
        let (Ok(bun), Ok(cli), Ok(home)) =
            (std::env::var("ORK_TEST_BUN"), std::env::var("ORK_TEST_CLI_JS"), std::env::var("ORK_HOME"))
        else {
            eprintln!("skipped: ORK_TEST_BUN, ORK_TEST_CLI_JS and a disposable ORK_HOME are not all set");
            return;
        };
        assert!(home.contains("ork-device-bridge-test"), "refusing a home that is not disposable: {home}");
        let path = std::env::var("PATH").unwrap_or_default();
        let (bun, cli) = (Path::new(&bun), Path::new(&cli));
        let a = json!({ "serviceId": "svc-1", "graphId": "G1" });
        let b = json!({ "serviceId": "svc-1", "graphId": "G2" });

        let saved = run(
            bun,
            cli,
            &path,
            &json!({ "op": "patchState", "patch": { "open": [a, b], "selected": b, "preferences": { "panelWidth": 512 } } }),
        )
        .unwrap();
        assert_eq!(saved["revision"], json!(1));

        let state = run(bun, cli, &path, &json!({ "op": "readState" })).unwrap();
        assert_eq!(state["open"], json!([a, b]));
        assert_eq!(state["selected"], b);
        assert_eq!(state["preferences"]["panelWidth"], json!(512));

        let refused =
            run(bun, cli, &path, &json!({ "op": "patchState", "patch": { "open": [a] } })).unwrap_err();
        assert_eq!(refused.code, "ORK_DEVICE_STATE_BAD_PATCH");

        run(bun, cli, &path, &json!({ "op": "writeView", "ref": a, "patch": { "presentation": { "viewMode": "tree" } } }))
            .unwrap();
        let view = run(bun, cli, &path, &json!({ "op": "readView", "ref": a })).unwrap();
        assert_eq!(view["view"]["presentation"]["viewMode"], json!("tree"));
        let other = run(bun, cli, &path, &json!({ "op": "readView", "ref": { "serviceId": "svc-2", "graphId": "G1" } }))
            .unwrap();
        assert_eq!(other["view"]["presentation"]["viewMode"], json!("nested"));
    }
}
