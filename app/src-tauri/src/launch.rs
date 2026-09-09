//! Launch as pure logic: which runtime to spawn children on, which repository
//! a launch means, and what the packaged CLI's credentials line said.
//!
//! There is no launch state machine here any more. The chassis used to run one
//! per window, driving a daemon it spawned itself; it now joins the one shared
//! service (specification `01M21RJYQP`, decision 2), and where the *repository*
//! stands is answered by the service over RPC rather than by a hello on a pipe.
//! What is left is data in, data out, so `cargo test` covers it without a
//! process tree.

use std::path::{Path, PathBuf};

/// The generic failure code for a join that broke the contract: garbage on
/// stdout, silence, a CLI that died before printing its line. The service's own
/// typed codes (ORK_SERVICE_STARTING, ORK_INTENTIONAL_STOP, …) arrive on the
/// structured error line and are passed through as themselves.
pub const ORK_SERVICE: &str = "ORK_SERVICE";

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

/// The UI's loopback endpoint: where the daemon listens for this window, and
/// the bearer that makes reaching it useful.
///
/// It arrives from the packaged CLI's credentials mode and from nowhere else.
/// The chassis never opens `daemon.sock` itself (specification `01M21RJYQP`,
/// decision 2): the socket is spoken by the runtime the daemon and CLI run on,
/// and a native client of it would be a second implementation of a private
/// wire contract for one exchange.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct UiEndpoint {
    pub port: u16,
    pub token: String,
}

/// What one run of `ork ui-credentials` meant.
///
/// Its contract is exactly one JSON line on stdout, whatever happened:
/// `{ork:'ui-credentials',ui:{port,token},build,home,socket}` when the service
/// answered, or `{ork:'ui-credentials',build,error:{code,message}}` when it did
/// not. Both are parsed here, so "the CLI said something this build does not
/// understand" is a failure with the raw text rather than a hang.
#[derive(Clone, Debug, PartialEq)]
pub enum Credentials {
    Ok(UiEndpoint),
    Failure { code: String, message: String },
}

#[derive(serde::Deserialize)]
struct CredentialsLine {
    ui: Option<UiEndpoint>,
    error: Option<CredentialsError>,
}

#[derive(serde::Deserialize)]
struct CredentialsError {
    code: String,
    message: String,
}

/// Classify the CLI's one line. `None` means it printed nothing at all.
pub fn classify_credentials(line: Option<&str>) -> Credentials {
    let Some(line) = line else {
        return Credentials::Failure {
            code: ORK_SERVICE.into(),
            message: "the ork CLI reported no credentials and no error".into(),
        };
    };
    if let Ok(parsed) = serde_json::from_str::<CredentialsLine>(line) {
        if let Some(error) = parsed.error {
            return Credentials::Failure { code: error.code, message: error.message };
        }
        if let Some(ui) = parsed.ui {
            return Credentials::Ok(ui);
        }
    }
    Credentials::Failure { code: ORK_SERVICE.into(), message: line.trim().to_string() }
}

/// The last line of a child's stdout that parses as JSON, if any.
///
/// The CLI's contract is one line, but a child inherits whatever the runtime
/// decides to print first — a Bun warning, a deprecation notice — and dropping
/// the whole exchange over a line the chassis did not ask for would make a
/// working service look broken. The last JSON object wins, because the
/// contract line is the last thing written before exit.
pub fn last_json_line(stdout: &str) -> Option<&str> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('{') && line.ends_with('}'))
        .next_back()
}

/// Which repository a launch means, if any: ORK_REPO wins; otherwise the
/// process cwd — except "/", the Finder/Dock signature, which is a launch with
/// no target at all and shows the welcome page. An unreadable cwd keeps the old
/// terminal fallback of ".".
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
    // — the credentials line —

    fn endpoint() -> UiEndpoint {
        UiEndpoint { port: 4321, token: "tok".into() }
    }

    #[test]
    fn a_credentials_line_is_the_loopback_endpoint() {
        let line = r#"{"ork":"ui-credentials","ui":{"port":4321,"token":"tok"},"build":"b","home":"/h","socket":"/h/daemon.sock"}"#;
        assert_eq!(classify_credentials(Some(line)), Credentials::Ok(endpoint()));
    }

    #[test]
    fn an_error_line_keeps_the_services_own_code() {
        // Passed through rather than flattened: ORK_INTENTIONAL_STOP is what
        // the chassis branches on to suppress, and ORK_SERVICE_STARTING is
        // what it retries against.
        let line = r#"{"ork":"ui-credentials","build":"b","error":{"code":"ORK_INTENTIONAL_STOP","message":"stopped on purpose"}}"#;
        assert_eq!(
            classify_credentials(Some(line)),
            Credentials::Failure {
                code: "ORK_INTENTIONAL_STOP".into(),
                message: "stopped on purpose".into(),
            }
        );
    }

    #[test]
    fn a_line_with_neither_half_is_a_failure_carrying_its_text() {
        assert_eq!(
            classify_credentials(Some(r#"{"ork":"ui-credentials","build":"b"}"#)),
            Credentials::Failure {
                code: ORK_SERVICE.into(),
                message: r#"{"ork":"ui-credentials","build":"b"}"#.into(),
            }
        );
    }

    #[test]
    fn nothing_at_all_is_a_failure_and_never_a_hang() {
        let Credentials::Failure { code, message } = classify_credentials(None) else {
            panic!("silence is not credentials");
        };
        assert_eq!(code, ORK_SERVICE);
        assert!(message.contains("no credentials"), "{message}");
    }

    #[test]
    fn the_contract_line_is_the_last_json_line_the_child_wrote() {
        // A child inherits whatever the runtime decides to print first, and a
        // working service must not read as broken because Bun warned about
        // something on its way in.
        let stdout = "warning: something\n{\"ork\":\"x\"}\n{\"ork\":\"ui-credentials\"}\n";
        assert_eq!(last_json_line(stdout), Some(r#"{"ork":"ui-credentials"}"#));
        assert_eq!(last_json_line("nothing json here\n"), None);
        assert_eq!(last_json_line(""), None);
    }

    // — which repository a launch means —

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
}
