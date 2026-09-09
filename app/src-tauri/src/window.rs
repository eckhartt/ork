//! The one application window's own state, as pure logic.
//!
//! There used to be a *workspace* here — one window, one repository, one
//! daemon, one launch state, held once per window in a registry (decision
//! `01M11DYFC3`). That coupling is what the cutover retires: there is one
//! application window per canonical Ork home, it shows repositories served by
//! the one shared daemon, and it owns no daemon at all (specification
//! `01M21RJYQP`, decision 7). So what is left per window is the flush ask in
//! flight and the number in the Dock, and both live here for the reason
//! `launch.rs` and `menu.rs` do: `cargo test` covers them without an app, a
//! window or a process tree.

/// The label the window from `tauri.conf.json` carries. There is exactly one,
/// and its name is what every `emit_to` and every scoped listener names.
pub const LABEL: &str = "main";

/// Why a flush is being asked for.
///
/// The purpose rides the event to the page, comes back on `drafts_flushed`,
/// and decides what completion does: a quit exits, a switch runs the
/// continuation that changes what the window is showing.
///
/// `Close` and `Quit` are the same event now that there is one window — closing
/// it is quitting — but they stay apart because they are asked from different
/// places and a reader of the event should be able to tell which happened.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlushPurpose {
    Quit,
    Switch,
    Close,
}

/// Which ask wins when two land at once. Quit beats everything, a close beats
/// a repository switch — the window is going away, so the switch is moot — and
/// an ask that meets its own kind collapses into it.
pub fn precedence(purpose: FlushPurpose) -> u8 {
    match purpose {
        FlushPurpose::Quit => 2,
        FlushPurpose::Close => 1,
        FlushPurpose::Switch => 0,
    }
}

/// What a flush resolves into once the page's saves have landed. Owns
/// everything it needs, so nothing here has to know what a Tauri handle is.
pub type Continuation = Box<dyn FnOnce() + Send>;

/// One flush ask in flight.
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

/// What the Dock badge is being told. A count, or the danger glyph for a
/// service connection that is down.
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

/// What the Dock tile draws for one report.
///
/// The sum across windows is gone with the windows: there is one, and what it
/// says is what the app says. Offline still wins over a count for the reason it
/// always did — an unknown queue drawn as a number reads as "this is all of
/// it" — and a zero is a cleared badge rather than a "0".
///
/// A partial total across several open repositories is the switcher's
/// (`01M21W86J6`); this window shows one repository, so the number it reports
/// is complete by construction.
pub fn badge_shown(badge: Option<Badge>) -> Option<Badge> {
    match badge {
        Some(Badge::Offline) => Some(Badge::Offline),
        Some(Badge::Count(count)) if count > 0 => Some(Badge::Count(count)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_reported_clears_the_badge() {
        assert_eq!(badge_shown(None), None);
    }

    #[test]
    fn an_empty_queue_clears_the_badge_rather_than_drawing_a_zero() {
        assert_eq!(badge_shown(Some(Badge::Count(0))), None);
    }

    #[test]
    fn a_queue_is_the_number_the_page_reported() {
        assert_eq!(badge_shown(Some(Badge::Count(4))), Some(Badge::Count(4)));
    }

    #[test]
    fn a_connection_that_is_down_draws_the_glyph_and_never_a_number() {
        // An unknown queue is not a smaller queue.
        assert_eq!(badge_shown(Some(Badge::Offline)), Some(Badge::Offline));
    }

    #[test]
    fn quit_beats_a_close_and_a_close_beats_a_switch() {
        assert!(precedence(FlushPurpose::Quit) > precedence(FlushPurpose::Close));
        assert!(precedence(FlushPurpose::Close) > precedence(FlushPurpose::Switch));
    }

    #[test]
    fn a_purpose_is_worded_the_way_the_page_reads_it() {
        let json = |purpose: FlushPurpose| serde_json::to_string(&purpose).expect("serialize");
        assert_eq!(json(FlushPurpose::Quit), "\"quit\"");
        assert_eq!(json(FlushPurpose::Switch), "\"switch\"");
        assert_eq!(json(FlushPurpose::Close), "\"close\"");
    }
}
