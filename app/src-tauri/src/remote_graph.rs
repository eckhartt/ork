//! The chassis's native bridge to migrated graphs (`01M44WRMWZ`): every
//! graph request a window makes, and its live stream, run in the CLI's own
//! Bun process — never in the webview, and never against a daemon.
//!
//! A request is one `ork remote-graph bridge` process, exactly like a
//! device-state request: one JSON line in, one JSON line out, bounded by a
//! deadline. That process reads the profile, looks the key up in the OS
//! credential store and makes the authenticated HTTPS call; what comes back
//! to the page is the service's answer and never the key.
//!
//! A stream is one long-lived `ork remote-graph stream --profile <id>`
//! process: it mints the single-use ticket with the key and the profile's
//! configured Origin, holds the WebSocket, and prints each frame as a line.
//! This module relays those lines to a callback and the page's subscribe
//! frames back to its stdin. The ticket never leaves that process.
//!
//! Nothing here elects or contacts the local service host, and a failure is
//! the answer: there is no fallback. Deliberately free of Tauri, so its logic
//! and its real-process round trips compile and run on a machine that cannot
//! build the GUI.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

/// How long one bridge request may take. A write is a credential lookup (the
/// OS store may prompt), a durable record, and an HTTPS request with its own
/// 30-second limit; this bounds a stuck process, not a slow network.
pub const REMOTE_GRAPH_DEADLINE: Duration = Duration::from_secs(120);

/// The only operations a webview may ask the bridge for.
pub const REMOTE_GRAPH_OPS: [&str; 15] = [
    "mode",
    "profiles",
    "route",
    "graphs",
    "read",
    "write",
    "status",
    "draft",
    "drafts",
    "settings",
    "saveProfile",
    "associate",
    "setMode",
    "handover",
    "captureDraft",
];

/// The bridge gave no readable answer. For a write the page holds the
/// operation ID it chose and recovers the outcome by receipt; it is never
/// treated as "not applied".
pub const ORK_REMOTE_BRIDGE: &str = "ORK_REMOTE_BRIDGE";
const ORK_BAD_REQUEST: &str = "ORK_BAD_REQUEST";
const ORK_NO_BUN: &str = "ORK_NO_BUN";

/// The page's rejection: the service's or the CLI's own code where one
/// answered, or the bridge's.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct BridgeError {
    pub code: String,
    pub message: String,
}

fn error(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError {
        code: code.into(),
        message: message.into(),
    }
}

pub fn no_bun(message: String) -> BridgeError {
    error(ORK_NO_BUN, message)
}

pub fn unfinished() -> BridgeError {
    error(
        ORK_REMOTE_BRIDGE,
        "the bridge thread did not finish; the outcome is unknown",
    )
}

/// The request as the line written to the child, or why it is not one.
pub fn request_line(request: &Value) -> Result<String, BridgeError> {
    let object = request
        .as_object()
        .ok_or_else(|| error(ORK_BAD_REQUEST, "a remote-graph request is not an object"))?;
    let op = object.get("op").and_then(Value::as_str).unwrap_or("");
    if !REMOTE_GRAPH_OPS.contains(&op) {
        let message = format!("'{op}' is not a remote-graph bridge operation");
        return Err(error(ORK_BAD_REQUEST, message));
    }
    let mut line =
        serde_json::to_string(request).map_err(|err| error(ORK_BAD_REQUEST, err.to_string()))?;
    line.push('\n');
    Ok(line)
}

/// The child's last line: `{"ok":true,"result":…}` resolves with the result;
/// `{"ok":false,"error":{…}}` rejects with the whole error object (its code,
/// outcome, operation ID and receipt included); anything else is the bridge's
/// own failure.
pub fn parse_answer(stdout: &str) -> Result<Value, Value> {
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("");
    let unreadable = || {
        serde_json::json!({
            "code": ORK_REMOTE_BRIDGE,
            "message": "the remote-graph bridge gave no readable answer; the outcome is unknown",
        })
    };
    let answer: Value = serde_json::from_str(line).map_err(|_| unreadable())?;
    match answer.get("ok").and_then(Value::as_bool) {
        Some(true) => answer.get("result").cloned().ok_or_else(unreadable),
        Some(false) => {
            let failure = answer.get("error").ok_or_else(unreadable)?;
            match failure.get("code").and_then(Value::as_str) {
                Some(_) => Err(failure.clone()),
                None => Err(unreadable()),
            }
        }
        None => Err(unreadable()),
    }
}

fn as_value(err: BridgeError) -> Value {
    serde_json::json!({ "code": err.code, "message": err.message })
}

/// Run one request through `bun <cli> remote-graph bridge`.
pub fn run(bun: &Path, cli: &Path, path_env: &str, request: &Value) -> Result<Value, Value> {
    run_with_deadline(bun, cli, path_env, request, REMOTE_GRAPH_DEADLINE)
}

pub fn run_with_deadline(
    bun: &Path,
    cli: &Path,
    path_env: &str,
    request: &Value,
    deadline: Duration,
) -> Result<Value, Value> {
    let line = request_line(request).map_err(as_value)?;
    let spawned = Command::new(bun)
        .arg(cli)
        .args(["remote-graph", "bridge"])
        .env("PATH", path_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(err) => {
            let code = if err.kind() == std::io::ErrorKind::NotFound {
                ORK_NO_BUN
            } else {
                ORK_REMOTE_BRIDGE
            };
            let message = format!("could not run {}: {err}", bun.display());
            return Err(as_value(error(code, message)));
        }
    };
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
        let _ = stdin.write_all(line.as_bytes());
    }
    let until = Instant::now() + deadline;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                // This child only: the one this request started.
                let _ = child.kill();
                let _ = child.wait();
                let waited = deadline.as_secs();
                let message = format!("no answer within {waited} s; the outcome is unknown");
                return Err(as_value(error(ORK_REMOTE_BRIDGE, message)));
            }
            Err(err) => return Err(as_value(error(ORK_REMOTE_BRIDGE, err.to_string()))),
        }
    }
    let printed = out.join().unwrap_or_default();
    let diagnostics = err.join().unwrap_or_default();
    if !diagnostics.trim().is_empty() {
        eprintln!("ork remote-graph bridge: {}", diagnostics.trim());
    }
    parse_answer(&printed)
}

// ── streams ─────────────────────────────────────────────────────────────

/// A profile ID as the CLI accepts one: checked here too, so a webview can
/// never put anything else on a command line.
pub fn valid_profile_id(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return false,
    }
    id.len() <= 63 && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The line a stream reports when its process ended without saying so.
pub fn ended_line(reason: &str) -> String {
    serde_json::json!({ "kind": "end", "code": 1006, "reason": reason }).to_string()
}

/// One running stream process and the way to talk to it.
pub struct StreamProcess {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl StreamProcess {
    /// Start `bun <cli> remote-graph stream --profile <id>`, delivering each
    /// line it prints to `on_line`, in order, on a thread of its own. The last
    /// line delivered is always an `end` — the process's own, or one made here
    /// when it exited without one.
    pub fn spawn(
        bun: &Path,
        cli: &Path,
        path_env: &str,
        profile_id: &str,
        on_line: impl FnMut(String) + Send + 'static,
    ) -> Result<StreamProcess, BridgeError> {
        if !valid_profile_id(profile_id) {
            return Err(error(ORK_BAD_REQUEST, "not a profile ID"));
        }
        let spawned = Command::new(bun)
            .arg(cli)
            .args(["remote-graph", "stream", "--profile", profile_id])
            .env("PATH", path_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(err) => {
                let code = if err.kind() == std::io::ErrorKind::NotFound {
                    ORK_NO_BUN
                } else {
                    ORK_REMOTE_BRIDGE
                };
                return Err(error(
                    code,
                    format!("could not run {}: {err}", bun.display()),
                ));
            }
        };
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let stdin = child.stdin.take();
        let mut on_line = on_line;
        std::thread::spawn(move || {
            let mut ended = false;
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                ended = ended || is_end(&line);
                on_line(line);
            }
            if !ended {
                on_line(ended_line("the stream process exited"));
            }
        });
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    eprintln!("ork remote-graph stream: {}", line.trim());
                }
            }
        });
        Ok(StreamProcess { child, stdin })
    }

    /// Hand one client frame to the process (it validates before sending).
    pub fn send(&mut self, frame: &Value) -> Result<(), BridgeError> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| error(ORK_REMOTE_BRIDGE, "the stream is closed"))?;
        let mut line =
            serde_json::to_string(frame).map_err(|err| error(ORK_BAD_REQUEST, err.to_string()))?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|err| error(ORK_REMOTE_BRIDGE, err.to_string()))
    }

    /// End the connection: ask, then close stdin, then — if it is still
    /// running after `grace` — stop this exact child. Always reaped.
    pub fn close(mut self, grace: Duration) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.write_all(b"{\"type\":\"close\"}\n");
            drop(stdin);
        }
        let until = Instant::now() + grace;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
                _ => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn is_end(line: &str) -> bool {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("kind").and_then(Value::as_str).map(|k| k == "end"))
        .unwrap_or(false)
}

/// The window's streams, by the number handed back to the page.
#[derive(Default)]
pub struct Streams {
    next: Mutex<u64>,
    live: Mutex<HashMap<u64, StreamProcess>>,
}

impl Streams {
    /// Start a stream and register it, delivering `(id, line)` to `deliver`.
    /// A stream's id is never reused for the life of the chassis.
    pub fn open(
        self: &Arc<Self>,
        bun: &Path,
        cli: &Path,
        path_env: &str,
        profile_id: &str,
        deliver: impl Fn(u64, String) + Send + Sync + 'static,
    ) -> Result<u64, BridgeError> {
        let id = {
            let mut next = self.next.lock().unwrap();
            *next += 1;
            *next
        };
        let streams = Arc::clone(self);
        // Held across spawn and insert: a process that ends at once must find
        // itself registered when its `end` arrives, or it would never be reaped.
        let mut live = self.live.lock().unwrap();
        let process = StreamProcess::spawn(bun, cli, path_env, profile_id, move |line| {
            let end = is_end(&line);
            deliver(id, line);
            if end {
                // Gone on its own: forget it, reaping in the background.
                if let Some(done) = streams.live.lock().unwrap().remove(&id) {
                    std::thread::spawn(move || done.close(Duration::from_secs(2)));
                }
            }
        })?;
        live.insert(id, process);
        Ok(id)
    }

    pub fn send(&self, id: u64, frame: &Value) -> Result<(), BridgeError> {
        let mut live = self.live.lock().unwrap();
        let stream = live
            .get_mut(&id)
            .ok_or_else(|| error(ORK_REMOTE_BRIDGE, "no such stream; it has ended"))?;
        stream.send(frame)
    }

    /// Close one stream. Idempotent.
    pub fn close(&self, id: u64) {
        let taken = self.live.lock().unwrap().remove(&id);
        if let Some(stream) = taken {
            stream.close(Duration::from_secs(2));
        }
    }

    /// Close every stream (the window is going).
    pub fn close_all(&self) {
        let all: Vec<StreamProcess> = self.live.lock().unwrap().drain().map(|(_, s)| s).collect();
        for stream in all {
            stream.close(Duration::from_secs(2));
        }
    }

    pub fn count(&self) -> usize {
        self.live.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;

    #[test]
    fn only_the_bridge_operations_become_a_request() {
        for op in REMOTE_GRAPH_OPS {
            assert!(request_line(&json!({ "op": op })).unwrap().ends_with('\n'));
        }
        for bad in [
            json!({ "op": "exec" }),
            json!({ "op": "device" }),
            json!({}),
            json!("read"),
            json!({ "op": 1 }),
        ] {
            assert_eq!(request_line(&bad).unwrap_err().code, ORK_BAD_REQUEST);
        }
    }

    #[test]
    fn an_answer_keeps_the_whole_refusal() {
        let ok = parse_answer("{\"ok\":true,\"result\":{\"a\":1}}\n").unwrap();
        assert_eq!(ok, json!({ "a": 1 }));
        let refusal = json!({
            "ok": false,
            "error": {
                "code": "ORK_UNKNOWN_OUTCOME",
                "message": "lost",
                "outcome": "unknown",
                "operationId": "op-0123456789abcdef"
            }
        });
        let err = parse_answer(&format!("noise\n{refusal}\n")).unwrap_err();
        assert_eq!(err["outcome"], json!("unknown"));
        assert_eq!(err["operationId"], json!("op-0123456789abcdef"));
        for bad in ["", "nope", "{\"ok\":true}", "{\"ok\":false,\"error\":{}}"] {
            let code = parse_answer(bad).unwrap_err()["code"].clone();
            assert_eq!(code, json!(ORK_REMOTE_BRIDGE), "{bad}");
        }
    }

    #[test]
    fn profile_ids_are_checked_before_any_process() {
        assert!(valid_profile_id("htpc"));
        assert!(valid_profile_id("a-1"));
        let long = "a".repeat(64);
        for bad in ["", "Htpc", "1abc", "a b", "a;rm", "--profile", &long] {
            assert!(!valid_profile_id(bad), "{bad}");
        }
        let bun = Path::new("/nonexistent/bun");
        let cli = Path::new("/nonexistent/ork.mjs");
        let refused = StreamProcess::spawn(bun, cli, "/usr/bin", "--x", |_| {});
        assert_eq!(refused.err().unwrap().code, ORK_BAD_REQUEST);
    }

    #[test]
    fn a_missing_bun_is_named() {
        let bun = Path::new("/nonexistent/bun");
        let cli = Path::new("/nonexistent/ork.mjs");
        let failed = run(bun, cli, "/usr/bin", &json!({ "op": "mode" })).unwrap_err();
        assert_eq!(failed["code"], json!(ORK_NO_BUN));
        let spawned = StreamProcess::spawn(bun, cli, "/usr/bin", "htpc", |_| {});
        assert_eq!(spawned.err().unwrap().code, ORK_NO_BUN);
    }

    /// A stand-in stream program: prints what it is given back as frames,
    /// and an `end` when its stdin closes. The relay, the ordering and the
    /// close path are the chassis's; the program is a script `/bin/sh` reads
    /// in the CLI's place. It is read, never executed: a file just written can
    /// be briefly held open by a fork in a parallel test, and executing it then
    /// fails with "Text file busy".
    fn fake_stream(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
        let cli = dir.join("stream.sh");
        let script = "# $1 onward: remote-graph stream --profile <id>\n\
             echo '{\"kind\":\"open\",\"epoch\":\"e\"}'\n\
             while IFS= read -r line; do\n\
               case \"$line\" in *close*) break;; esac\n\
               echo \"{\\\"kind\\\":\\\"frame\\\",\\\"frame\\\":$line}\"\n\
             done\n\
             echo '{\"kind\":\"end\",\"code\":1000,\"reason\":\"closed\"}'\n";
        std::fs::write(&cli, script).unwrap();
        (std::path::PathBuf::from("/bin/sh"), cli)
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let unique = format!("ork-remote-graph-test-{name}-{}", std::process::id());
        let dir = std::env::temp_dir().join(unique);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_stream_relays_in_order_and_ends_exactly_once() {
        let dir = scratch("relay");
        let (bun, cli) = fake_stream(&dir);
        let streams = Arc::new(Streams::default());
        let (tx, rx) = mpsc::channel::<(u64, String)>();
        let tx = Mutex::new(tx);
        let id = streams
            .open(&bun, &cli, "/usr/bin:/bin", "htpc", move |id, line| {
                let _ = tx.lock().unwrap().send((id, line));
            })
            .unwrap();
        let first = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(first.0, id);
        assert!(first.1.contains("\"open\""));
        let subscribe = json!({ "type": "subscribe", "subscriptionId": "s1", "graphId": "G" });
        let unsubscribe = json!({ "type": "unsubscribe", "subscriptionId": "s1" });
        streams.send(id, &subscribe).unwrap();
        streams.send(id, &unsubscribe).unwrap();
        let a = rx.recv_timeout(Duration::from_secs(5)).unwrap().1;
        let b = rx.recv_timeout(Duration::from_secs(5)).unwrap().1;
        let subscribed = a.contains("subscribe") && !a.contains("unsubscribe");
        assert!(subscribed, "{a}");
        assert!(b.contains("unsubscribe"), "{b}");
        streams.close(id);
        let end = rx.recv_timeout(Duration::from_secs(5)).unwrap().1;
        assert!(end.contains("\"end\""), "{end}");
        let quiet = rx.recv_timeout(Duration::from_millis(300)).is_err();
        assert!(quiet, "one end only");
        assert_eq!(streams.count(), 0);
        assert!(streams.send(id, &json!({})).is_err());
        streams.close(id); // idempotent
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_process_that_dies_silently_still_ends() {
        let dir = scratch("silent");
        // Read by `/bin/sh`, never executed: see `fake_stream`.
        let cli = dir.join("silent.sh");
        let script = "echo '{\"kind\":\"open\",\"epoch\":\"e\"}'\nexit 3\n";
        std::fs::write(&cli, script).unwrap();
        let sh = Path::new("/bin/sh");
        let streams = Arc::new(Streams::default());
        let (tx, rx) = mpsc::channel::<String>();
        let tx = Mutex::new(tx);
        streams
            .open(sh, &cli, "/usr/bin:/bin", "htpc", move |_, line| {
                let _ = tx.lock().unwrap().send(line);
            })
            .unwrap();
        assert!(rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .contains("open"));
        let end = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(end.contains("\"end\"") && end.contains("1006"), "{end}");
        let deadline = Instant::now() + Duration::from_secs(5);
        while streams.count() != 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(streams.count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real bridge: Bun, the CLI, ClientPersistence on disk — every
    /// request a fresh process. Runs where `ORK_TEST_BUN`, `ORK_TEST_CLI_JS`
    /// and a disposable `ORK_HOME` are set; skipped otherwise.
    #[test]
    fn the_real_bridge_answers_with_no_service() {
        let bun = std::env::var("ORK_TEST_BUN");
        let cli = std::env::var("ORK_TEST_CLI_JS");
        let home = std::env::var("ORK_HOME");
        let (Ok(bun), Ok(cli), Ok(home)) = (bun, cli, home) else {
            eprintln!("skipped: needs ORK_TEST_BUN, ORK_TEST_CLI_JS, ORK_HOME");
            return;
        };
        assert!(
            home.contains("ork-device-bridge-test"),
            "refusing a home that is not disposable: {home}"
        );
        let path = std::env::var("PATH").unwrap_or_default();
        let (bun, cli) = (Path::new(&bun), Path::new(&cli));
        let mode = run(bun, cli, &path, &json!({ "op": "mode" })).unwrap();
        assert_eq!(mode["mode"], json!("legacy"));
        let route = json!({ "op": "route", "checkout": "/" });
        let local = run(bun, cli, &path, &route).unwrap();
        assert_eq!(local["kind"], json!("local"));
        let graphs = json!({ "op": "graphs", "profileId": "nope" });
        let missing = run(bun, cli, &path, &graphs).unwrap_err();
        assert_eq!(missing["code"], json!("ORK_REMOTE_NOT_CONFIGURED"));
        let bare = json!({
            "op": "write",
            "profileId": "nope",
            "graphId": "G",
            "name": "setBody",
            "args": {}
        });
        let code = run(bun, cli, &path, &bare).unwrap_err()["code"].clone();
        assert_eq!(code, json!(ORK_BAD_REQUEST));
    }
}
