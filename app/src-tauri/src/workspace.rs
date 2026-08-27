//! One workspace per window, and the registry the chassis keeps them in.
//!
//! A **workspace** is one window, one repo, one daemon, one launch state
//! (decision `01M11DYFC3`). A window on the welcome page is a workspace with
//! no repo. Everything the chassis used to hold once — the child, its stdin,
//! the endpoint, the launch state, the flush ask in flight — is held once per
//! window here, and `main.rs` reaches it by the window's label.
//!
//! The registry, the label scheme, the duplicate-repo lookup and the badge sum
//! are pure logic and live here for the reason `launch.rs` and `menu.rs` do:
//! `cargo test` can cover them without an app, a window or a process tree.

use std::collections::{HashMap, HashSet};
use std::process::{Child, ChildStdin};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::launch::{LaunchState, UiEndpoint};

/// The label the window from `tauri.conf.json` carries. Every other workspace
/// is spawned, and `spawned_label` names it.
pub const FIRST: &str = "main";

/// What a spawned window's label starts with. Capabilities match window labels
/// by glob, so this prefix is also what `capabilities/default.json` lists —
/// change one and the other stops granting a new window `core:default`, which
/// costs it every event the chassis pushes.
pub const SPAWNED_PREFIX: &str = "workspace-";

/// Why a flush is being asked for. The purpose rides the event to the page,
/// comes back on `drafts_flushed`, and decides what completion does: quit
/// exits once every workspace has answered, switch and close each resolve a
/// chassis-side continuation for the one window that was asked.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlushPurpose {
    Quit,
    Switch,
    Close,
}

/// What a flush resolves into once the page's saves have landed. Owns
/// everything it needs — the window it acts on included — so nothing here has
/// to know what a Tauri handle is.
pub type Continuation = Box<dyn FnOnce() + Send>;

/// One flush ask in flight, for one window.
pub struct FlushOp {
    pub purpose: FlushPurpose,
    /// Which ask this is, so a grace timer armed for an ask a quit has since
    /// superseded stands down instead of resolving the wrong operation.
    pub generation: u64,
    pub continuation: Option<Continuation>,
}

#[derive(Default)]
pub struct FlushState {
    pub current: Option<FlushOp>,
    pub generation: u64,
}

/// What the dock badge is being told, by one workspace. A count, or the danger
/// glyph for a daemon connection that is down.
///
/// Deserialized straight off the `set_badge` command: `{"count": 3}` for a
/// count, the bare string `"offline"` for the glyph — the same two shapes the
/// page's own `BadgeState` has.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Badge {
    Count(u32),
    Offline,
}

/// The dock badge is per *app* on macOS, and there is one of it however many
/// workspaces are open. So the chassis keeps each workspace's last word and
/// sums (decision `01M11DYFC3`, rule 3): the owner's queue is the whole queue,
/// not whichever window reported last.
///
/// Offline wins over the sum, for the reason it wins over a count in one
/// window: a sum missing a repo whose daemon is down is not a smaller queue,
/// it is an unknown one, and drawing it as a number reads as "this is all of
/// it". Nothing to show — every workspace at zero, or none reporting yet — is
/// a cleared badge rather than a "0".
pub fn badge_order(badges: &[Option<Badge>]) -> Option<Badge> {
    let mut total: u32 = 0;
    let mut reported = false;
    for badge in badges.iter().flatten() {
        match badge {
            Badge::Offline => return Some(Badge::Offline),
            Badge::Count(count) => {
                reported = true;
                total = total.saturating_add(*count);
            }
        }
    }
    (reported && total > 0).then_some(Badge::Count(total))
}

/// One window's half of the chassis.
#[derive(Default)]
pub struct Workspace {
    pub child: Mutex<Option<Child>>,
    /// The daemon's stdin, held open and never written to. Its closing is what
    /// tells a `--supervised` daemon we are gone, so this handle must outlive
    /// everything else here: drop it early and the daemon exits under us.
    pub daemon_stdin: Mutex<Option<ChildStdin>>,
    pub endpoint: Mutex<Option<UiEndpoint>>,
    /// Where this workspace stands with respect to a repo. All transitions go
    /// through `apply_launch`, which is what keeps state and page in step.
    pub launch: Mutex<LaunchState>,
    /// The flush ask in flight for this window, if any.
    pub flush: Mutex<FlushState>,
    /// What this workspace last told the dock. Summed with every other
    /// workspace's by `badge_order`.
    pub badge: Mutex<Option<Badge>>,
}

impl Workspace {
    /// The repo this workspace has up or is opening — what a duplicate open
    /// has to match. A failed open holds no daemon and no socket, so it is not
    /// a repo anybody is in: re-opening it is the retry, not a duplicate.
    pub fn occupies(&self) -> Option<String> {
        match &*self.launch.lock().unwrap() {
            LaunchState::Running { path, .. } | LaunchState::Opening { path } => {
                Some(path.clone())
            }
            _ => None,
        }
    }
}

/// Every open workspace, by window label.
#[derive(Default)]
pub struct Registry {
    workspaces: Mutex<HashMap<String, Arc<Workspace>>>,
    /// Serial behind `spawned_label`. Never reused, so a label can never name
    /// two windows across one run — including a window closed and another
    /// opened after it.
    serial: AtomicU64,
}

impl Registry {
    /// Start a workspace for a window that has just been made. The ONLY thing
    /// that puts one in the registry: a window is opened here, at the moment
    /// it is built, and never later by something that merely asked about it.
    ///
    /// That is what stops a closing window coming back. Its page outlives
    /// `remove` by a moment — long enough to notice its daemon go and report
    /// a badge — and a lookup that created on demand would put the workspace
    /// back, leaving the registry holding a window nobody can see and the dock
    /// showing a repo nobody has open.
    pub fn open(&self, label: &str) -> Arc<Workspace> {
        let mut workspaces = self.workspaces.lock().unwrap();
        Arc::clone(workspaces.entry(label.to_string()).or_default())
    }

    /// This window's workspace, or None once it has been closed. Everything
    /// but the two window-creating paths asks this way.
    pub fn find(&self, label: &str) -> Option<Arc<Workspace>> {
        self.workspaces.lock().unwrap().get(label).map(Arc::clone)
    }

    /// Take this window's workspace out of the registry and hand it over. What
    /// the caller does with it — flush, terminate, drop — is the close path.
    pub fn remove(&self, label: &str) -> Option<Arc<Workspace>> {
        self.workspaces.lock().unwrap().remove(label)
    }

    pub fn all(&self) -> Vec<(String, Arc<Workspace>)> {
        self.workspaces
            .lock()
            .unwrap()
            .iter()
            .map(|(label, workspace)| (label.clone(), Arc::clone(workspace)))
            .collect()
    }

    pub fn len(&self) -> usize {
        self.workspaces.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The label for the next window to spawn.
    pub fn next_label(&self) -> String {
        format!("{SPAWNED_PREFIX}{}", self.serial.fetch_add(1, Ordering::SeqCst) + 1)
    }

    /// Which window already holds `path`, if any.
    ///
    /// One daemon per repo is an invariant — `socketPathFor` is one socket per
    /// repo — so an open that would be a second one is refused and the window
    /// that already has it comes forward instead (decision `01M11DYFC3`,
    /// rule 2).
    ///
    /// `canon` resolves a path to the one name two spellings of the same repo
    /// share; the caller passes `std::fs::canonicalize`, and a test passes
    /// whatever it wants to pin. It is applied to both sides, because the
    /// stored path is whatever the open was asked for.
    pub fn holder_of(&self, path: &str, canon: impl Fn(&str) -> String) -> Option<String> {
        let wanted = canon(path);
        let mut held: Vec<(String, String)> = self
            .all()
            .into_iter()
            .filter_map(|(label, workspace)| {
                workspace.occupies().map(|open| (label, canon(&open)))
            })
            .filter(|(_, open)| *open == wanted)
            .collect();
        // A HashMap has no order and two windows on one repo is the thing this
        // prevents, so there is only ever one — but sorting makes the answer
        // the same answer every time whatever the map does.
        held.sort();
        held.into_iter().next().map(|(label, _)| label)
    }

    /// What the dock should show for every workspace at once.
    pub fn badge(&self) -> Option<Badge> {
        let badges: Vec<Option<Badge>> =
            self.all().into_iter().map(|(_, w)| *w.badge.lock().unwrap()).collect();
        badge_order(&badges)
    }
}

/// The quit in flight, if any.
///
/// Quit is the one operation that is not per-window: every workspace is asked
/// to save, and the app goes when the last of them has answered (or when the
/// grace period runs out). `done` is never cleared — an exit re-enters through
/// `ExitRequested`, and that re-entry passing straight through is what lets
/// the app actually go.
#[derive(Default)]
pub struct QuitState {
    pub active: bool,
    pending: HashSet<String>,
}

impl QuitState {
    /// Start a quit over `labels`. Answers false if one is already in flight,
    /// which is the second attempt being let through rather than latched.
    pub fn begin(&mut self, labels: &[String]) -> bool {
        if self.active {
            return false;
        }
        self.active = true;
        self.pending = labels.iter().cloned().collect();
        true
    }

    /// One workspace has finished saving. Answers whether that was the last
    /// one outstanding — the moment the app may go.
    pub fn answered(&mut self, label: &str) -> bool {
        self.pending.remove(label);
        self.pending.is_empty()
    }

    /// How many workspaces have yet to answer. Only the tests ask — the quit
    /// path cares about the moment the count reaches zero, which `answered`
    /// reports.
    #[cfg(test)]
    pub fn outstanding(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint() -> UiEndpoint {
        UiEndpoint { port: 4321, token: "t".into() }
    }

    fn running(registry: &Registry, label: &str, path: &str) -> Arc<Workspace> {
        let workspace = registry.open(label);
        *workspace.launch.lock().unwrap() =
            LaunchState::Running { path: path.into(), endpoint: endpoint() };
        workspace
    }

    // — the registry —

    #[test]
    fn a_window_asked_for_twice_is_one_workspace() {
        let registry = Registry::default();
        let first = registry.open(FIRST);
        *first.badge.lock().unwrap() = Some(Badge::Count(2));
        let again = registry.open(FIRST);
        assert_eq!(*again.badge.lock().unwrap(), Some(Badge::Count(2)));
        assert_eq!(registry.len(), 1, "asking twice must not make a second workspace");
    }

    #[test]
    fn two_windows_are_two_workspaces() {
        let registry = Registry::default();
        running(&registry, FIRST, "/work/one");
        running(&registry, "workspace-1", "/work/two");
        assert_eq!(registry.len(), 2);
        assert_eq!(registry.find(FIRST).unwrap().occupies().as_deref(), Some("/work/one"));
        assert_eq!(
            registry.find("workspace-1").unwrap().occupies().as_deref(),
            Some("/work/two")
        );
    }

    #[test]
    fn a_window_with_no_workspace_is_found_rather_than_made() {
        let registry = Registry::default();
        assert!(registry.find("workspace-9").is_none());
        assert!(registry.is_empty(), "find must never leave a workspace behind");
    }

    #[test]
    fn removing_a_workspace_hands_it_over_and_leaves_nothing() {
        let registry = Registry::default();
        running(&registry, "workspace-1", "/work/two");
        let taken = registry.remove("workspace-1").expect("the workspace was there");
        assert_eq!(taken.occupies().as_deref(), Some("/work/two"));
        assert!(registry.find("workspace-1").is_none());
        assert!(registry.remove("workspace-1").is_none(), "removing twice takes nothing");
    }

    #[test]
    fn a_closed_window_cannot_come_back_by_being_asked_about() {
        // Measured, not imagined: a closing window's page outlives the close
        // by a moment, notices its daemon go and reports 'offline'. When a
        // lookup created on demand, that report put the workspace back — the
        // registry held a window nobody could see and the dock showed the
        // danger glyph for a repo nobody had open.
        let registry = Registry::default();
        registry.open(FIRST);
        *registry.open("workspace-1").badge.lock().unwrap() = Some(Badge::Offline);
        registry.remove("workspace-1");
        assert!(registry.find("workspace-1").is_none(), "a lookup must not make one");
        assert_eq!(registry.len(), 1);
        assert_eq!(registry.badge(), None, "and the closed window is out of the sum");
    }

    #[test]
    fn a_spawned_label_is_never_reused() {
        let registry = Registry::default();
        let first = registry.next_label();
        let second = registry.next_label();
        assert_eq!(first, "workspace-1");
        assert_ne!(first, second);
        // Closing the window does not put its name back in the pot: a label
        // that named two windows in one run would confuse every event, badge
        // and flush keyed on it.
        registry.open(&first);
        registry.remove(&first);
        assert_ne!(registry.next_label(), first);
    }

    #[test]
    fn a_spawned_label_carries_the_prefix_the_capability_matches() {
        assert!(Registry::default().next_label().starts_with(SPAWNED_PREFIX));
    }

    // — the same repo twice —

    #[test]
    fn the_window_already_holding_a_repo_is_the_one_named() {
        let registry = Registry::default();
        running(&registry, FIRST, "/work/one");
        running(&registry, "workspace-1", "/work/two");
        assert_eq!(registry.holder_of("/work/two", str::to_string), Some("workspace-1".into()));
    }

    #[test]
    fn a_repo_nobody_has_open_is_held_by_nobody() {
        let registry = Registry::default();
        running(&registry, FIRST, "/work/one");
        assert_eq!(registry.holder_of("/work/other", str::to_string), None);
    }

    #[test]
    fn the_same_repo_by_another_name_is_the_same_repo() {
        // The canonicalizer is what makes a symlink, a relative path and a
        // trailing slash one repo — this stands in for the real one.
        let registry = Registry::default();
        running(&registry, FIRST, "/link/ork");
        let canon = |path: &str| path.replace("/link/", "/work/").trim_end_matches('/').to_string();
        assert_eq!(registry.holder_of("/work/ork/", canon), Some(FIRST.into()));
    }

    #[test]
    fn a_repo_being_opened_already_counts_as_held() {
        // Otherwise two opens of one repo racing each other would each find
        // the other's workspace idle and spawn a daemon on the same socket.
        let registry = Registry::default();
        let workspace = registry.open(FIRST);
        *workspace.launch.lock().unwrap() = LaunchState::Opening { path: "/work/one".into() };
        assert_eq!(registry.holder_of("/work/one", str::to_string), Some(FIRST.into()));
    }

    #[test]
    fn a_repo_whose_open_failed_is_not_held() {
        // There is no daemon and no socket behind a failure, so opening it
        // again is the retry the welcome page offers — not a duplicate.
        let registry = Registry::default();
        let workspace = registry.open(FIRST);
        *workspace.launch.lock().unwrap() = LaunchState::Failed {
            path: "/work/one".into(),
            code: "ORK_DAEMON".into(),
            message: "no".into(),
            source: crate::launch::LaunchSource::User,
        };
        assert_eq!(registry.holder_of("/work/one", str::to_string), None);
    }

    #[test]
    fn a_window_on_the_welcome_page_holds_no_repo() {
        let registry = Registry::default();
        registry.open(FIRST);
        assert_eq!(registry.holder_of("/work/one", str::to_string), None);
    }

    // — the badge —

    #[test]
    fn the_badge_is_the_sum_across_workspaces() {
        assert_eq!(
            badge_order(&[Some(Badge::Count(2)), Some(Badge::Count(3))]),
            Some(Badge::Count(5))
        );
    }

    #[test]
    fn a_workspace_that_has_not_reported_is_not_a_zero() {
        assert_eq!(badge_order(&[None, Some(Badge::Count(4))]), Some(Badge::Count(4)));
    }

    #[test]
    fn nothing_needing_anybody_clears_the_badge() {
        assert_eq!(badge_order(&[Some(Badge::Count(0)), Some(Badge::Count(0))]), None);
        assert_eq!(badge_order(&[]), None);
        assert_eq!(badge_order(&[None, None]), None);
    }

    #[test]
    fn one_daemon_down_makes_the_whole_badge_the_danger_glyph() {
        // A sum missing a repo is an unknown queue, not a smaller one, and a
        // number would read as "this is all of it".
        assert_eq!(
            badge_order(&[Some(Badge::Count(7)), Some(Badge::Offline)]),
            Some(Badge::Offline)
        );
        assert_eq!(
            badge_order(&[Some(Badge::Offline), Some(Badge::Count(7))]),
            Some(Badge::Offline)
        );
    }

    #[test]
    fn the_registry_sums_what_its_workspaces_last_said() {
        let registry = Registry::default();
        *registry.open(FIRST).badge.lock().unwrap() = Some(Badge::Count(1));
        *registry.open("workspace-1").badge.lock().unwrap() = Some(Badge::Count(2));
        assert_eq!(registry.badge(), Some(Badge::Count(3)));
        // The window going away takes its share of the badge with it.
        registry.remove("workspace-1");
        assert_eq!(registry.badge(), Some(Badge::Count(1)));
    }

    #[test]
    fn a_badge_reads_the_two_shapes_the_page_sends() {
        assert_eq!(
            serde_json::from_str::<Badge>(r#"{"count":3}"#).unwrap(),
            Badge::Count(3)
        );
        assert_eq!(serde_json::from_str::<Badge>(r#""offline""#).unwrap(), Badge::Offline);
    }

    // — quit —

    #[test]
    fn a_quit_waits_for_every_workspace() {
        let mut quit = QuitState::default();
        assert!(quit.begin(&["main".into(), "workspace-1".into()]));
        assert_eq!(quit.outstanding(), 2);
        assert!(!quit.answered("main"), "one of two answering is not the moment to go");
        assert!(quit.answered("workspace-1"), "the last answer is");
    }

    #[test]
    fn a_second_quit_is_let_straight_through() {
        let mut quit = QuitState::default();
        assert!(quit.begin(&["main".into()]));
        assert!(!quit.begin(&["main".into()]), "the second attempt must not latch");
        assert_eq!(quit.outstanding(), 1, "and must not re-arm what the first is waiting on");
    }

    #[test]
    fn a_quit_with_no_windows_to_ask_is_answered_already() {
        let mut quit = QuitState::default();
        assert!(quit.begin(&[]));
        assert!(quit.answered("main"), "nothing outstanding is the moment to go");
    }

    #[test]
    fn a_window_answering_twice_does_not_go_twice() {
        let mut quit = QuitState::default();
        quit.begin(&["main".into(), "workspace-1".into()]);
        assert!(!quit.answered("main"));
        assert!(!quit.answered("main"), "the repeat clears nothing new");
        assert_eq!(quit.outstanding(), 1);
    }
}
