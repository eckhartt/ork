//! Creating a repo's graph, as pure logic: what the one-shot initializer is
//! asked to do, what a run of it reported, and what a run that reported
//! nothing means. Spawning it stays in main.rs — which is what lets `cargo
//! test` cover the asking and the reading without a child process.

use crate::launch::ORK_DAEMON;

/// What the initializer is run with, after the script itself.
///
/// `create_repo` is the user's answer to the offer that names both acts —
/// initialize a git repository here, then create the graph — carried through
/// rather than worked out on the way. The chassis never infers it from a
/// failure code: an inferred one would `git init` a folder on the strength of
/// a failed open nobody confirmed anything about.
pub fn init_args(repo: &str, create_repo: bool) -> Vec<String> {
    let mut args = vec!["--repo".to_string(), repo.to_string()];
    if create_repo {
        args.push("--create-repo".to_string());
    }
    args
}

/// What a run of the initializer meant. Its contract is exactly one JSON line
/// on stdout: `{"ork":"init","ok":true}` and exit 0, or an `ok:false` carrying
/// a typed error and exit 1.
#[derive(Clone, Debug, PartialEq)]
pub enum InitOutcome {
    /// The repo has a graph. `ork init` is idempotent, so a repo that already
    /// had one is this too — creating over it is an open.
    Created,
    Failed { code: String, message: String },
}

#[derive(serde::Deserialize)]
struct InitLine {
    ok: bool,
    error: Option<InitError>,
}

#[derive(serde::Deserialize)]
struct InitError {
    code: String,
    message: String,
}

/// Classify what a finished run left behind.
///
/// The result line is the last thing printed before the exit, so stdout is
/// read from the end: whatever Node saw fit to say first cannot displace it.
/// A run that printed no line at all is read off stderr instead, from the
/// front — a Node that could not even load the script says why on its first
/// line and spends the rest on a stack trace.
///
/// The exit status is deliberately not consulted. The line is the contract,
/// and a run that broke it has already fallen into the generic arm below;
/// weighing a status against a line that disagrees with it would only pick
/// which half of a broken contract to believe.
pub fn classify_init(stdout: &str, stderr: &str) -> InitOutcome {
    let generic = |message: String| InitOutcome::Failed { code: ORK_DAEMON.into(), message };
    let Some(line) = said(stdout.lines().rev()) else {
        return generic(match said(stderr.lines()) {
            Some(said) => said.to_string(),
            None => "the initializer exited without reporting a result".into(),
        });
    };
    if let Ok(parsed) = serde_json::from_str::<InitLine>(line) {
        if let Some(error) = parsed.error {
            return InitOutcome::Failed { code: error.code, message: error.message };
        }
        if parsed.ok {
            return InitOutcome::Created;
        }
    }
    generic(line.to_string())
}

/// The first line with anything on it — which end that is comes from the way
/// the caller hands the lines over.
fn said<'a>(lines: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    lines.map(str::trim).find(|line| !line.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OK: &str = r#"{"ork":"init","ok":true}"#;

    fn failed(stdout: &str, stderr: &str) -> (String, String) {
        let InitOutcome::Failed { code, message } = classify_init(stdout, stderr) else {
            panic!("expected a failure for stdout {stdout:?} / stderr {stderr:?}");
        };
        (code, message)
    }

    #[test]
    fn a_graph_in_a_repo_is_asked_for_by_path_alone() {
        assert_eq!(init_args("/work/repo", false), ["--repo", "/work/repo"]);
    }

    #[test]
    fn the_repo_is_only_created_when_that_is_what_was_confirmed() {
        // The flag is the whole difference between the two offers, and the
        // initializer refuses a plain folder without it.
        assert_eq!(
            init_args("/work/plain", true),
            ["--repo", "/work/plain", "--create-repo"]
        );
    }

    #[test]
    fn the_ok_line_is_a_created_graph() {
        assert_eq!(classify_init(&format!("{OK}\n"), ""), InitOutcome::Created);
    }

    #[test]
    fn an_error_line_is_a_failure_with_its_own_code() {
        let line = r#"{"ork":"init","ok":false,"error":{"code":"ORK_NO_REPO","message":"not inside a git repository: /tmp/x"}}"#;
        assert_eq!(
            classify_init(line, "ork-init: not inside a git repository: /tmp/x\n"),
            InitOutcome::Failed {
                code: "ORK_NO_REPO".into(),
                message: "not inside a git repository: /tmp/x".into(),
            }
        );
    }

    #[test]
    fn the_result_line_wins_over_anything_printed_before_it() {
        // A Node that warns on stdout must not cost the user their graph.
        assert_eq!(
            classify_init(&format!("(node:1) ExperimentalWarning: something\n{OK}\n"), ""),
            InitOutcome::Created
        );
    }

    #[test]
    fn garbage_is_a_generic_failure_carrying_the_raw_text() {
        let (code, message) = failed("not json at all\n", "");
        assert_eq!(code, ORK_DAEMON);
        assert_eq!(message, "not json at all");
    }

    #[test]
    fn a_failure_that_does_not_say_why_is_still_a_failure() {
        let (code, message) = failed(r#"{"ork":"init","ok":false}"#, "");
        assert_eq!(code, ORK_DAEMON);
        assert!(message.contains("ok"), "the raw line is what there is to show: {message}");
    }

    #[test]
    fn a_line_without_the_contract_is_garbage() {
        assert_eq!(failed(r#"{"ork":"init"}"#, "").0, ORK_DAEMON);
    }

    #[test]
    fn a_silent_run_is_reported_in_whatever_it_said_on_stderr() {
        // The shape of a missing or unloadable script: nothing on stdout, and
        // the reason on the first line of the stack.
        let (code, message) = failed("", "node:internal/modules: Cannot find module 'init.js'\n    at x\n");
        assert_eq!(code, ORK_DAEMON);
        assert_eq!(message, "node:internal/modules: Cannot find module 'init.js'");
    }

    #[test]
    fn a_run_that_said_nothing_at_all_still_names_itself() {
        let (code, message) = failed("", "  \n");
        assert_eq!(code, ORK_DAEMON);
        assert!(message.contains("initializer"), "the message names what was run: {message}");
    }
}
