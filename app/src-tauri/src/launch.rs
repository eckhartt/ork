//! The launch lifecycle as pure logic: where the chassis stands with respect
//! to a repo's daemon, what the daemon's one stdout line meant, and how
//! events move the state. Everything here is data in, data out — spawning,
//! event emission and the webview shell stay in main.rs — which is what lets
//! `cargo test` cover the transitions without a process tree.

use std::path::{Path, PathBuf};
use std::time::Duration;

/// The generic failure code for a daemon that broke the contract: garbage on
/// stdout, silence, death before the hello. The daemon's own typed codes
/// (ORK_NO_REPO, ORK_NOT_INITIALIZED, …) arrive on its structured error line.
pub const ORK_DAEMON: &str = "ORK_DAEMON";

/// Boot degrades this failure to plain `NoRepo`: launched from a terminal in
/// a directory that is not a repo, "no repo yet" is the state, not an error.
pub const ORK_NO_REPO: &str = "ORK_NO_REPO";

/// There is no Bun to run the daemon on. Its own code because it is not a
/// daemon failure at all: Bun is a prerequisite ork deliberately does not
/// ship (decisions `01M1WGV04P` and `01M21P31YA`), and the thing to do about
/// it is install it, which `spawning daemon: ENOENT` told nobody.
///
/// The same code the daemon entry itself raises when it is started on a
/// runtime that is not Bun, so the launch gate shows one failure whichever
/// side noticed.
pub const ORK_NO_BUN: &str = "ORK_NO_BUN";

/// The Bun the runtime ruling (`01M21P31YA`) fixed as the minimum, and the
/// version the spike verified. Kept in step with `MIN_BUN` in
/// `packages/core/src/preflight.ts`.
pub const MIN_BUN: &str = "1.4.2";

/// The override that names the Bun to use — read here, in the shim, and in
/// the JavaScript preflight.
pub const BUN_OVERRIDE: &str = "ORK_BUN";

/// Its predecessor from the Node era. Nothing reads it any more, and a
/// machine that still has it set is one somebody configured on purpose, so it
/// is answered rather than ignored.
pub const STALE_OVERRIDE: &str = "ORK_NODE";

/// The package-manager locations a Dock launch never hears about, after the
/// user's own Bun install. Probed only once PATH has failed.
pub const PACKAGE_MANAGER_BUNS: [&str; 3] =
    ["/opt/homebrew/bin/bun", "/usr/local/bin/bun", "/usr/bin/bun"];

/// Where to look for Bun once PATH has come up empty: the location Bun's own
/// installer uses first, then the package managers.
pub fn bun_candidates(user_home: Option<&Path>) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    if let Some(home) = user_home {
        found.push(home.join(".bun").join("bin").join("bun"));
    }
    found.extend(PACKAGE_MANAGER_BUNS.iter().map(PathBuf::from));
    found
}

/// Find the Bun to spawn, in the order the runtime ruling fixed: the
/// `ORK_BUN` override, then this process's own PATH, then the install
/// locations above. `Err` carries everything that was tried, in order, for the
/// message.
///
/// PATH comes before the candidates so a version manager or a `~/.bun` on a
/// terminal launch wins over a stray system copy; the candidates come after it
/// because a Dock launch inherits LaunchServices' PATH, not the shell's, and
/// that PATH has none of them.
pub fn locate_bun(
    env_bun: Option<String>,
    path: Option<String>,
    user_home: Option<&Path>,
    executable: &dyn Fn(&Path) -> bool,
) -> Result<PathBuf, Vec<String>> {
    if let Some(bun) = env_bun.filter(|value| !value.is_empty()) {
        // An explicit override is obeyed, not validated away: naming a binary
        // that is not there is a failure worth seeing as itself.
        return Ok(PathBuf::from(bun));
    }
    let mut probed: Vec<String> = Vec::new();
    for dir in path.unwrap_or_default().split(':').filter(|dir| !dir.is_empty()) {
        let candidate = Path::new(dir).join("bun");
        if executable(&candidate) {
            return Ok(candidate);
        }
        probed.push(candidate.display().to_string());
    }
    for candidate in bun_candidates(user_home) {
        if executable(&candidate) {
            return Ok(candidate);
        }
        probed.push(candidate.display().to_string());
    }
    Err(probed)
}

/// What a missing Bun says. The probed paths are in it because the usual case
/// is not "Bun is absent" but "Bun is somewhere a Dock launch cannot see" — a
/// GUI app inherits LaunchServices' PATH, not the shell's — and the override
/// is what gets someone running again in one line.
pub fn no_bun_message(probed: &[String]) -> String {
    format!(
        "ork runs on Bun {MIN_BUN} or newer, and could not find it on this machine.\n\
         probed: {}\n\
         install Bun from https://bun.sh, or set {BUN_OVERRIDE} to the bun binary to use.",
        probed.join(", ")
    )
}

/// The diagnostic for a leftover `ORK_NODE`. It named the runtime to spawn
/// before the Bun cutover and names nothing now; silently ignoring it strands
/// whoever set it to get a Dock launch working, since the override is still
/// there and still looks deliberate. `None` when there is nothing to say.
pub fn stale_override_notice(env_node: Option<String>) -> Option<String> {
    let stale = env_node.filter(|value| !value.is_empty())?;
    Some(format!(
        "ork: {STALE_OVERRIDE}={stale} is ignored — ork runs on Bun now. \
         set {BUN_OVERRIDE} instead, and unset {STALE_OVERRIDE}."
    ))
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct UiEndpoint {
    pub port: u16,
    pub token: String,
}

/// Where the chassis stands with respect to a repo. Mirrored to the page:
/// readable via the `launch_state` command, pushed as `ork:launch-state` on
/// every transition.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum LaunchState {
    /// Nothing open and nothing trying — the Dock launch with no repo.
    #[default]
    NoRepo,
    Opening {
        path: String,
    },
    Running {
        path: String,
        endpoint: UiEndpoint,
    },
    Failed {
        path: String,
        code: String,
        message: String,
        source: LaunchSource,
    },
}

/// Who asked for the open: boot resolution or a user command. The page words
/// the two differently, and only boot gets the ORK_NO_REPO degrade.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LaunchSource {
    Boot,
    User,
}

/// What the daemon's one stdout line meant (contract: exactly one JSON line —
/// the hello once listening, or the failure before exiting 1).
#[derive(Clone, Debug, PartialEq)]
pub enum HelloOutcome {
    Hello(UiEndpoint),
    Failure { code: String, message: String },
}

#[derive(serde::Deserialize)]
struct DaemonLine {
    ui: Option<UiEndpoint>,
    error: Option<DaemonError>,
}

#[derive(serde::Deserialize)]
struct DaemonError {
    code: String,
    message: String,
}

/// Classify the line, `None` meaning EOF — the daemon died without saying
/// anything. Garbage becomes a failure carrying the raw text: whatever comes
/// over that pipe, the answer is a hello or a failure, never a hang.
pub fn classify_hello(line: Option<&str>) -> HelloOutcome {
    let Some(line) = line else {
        return HelloOutcome::Failure {
            code: ORK_DAEMON.into(),
            message: "daemon exited without reporting an endpoint or an error".into(),
        };
    };
    if let Ok(parsed) = serde_json::from_str::<DaemonLine>(line) {
        if let Some(error) = parsed.error {
            return HelloOutcome::Failure { code: error.code, message: error.message };
        }
        if let Some(ui) = parsed.ui {
            return HelloOutcome::Hello(ui);
        }
    }
    HelloOutcome::Failure { code: ORK_DAEMON.into(), message: line.trim().to_string() }
}

/// The timeout arm: the reader saw neither a line nor EOF before the
/// deadline. The caller kills the child; this names what the state shows.
pub fn hello_timed_out(deadline: Duration) -> HelloOutcome {
    HelloOutcome::Failure {
        code: ORK_DAEMON.into(),
        message: format!("daemon did not answer within {}s", deadline.as_secs()),
    }
}

/// An open landing while another is in flight. One operation at a time.
#[derive(Debug, PartialEq)]
pub struct Busy;

/// What can move the launch state.
pub enum LaunchEvent {
    /// Boot resolution or a user command wants `path` open. Legal from every
    /// settled state — opening the running repo again is a full restart —
    /// and busy from `Opening`.
    Open { path: String },
    /// The open in flight settled: the daemon's answer (spawn errors and the
    /// timeout fold into the failure arm), tagged with who asked.
    Settled { outcome: HelloOutcome, source: LaunchSource },
}

/// event × state → state — the one place launch transitions are decided.
pub fn advance(state: &LaunchState, event: LaunchEvent) -> Result<LaunchState, Busy> {
    match event {
        LaunchEvent::Open { .. } if matches!(state, LaunchState::Opening { .. }) => Err(Busy),
        LaunchEvent::Open { path } => Ok(LaunchState::Opening { path }),
        LaunchEvent::Settled { outcome, source } => {
            let LaunchState::Opening { path } = state else {
                // Nothing was opening: a settle whose operation is gone
                // changes nothing.
                return Ok(state.clone());
            };
            Ok(match outcome {
                HelloOutcome::Hello(endpoint) => {
                    LaunchState::Running { path: path.clone(), endpoint }
                }
                HelloOutcome::Failure { code, .. }
                    if source == LaunchSource::Boot && code == ORK_NO_REPO =>
                {
                    LaunchState::NoRepo
                }
                HelloOutcome::Failure { code, message } => {
                    LaunchState::Failed { path: path.clone(), code, message, source }
                }
            })
        }
    }
}

/// Where boot opens, if anywhere: ORK_REPO wins; otherwise the process cwd —
/// except "/", the Finder/Dock signature, which is `NoRepo` without a spawn.
/// An unreadable cwd keeps the old terminal fallback of ".".
pub fn boot_repo(env_repo: Option<String>, cwd: Option<&Path>) -> Option<String> {
    if let Some(repo) = env_repo {
        return Some(repo);
    }
    match cwd {
        Some(dir) if dir == Path::new("/") => None,
        Some(dir) => Some(dir.display().to_string()),
        None => Some(".".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // — locating the runtime —

    /// Nothing on this machine is executable unless it is in `present`.
    fn only<'a>(present: &'a [&'a str]) -> impl Fn(&Path) -> bool + 'a {
        move |path: &Path| present.contains(&path.display().to_string().as_str())
    }

    #[test]
    fn the_override_wins_over_everything_including_a_bun_on_path() {
        let found = locate_bun(
            Some("/custom/bun".into()),
            Some("/usr/bin".into()),
            Some(Path::new("/Users/me")),
            &only(&["/usr/bin/bun", "/Users/me/.bun/bin/bun"]),
        );
        assert_eq!(found.unwrap(), PathBuf::from("/custom/bun"));
    }

    #[test]
    fn an_empty_override_is_no_override() {
        let found = locate_bun(
            Some(String::new()),
            Some("/usr/bin".into()),
            None,
            &only(&["/usr/bin/bun"]),
        );
        assert_eq!(found.unwrap(), PathBuf::from("/usr/bin/bun"));
    }

    #[test]
    fn path_is_tried_before_the_install_locations() {
        let found = locate_bun(
            None,
            Some("/empty:/somewhere/bin".into()),
            Some(Path::new("/Users/me")),
            &only(&["/somewhere/bin/bun", "/Users/me/.bun/bin/bun", "/opt/homebrew/bin/bun"]),
        );
        assert_eq!(found.unwrap(), PathBuf::from("/somewhere/bin/bun"));
    }

    #[test]
    fn the_users_own_install_is_tried_before_the_package_managers() {
        // The Dock launch: LaunchServices' PATH has no bun in it at all.
        let found = locate_bun(
            None,
            Some("/usr/bin:/bin".into()),
            Some(Path::new("/Users/me")),
            &only(&["/Users/me/.bun/bin/bun", "/opt/homebrew/bin/bun"]),
        );
        assert_eq!(found.unwrap(), PathBuf::from("/Users/me/.bun/bin/bun"));
    }

    #[test]
    fn the_package_manager_locations_are_the_last_resort() {
        let found = locate_bun(
            None,
            Some("/usr/bin".into()),
            Some(Path::new("/Users/me")),
            &only(&["/opt/homebrew/bin/bun"]),
        );
        assert_eq!(found.unwrap(), PathBuf::from("/opt/homebrew/bin/bun"));
    }

    #[test]
    fn nothing_anywhere_reports_every_path_it_tried_in_order() {
        let probed =
            locate_bun(None, Some("/usr/bin".into()), Some(Path::new("/Users/me")), &only(&[]))
                .unwrap_err();
        assert_eq!(
            probed,
            vec![
                "/usr/bin/bun".to_string(),
                "/Users/me/.bun/bin/bun".to_string(),
                "/opt/homebrew/bin/bun".to_string(),
                "/usr/local/bin/bun".to_string(),
                "/usr/bin/bun".to_string(),
            ]
        );
    }

    #[test]
    fn a_missing_bun_names_the_paths_it_probed_the_version_and_the_override() {
        let message =
            no_bun_message(&["/opt/homebrew/bin/bun".to_string(), "/usr/bin/bun".to_string()]);
        assert!(message.contains("/opt/homebrew/bin/bun"), "{message}");
        assert!(message.contains("/usr/bin/bun"), "{message}");
        assert!(message.contains(MIN_BUN), "the version needed must be in it: {message}");
        assert!(message.contains("bun.sh"), "where to get it must be in it: {message}");
        assert!(message.contains(BUN_OVERRIDE), "the one-line fix must be in it: {message}");
    }

    #[test]
    fn a_stale_node_override_is_answered_by_name() {
        let notice = stale_override_notice(Some("/usr/local/bin/node".into())).unwrap();
        assert!(notice.contains(STALE_OVERRIDE), "{notice}");
        assert!(notice.contains(BUN_OVERRIDE), "it must name its replacement: {notice}");
        assert!(notice.contains("ignored"), "it must say the old one does nothing: {notice}");
        assert!(notice.contains("/usr/local/bin/node"), "{notice}");
    }

    #[test]
    fn an_unset_or_empty_node_override_says_nothing() {
        assert_eq!(stale_override_notice(None), None);
        assert_eq!(stale_override_notice(Some(String::new())), None);
    }

    fn endpoint() -> UiEndpoint {
        UiEndpoint { port: 4321, token: "tok".into() }
    }

    fn failure(code: &str) -> HelloOutcome {
        HelloOutcome::Failure { code: code.into(), message: "boom".into() }
    }

    fn opening() -> LaunchState {
        LaunchState::Opening { path: "/repo".into() }
    }

    fn running() -> LaunchState {
        LaunchState::Running { path: "/repo".into(), endpoint: endpoint() }
    }

    // — classifier —

    #[test]
    fn hello_line_is_hello() {
        let line = r#"{"ork":"daemon","pid":42,"socket":"/tmp/ork.sock","ui":{"port":4321,"token":"tok"}}"#;
        assert_eq!(classify_hello(Some(line)), HelloOutcome::Hello(endpoint()));
    }

    /// The hello grows fields as the daemon learns to say more about itself —
    /// `build` when builds became identities, `home` when a home became the
    /// thing a service belongs to. The chassis reads the two keys it acts on
    /// and ignores the rest, so a daemon of a later build is still parsed
    /// rather than reported as garbage on the pipe.
    #[test]
    fn a_hello_carrying_fields_the_chassis_does_not_use_is_still_a_hello() {
        let line = r#"{"ork":"daemon","pid":42,"socket":"/tmp/ork.sock","ui":{"port":4321,"token":"tok"},"build":"b","home":"/Users/x/.ork","state":"ready"}"#;
        assert_eq!(classify_hello(Some(line)), HelloOutcome::Hello(endpoint()));
    }

    #[test]
    fn error_line_is_failure_with_its_code() {
        let line = r#"{"ork":"daemon","error":{"code":"ORK_NOT_INITIALIZED","message":"no graph here"}}"#;
        assert_eq!(
            classify_hello(Some(line)),
            HelloOutcome::Failure {
                code: "ORK_NOT_INITIALIZED".into(),
                message: "no graph here".into()
            }
        );
    }

    #[test]
    fn garbage_is_generic_failure_with_raw_text() {
        let HelloOutcome::Failure { code, message } = classify_hello(Some("bun: warning\n"))
        else {
            panic!("garbage must classify as failure");
        };
        assert_eq!(code, ORK_DAEMON);
        assert_eq!(message, "bun: warning");
    }

    #[test]
    fn json_without_ui_or_error_is_garbage() {
        let HelloOutcome::Failure { code, .. } = classify_hello(Some(r#"{"ork":"daemon"}"#))
        else {
            panic!("contract-less JSON must classify as failure");
        };
        assert_eq!(code, ORK_DAEMON);
    }

    #[test]
    fn eof_is_died_silently() {
        let HelloOutcome::Failure { code, message } = classify_hello(None) else {
            panic!("EOF must classify as failure");
        };
        assert_eq!(code, ORK_DAEMON);
        assert!(message.contains("exited"), "message names the silent death: {message}");
    }

    #[test]
    fn timeout_is_generic_failure_naming_the_deadline() {
        let HelloOutcome::Failure { code, message } =
            hello_timed_out(Duration::from_secs(10))
        else {
            panic!("timeout must classify as failure");
        };
        assert_eq!(code, ORK_DAEMON);
        assert!(message.contains("10"), "message names the deadline: {message}");
    }

    // — transitions —

    #[test]
    fn open_from_settled_states_starts_opening() {
        for state in [
            LaunchState::NoRepo,
            running(),
            LaunchState::Failed {
                path: "/repo".into(),
                code: ORK_DAEMON.into(),
                message: "boom".into(),
                source: LaunchSource::User,
            },
        ] {
            let next = advance(&state, LaunchEvent::Open { path: "/other".into() }).unwrap();
            assert_eq!(next, LaunchState::Opening { path: "/other".into() });
        }
    }

    #[test]
    fn reopening_the_running_repo_is_allowed_as_a_restart() {
        let next = advance(&running(), LaunchEvent::Open { path: "/repo".into() }).unwrap();
        assert_eq!(next, opening());
    }

    #[test]
    fn open_while_opening_is_busy() {
        let result = advance(&opening(), LaunchEvent::Open { path: "/other".into() });
        assert_eq!(result, Err(Busy));
    }

    #[test]
    fn hello_settles_opening_into_running() {
        let next = advance(
            &opening(),
            LaunchEvent::Settled {
                outcome: HelloOutcome::Hello(endpoint()),
                source: LaunchSource::User,
            },
        )
        .unwrap();
        assert_eq!(next, running());
    }

    #[test]
    fn boot_no_repo_degrades_to_no_repo() {
        let next = advance(
            &opening(),
            LaunchEvent::Settled { outcome: failure(ORK_NO_REPO), source: LaunchSource::Boot },
        )
        .unwrap();
        assert_eq!(next, LaunchState::NoRepo);
    }

    #[test]
    fn other_boot_failures_stay_failed_with_boot_source() {
        let next = advance(
            &opening(),
            LaunchEvent::Settled {
                outcome: failure("ORK_NOT_INITIALIZED"),
                source: LaunchSource::Boot,
            },
        )
        .unwrap();
        assert_eq!(
            next,
            LaunchState::Failed {
                path: "/repo".into(),
                code: "ORK_NOT_INITIALIZED".into(),
                message: "boom".into(),
                source: LaunchSource::Boot,
            }
        );
    }

    #[test]
    fn a_dock_launch_without_bun_lands_in_failed_carrying_the_guidance() {
        // Boot degrades ORK_NO_REPO and nothing else: a machine with no Bun
        // must show the install guidance, not the empty "no repo yet" screen.
        let next = advance(
            &opening(),
            LaunchEvent::Settled {
                outcome: HelloOutcome::Failure {
                    code: ORK_NO_BUN.into(),
                    message: no_bun_message(&["/usr/bin/bun".to_string()]),
                },
                source: LaunchSource::Boot,
            },
        )
        .unwrap();
        let LaunchState::Failed { code, message, .. } = &next else {
            panic!("a missing Bun must surface as a failure, got {next:?}");
        };
        assert_eq!(code, ORK_NO_BUN);
        assert!(message.contains(MIN_BUN), "{message}");
        assert!(message.contains(BUN_OVERRIDE), "{message}");
    }

    #[test]
    fn user_no_repo_does_not_degrade() {
        let next = advance(
            &opening(),
            LaunchEvent::Settled { outcome: failure(ORK_NO_REPO), source: LaunchSource::User },
        )
        .unwrap();
        assert!(
            matches!(&next, LaunchState::Failed { source: LaunchSource::User, code, .. }
                if code == ORK_NO_REPO),
            "user opens of a non-repo must surface the failure, got {next:?}"
        );
    }

    #[test]
    fn timeout_settles_opening_into_failed() {
        let next = advance(
            &opening(),
            LaunchEvent::Settled {
                outcome: hello_timed_out(Duration::from_secs(10)),
                source: LaunchSource::User,
            },
        )
        .unwrap();
        assert!(
            matches!(&next, LaunchState::Failed { code, .. } if code == ORK_DAEMON),
            "a daemon that never answers must land in failed, got {next:?}"
        );
    }

    #[test]
    fn stale_settle_changes_nothing() {
        let next = advance(
            &running(),
            LaunchEvent::Settled { outcome: failure(ORK_DAEMON), source: LaunchSource::User },
        )
        .unwrap();
        assert_eq!(next, running());
    }

    // — boot resolution —

    #[test]
    fn ork_repo_wins_even_over_the_dock_signature() {
        assert_eq!(
            boot_repo(Some("/env/repo".into()), Some(Path::new("/"))),
            Some("/env/repo".into())
        );
    }

    #[test]
    fn cwd_is_the_terminal_default() {
        assert_eq!(boot_repo(None, Some(Path::new("/work/repo"))), Some("/work/repo".into()));
    }

    #[test]
    fn root_cwd_means_no_repo() {
        assert_eq!(boot_repo(None, Some(Path::new("/"))), None);
    }

    #[test]
    fn unreadable_cwd_keeps_the_old_fallback() {
        assert_eq!(boot_repo(None, None), Some(".".into()));
    }

    // — the mirrored shape —

    #[test]
    fn states_serialize_the_way_the_page_reads_them() {
        assert_eq!(serde_json::to_string(&LaunchState::NoRepo).unwrap(), r#"{"state":"noRepo"}"#);
        assert_eq!(
            serde_json::to_string(&running()).unwrap(),
            r#"{"state":"running","path":"/repo","endpoint":{"port":4321,"token":"tok"}}"#
        );
        assert_eq!(
            serde_json::to_string(&LaunchState::Failed {
                path: "/repo".into(),
                code: ORK_DAEMON.into(),
                message: "boom".into(),
                source: LaunchSource::Boot,
            })
            .unwrap(),
            r#"{"state":"failed","path":"/repo","code":"ORK_DAEMON","message":"boom","source":"boot"}"#
        );
    }
}
