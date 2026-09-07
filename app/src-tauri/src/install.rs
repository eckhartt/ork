//! Putting `ork` on the user's PATH, as pure logic: which bin directory the
//! link goes in, what to do about whatever already answers to the name, and
//! what the user is told about it. The filesystem — probing, chmod, symlink —
//! and the dialog stay in main.rs, which is what lets `cargo test` cover the
//! decisions without writing to /usr/local/bin.
//!
//! What gets linked is `~/.ork/bin/ork`, the shim `home.rs` writes — never a
//! path inside the app bundle. A link to a stable path is fine; a link into a
//! bundle is what dangled when the app was replaced and what let one machine
//! serve a CLI from one build and a daemon from another (decision
//! `01M1WGV04P`). Where nothing on PATH will take a write, the fallback is no
//! longer a link command at all: the shim already exists, so the one line the
//! user needs is the one that puts its directory on their PATH.

use std::path::{Path, PathBuf};

/// Where `ork` goes, in order. Homebrew's Apple Silicon prefix first: it is on
/// the default PATH of a current mac and, unlike /usr/local/bin, ordinarily
/// owned by the person using the machine.
pub const BIN_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// The name the link takes.
const NAME: &str = "ork";

/// What probing a candidate directory found. Writable is answered by writing,
/// never by existence: /usr/local/bin on a stock macOS is there, listable, and
/// root-owned.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Probe {
    Writable,
    Present,
    Missing,
}

/// What an install should do, given where it may write.
#[derive(Debug, PartialEq)]
pub enum Plan {
    Link { dest: PathBuf },
    /// Nothing writable, so hand over the one line that does it. The shim is
    /// already written by the time this is decided, so the line puts its
    /// directory on PATH rather than linking anything. Asking for a password
    /// is never ours to do.
    ByHand { command: String },
}

/// First writable candidate wins; otherwise the shim's own directory is the
/// answer, and the user is told how to reach it.
pub fn plan(shim: &Path, probes: &[(&str, Probe)]) -> Plan {
    if let Some((dir, _)) = probes.iter().find(|(_, probe)| *probe == Probe::Writable) {
        return Plan::Link { dest: Path::new(dir).join(NAME) };
    }
    Plan::ByHand { command: path_line(shim) }
}

/// The exact line, ready to paste into a shell profile. Double quotes, not
/// single, because `$PATH` has to expand — so the path itself is escaped for
/// a double-quoted context rather than a single-quoted one.
pub fn path_line(shim: &Path) -> String {
    let dir = shim.parent().unwrap_or(shim);
    format!("export PATH=\"{}:$PATH\"", double_quoted(dir))
}

/// The inside of a double-quoted shell word. A home directory can hold a
/// space, and — rarely, but it is one `mkdir` away — a quote, a backslash or
/// a dollar sign, every one of which would otherwise change what the line the
/// user pastes actually means.
fn double_quoted(path: &Path) -> String {
    path.display()
        .to_string()
        .replace('\\', r"\\")
        .replace('"', "\\\"")
        .replace('$', r"\$")
        .replace('`', r"\`")
}

/// What already answers to the name at the destination.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Occupant {
    Nothing,
    /// A symlink — ours from last time, or somebody's. Either way it is a
    /// pointer, and a pointer is replaceable. A dangling one counts: that is
    /// precisely the repair case, the CLI having moved under it.
    Symlink,
    /// A real file or a directory. Somebody installed that; we do not get to
    /// delete it.
    Other,
}

#[derive(Debug, PartialEq)]
pub enum Placement {
    Create,
    Replace,
    Refuse,
}

pub fn placement(occupant: Occupant) -> Placement {
    match occupant {
        Occupant::Nothing => Placement::Create,
        Occupant::Symlink => Placement::Replace,
        Occupant::Other => Placement::Refuse,
    }
}

/// How the attempt came out. Every arm is shown: a menu item that silently
/// did nothing reads exactly like one that worked.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Linked { dest: PathBuf, target: PathBuf },
    Occupied { dest: PathBuf },
    ByHand { command: String },
    Failed { message: String },
}

impl Outcome {
    pub fn installed(&self) -> bool {
        matches!(self, Outcome::Linked { .. })
    }

    pub fn title(&self) -> &'static str {
        if self.installed() {
            "ork is on your PATH"
        } else {
            "ork was not installed"
        }
    }

    pub fn body(&self) -> String {
        match self {
            Outcome::Linked { dest, target } => format!(
                "{} now points at {}, which runs whichever build of ork this \
                 machine last launched.\n\n\
                 Open a new terminal and run: ork --help",
                dest.display(),
                target.display()
            ),
            Outcome::Occupied { dest } => format!(
                "{} already exists and is not a symlink, so it was left alone.\n\n\
                 Move it aside and try again.",
                dest.display()
            ),
            Outcome::ByHand { command } => format!(
                "The ork command is installed, but no directory on the default PATH \
                 would take a link to it.\n\nAdd this line to your shell profile:\n\n{command}"
            ),
            Outcome::Failed { message } => message.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What goes on PATH now: the stable shim in the ork home, never a path
    /// inside an app bundle.
    const TARGET: &str = "/Users/nick/.ork/bin/ork";

    fn shim() -> PathBuf {
        TARGET.into()
    }

    // — where the link goes —

    #[test]
    fn the_first_writable_candidate_wins() {
        let plan = plan(
            &shim(),
            &[("/opt/homebrew/bin", Probe::Writable), ("/usr/local/bin", Probe::Writable)],
        );
        assert_eq!(plan, Plan::Link { dest: "/opt/homebrew/bin/ork".into() });
    }

    #[test]
    fn a_directory_that_is_there_but_will_not_take_a_write_is_skipped() {
        let plan = plan(
            &shim(),
            &[("/opt/homebrew/bin", Probe::Present), ("/usr/local/bin", Probe::Writable)],
        );
        assert_eq!(plan, Plan::Link { dest: "/usr/local/bin/ork".into() });
    }

    #[test]
    fn nothing_writable_hands_over_the_path_line() {
        let Plan::ByHand { command } = plan(
            &shim(),
            &[("/opt/homebrew/bin", Probe::Missing), ("/usr/local/bin", Probe::Present)],
        ) else {
            panic!("no writable candidate must fall back to the command");
        };
        // The shim exists whatever the bin directories say, so what is handed
        // over reaches it rather than linking to it.
        assert_eq!(command, r#"export PATH="/Users/nick/.ork/bin:$PATH""#);
    }

    #[test]
    fn the_path_line_names_the_shims_directory_not_the_shim() {
        assert_eq!(path_line(&shim()), r#"export PATH="/Users/nick/.ork/bin:$PATH""#);
    }

    #[test]
    fn the_path_line_leaves_path_itself_to_expand() {
        // The whole point of the line is that it prepends to what is already
        // there; a `$PATH` escaped here would be pasted in literally.
        assert!(path_line(&shim()).ends_with(":$PATH\""), "{}", path_line(&shim()));
    }

    #[test]
    fn the_path_line_survives_a_home_with_a_space_in_it() {
        let line = path_line(Path::new("/Users/nick smith/.ork/bin/ork"));
        assert_eq!(line, r#"export PATH="/Users/nick smith/.ork/bin:$PATH""#);
    }

    #[test]
    fn the_path_line_survives_a_home_with_a_quote_or_a_dollar_in_it() {
        let line = path_line(Path::new("/Users/nick's $home/.ork/bin/ork"));
        assert_eq!(line, r#"export PATH="/Users/nick's \$home/.ork/bin:$PATH""#);
        let line = path_line(Path::new("/Users/\"nick\"/.ork/bin/ork"));
        assert_eq!(line, r#"export PATH="/Users/\"nick\"/.ork/bin:$PATH""#);
    }

    // — what happens to what is already there —

    #[test]
    fn an_empty_destination_is_created() {
        assert_eq!(placement(Occupant::Nothing), Placement::Create);
    }

    #[test]
    fn a_symlink_is_replaced() {
        assert_eq!(placement(Occupant::Symlink), Placement::Replace);
    }

    #[test]
    fn a_real_file_is_refused() {
        assert_eq!(placement(Occupant::Other), Placement::Refuse);
    }

    // — what the user is told —

    #[test]
    fn only_a_link_counts_as_installed() {
        assert!(Outcome::Linked { dest: "/opt/homebrew/bin/ork".into(), target: shim() }
            .installed());
        for outcome in [
            Outcome::Occupied { dest: "/usr/local/bin/ork".into() },
            Outcome::ByHand { command: path_line(&shim()) },
            Outcome::Failed { message: "boom".into() },
        ] {
            assert!(!outcome.installed(), "{outcome:?} is not an install");
        }
    }

    #[test]
    fn success_names_where_the_command_landed_and_what_it_points_at() {
        let body =
            Outcome::Linked { dest: "/opt/homebrew/bin/ork".into(), target: shim() }.body();
        assert!(body.contains("/opt/homebrew/bin/ork"), "{body}");
        assert!(body.contains(TARGET), "the stable path is the reassurance: {body}");
    }

    #[test]
    fn the_by_hand_report_carries_the_line_verbatim() {
        let command = path_line(&shim());
        let body = Outcome::ByHand { command: command.clone() }.body();
        assert!(body.contains(&command), "{body}");
    }

    #[test]
    fn a_refusal_names_the_file_it_left_alone() {
        let body = Outcome::Occupied { dest: "/usr/local/bin/ork".into() }.body();
        assert!(body.contains("/usr/local/bin/ork"), "{body}");
    }
}
