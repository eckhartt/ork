//! Creating a repository's graph, as pure logic: what the packaged CLI is
//! asked to do, what a run of it reported, and what a run that reported
//! nothing means. Spawning it stays in main.rs — which is what lets `cargo
//! test` cover the asking and the reading without a child process.
//!
//! The chassis used to spawn a one-shot initializer of its own, `ork-init`,
//! which opened the store directly. It does not any more: "Init, format
//! migration, configuration changes, sync, and session close-out all enter the
//! service coordinator. No production init helper or repair command
//! independently opens a store" (specification `01M21RJYQP`, decision 1). So a
//! graph is created the way every other graph write happens — by the packaged
//! CLI, through the elected service, under the repository lock and with its
//! Git children fenced.

use crate::launch::ORK_SERVICE;

/// What the CLI is run with, after the entry script.
///
/// `--json` because the chassis is a program reading it, and the program-level
/// `--repo` because that is the documented form: `ork --repo X init`.
pub fn init_args(repo: &str) -> Vec<String> {
    vec!["--repo".to_string(), repo.to_string(), "init".to_string(), "--json".to_string()]
}

/// What a run meant. `ork init` is idempotent, so a repository that already had
/// a graph is `Created` too — creating over it is an open.
#[derive(Clone, Debug, PartialEq)]
pub enum InitOutcome {
    Created,
    Failed { code: String, message: String },
}

#[derive(serde::Deserialize)]
struct InitError {
    code: String,
    message: String,
}

#[derive(serde::Deserialize)]
struct InitReply {
    error: Option<InitError>,
    /// The branch an initialization reports. Its presence is what says the
    /// graph is there; the value is the CLI's to print, not the chassis's.
    branch: Option<String>,
}

/// Classify what a finished run left behind.
///
/// The CLI's `--json` output is one pretty-printed document, so stdout is
/// parsed whole rather than line by line: `{"repoRoot","dataDir","branch"}` on
/// success, `{"error":{"code","message"}}` on a refusal. A run that printed no
/// document at all is read off stderr instead, from the front — a runtime that
/// could not even load the entry says why on its first line and spends the rest
/// on a stack trace.
///
/// The exit status is consulted only as the tie-break for a document that is
/// neither shape: a CLI that exited 0 having said something this build does not
/// understand still did the thing, and one that exited non-zero did not.
pub fn classify_init(stdout: &str, stderr: &str, ok: bool) -> InitOutcome {
    let generic = |message: String| InitOutcome::Failed { code: ORK_SERVICE.into(), message };
    let body = stdout.trim();
    if body.is_empty() {
        return generic(match said(stderr.lines()) {
            Some(said) => said.to_string(),
            None => "the ork CLI exited without reporting a result".into(),
        });
    }
    if let Ok(parsed) = serde_json::from_str::<InitReply>(body) {
        if let Some(error) = parsed.error {
            return InitOutcome::Failed { code: error.code, message: error.message };
        }
        if parsed.branch.is_some() {
            return InitOutcome::Created;
        }
    }
    if ok {
        return InitOutcome::Created;
    }
    generic(match said(stderr.lines()) {
        Some(said) => said.to_string(),
        None => body.to_string(),
    })
}

/// The first line with anything on it.
fn said<'a>(lines: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    lines.map(str::trim).find(|line| !line.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ask_names_the_repository_before_the_verb() {
        // `--repo` is a program-level option: `ork --repo X init` is the
        // documented form, and the one this build promises.
        assert_eq!(init_args("/repos/a"), vec!["--repo", "/repos/a", "init", "--json"]);
    }

    #[test]
    fn a_branch_in_the_reply_is_a_graph() {
        let out = "{\n  \"repoRoot\": \"/r\",\n  \"dataDir\": \"/r/.git/ork\",\n  \"branch\": \"orchestrator\"\n}\n";
        assert_eq!(classify_init(out, "", true), InitOutcome::Created);
    }

    #[test]
    fn a_refusal_keeps_the_services_own_code() {
        // The welcome page routes on this code — ORK_NO_REPO offers to make the
        // repository, anything else is reported as itself — so flattening it
        // would cost the offer.
        let out = "{\n  \"error\": {\n    \"code\": \"ORK_NO_REPO\",\n    \"message\": \"not a git repository\"\n  }\n}\n";
        assert_eq!(
            classify_init(out, "", false),
            InitOutcome::Failed {
                code: "ORK_NO_REPO".into(),
                message: "not a git repository".into()
            }
        );
    }

    #[test]
    fn a_run_that_said_nothing_is_read_off_stderr() {
        let outcome = classify_init("", "error: Cannot find module 'ork.mjs'\n  at x\n", false);
        assert_eq!(
            outcome,
            InitOutcome::Failed {
                code: ORK_SERVICE.into(),
                message: "error: Cannot find module 'ork.mjs'".into(),
            }
        );
    }

    #[test]
    fn a_run_that_said_nothing_at_all_still_says_what_was_run() {
        let InitOutcome::Failed { code, message } = classify_init("", "", false) else {
            panic!("silence is not a graph");
        };
        assert_eq!(code, ORK_SERVICE);
        assert!(message.contains("ork CLI"), "the message names what was run: {message}");
    }

    #[test]
    fn a_zero_exit_with_an_unfamiliar_document_is_still_a_graph() {
        // The CLI did the thing; a shape this build does not recognize is a
        // reason to stop parsing, not a reason to call a success a failure.
        assert_eq!(classify_init("{\"something\":\"else\"}", "", true), InitOutcome::Created);
    }
}
