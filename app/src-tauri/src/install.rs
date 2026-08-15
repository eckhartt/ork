//! Putting `ork` on the user's PATH, as pure logic: which bin directory the
//! link goes in, what to do about whatever already answers to the name, and
//! what the user is told about it. The filesystem — probing, chmod, symlink —
//! and the dialog stay in main.rs, which is what lets `cargo test` cover the
//! decisions without writing to /usr/local/bin.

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
    /// Nothing writable, so hand over the one line that does it — aimed at a
    /// directory that at least exists, so what the user is shown can actually
    /// run. Asking for a password is never ours to do.
    ByHand { command: String },
}

/// First writable candidate wins.
pub fn plan(target: &Path, probes: &[(&str, Probe)]) -> Plan {
    if let Some((dir, _)) = probes.iter().find(|(_, probe)| *probe == Probe::Writable) {
        return Plan::Link { dest: Path::new(dir).join(NAME) };
    }
    let dir = probes
        .iter()
        .find(|(_, probe)| *probe == Probe::Present)
        .or_else(|| probes.first())
        .map_or(BIN_DIRS[0], |(dir, _)| *dir);
    Plan::ByHand { command: link_command(target, &Path::new(dir).join(NAME)) }
}

/// The exact line, ready to paste. `-f` because it has the same job we do,
/// replacing an `ork` that is already there.
pub fn link_command(target: &Path, dest: &Path) -> String {
    format!("ln -sf {} {}", quoted(target), quoted(dest))
}

/// One shell word, whatever the path turns out to be — an .app can live
/// anywhere, including somewhere with a space in the name.
fn quoted(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', r"'\''"))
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
    Linked { dest: PathBuf },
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
            Outcome::Linked { dest } => format!(
                "{} now points at the bundled command.\n\n\
                 Open a new terminal and run: ork --help",
                dest.display()
            ),
            Outcome::Occupied { dest } => format!(
                "{} already exists and is not a symlink, so it was left alone.\n\n\
                 Move it aside and try again.",
                dest.display()
            ),
            Outcome::ByHand { command } => format!(
                "No directory on the default PATH would take a write, so nothing \
                 was changed.\n\nRun this in a terminal:\n\n{command}"
            ),
            Outcome::Failed { message } => message.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TARGET: &str = "/Applications/ork.app/Contents/Resources/resources/cli/ork.mjs";

    fn target() -> PathBuf {
        TARGET.into()
    }

    // — where the link goes —

    #[test]
    fn the_first_writable_candidate_wins() {
        let plan = plan(
            &target(),
            &[("/opt/homebrew/bin", Probe::Writable), ("/usr/local/bin", Probe::Writable)],
        );
        assert_eq!(plan, Plan::Link { dest: "/opt/homebrew/bin/ork".into() });
    }

    #[test]
    fn a_directory_that_is_there_but_will_not_take_a_write_is_skipped() {
        let plan = plan(
            &target(),
            &[("/opt/homebrew/bin", Probe::Present), ("/usr/local/bin", Probe::Writable)],
        );
        assert_eq!(plan, Plan::Link { dest: "/usr/local/bin/ork".into() });
    }

    #[test]
    fn nothing_writable_hands_over_the_command() {
        let Plan::ByHand { command } = plan(
            &target(),
            &[("/opt/homebrew/bin", Probe::Missing), ("/usr/local/bin", Probe::Present)],
        ) else {
            panic!("no writable candidate must fall back to the command");
        };
        assert_eq!(command, format!("ln -sf '{TARGET}' '/usr/local/bin/ork'"));
    }

    #[test]
    fn the_handed_over_command_names_a_directory_that_exists() {
        // A command aimed at a missing directory would only fail differently.
        let Plan::ByHand { command } = plan(
            &target(),
            &[("/opt/homebrew/bin", Probe::Missing), ("/usr/local/bin", Probe::Missing)],
        ) else {
            panic!("no writable candidate must fall back to the command");
        };
        assert!(
            command.ends_with("'/opt/homebrew/bin/ork'"),
            "with nothing there at all the first candidate stands: {command}"
        );
    }

    #[test]
    fn the_command_survives_a_path_with_a_space_in_it() {
        let command = link_command(Path::new("/Apps/my ork.app/ork.mjs"), Path::new("/bin/ork"));
        assert_eq!(command, "ln -sf '/Apps/my ork.app/ork.mjs' '/bin/ork'");
    }

    #[test]
    fn the_command_survives_a_quote_in_the_path() {
        let command = link_command(Path::new("/Apps/nick's/ork.mjs"), Path::new("/bin/ork"));
        assert_eq!(command, r"ln -sf '/Apps/nick'\''s/ork.mjs' '/bin/ork'");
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
        assert!(Outcome::Linked { dest: "/opt/homebrew/bin/ork".into() }.installed());
        for outcome in [
            Outcome::Occupied { dest: "/usr/local/bin/ork".into() },
            Outcome::ByHand { command: "ln -sf a b".into() },
            Outcome::Failed { message: "boom".into() },
        ] {
            assert!(!outcome.installed(), "{outcome:?} is not an install");
        }
    }

    #[test]
    fn success_names_where_the_command_landed() {
        let body = Outcome::Linked { dest: "/opt/homebrew/bin/ork".into() }.body();
        assert!(body.contains("/opt/homebrew/bin/ork"), "{body}");
    }

    #[test]
    fn the_by_hand_report_carries_the_command_verbatim() {
        let command = link_command(&target(), Path::new("/usr/local/bin/ork"));
        let body = Outcome::ByHand { command: command.clone() }.body();
        assert!(body.contains(&command), "{body}");
    }

    #[test]
    fn a_refusal_names_the_file_it_left_alone() {
        let body = Outcome::Occupied { dest: "/usr/local/bin/ork".into() }.body();
        assert!(body.contains("/usr/local/bin/ork"), "{body}");
    }
}
