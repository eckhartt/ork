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
/// The purpose rides the event to the page, comes back on `drafts_flushed`, and
/// decides what completion does. Both of these end the window; they stay apart
/// because they are asked from different places and a reader of the event
/// should be able to tell which happened.
///
/// There is no `Switch`. An Open used to replace the repository this window was
/// showing, so the page had to save first; it adds one to the list the page
/// holds now, and "navigation switches immediately" (specification
/// `01M21RJYQP`, decision 7). What a repository *close* flushes is that
/// repository's drafts, and the page orders that itself — the chassis is not
/// asked and has nothing to wait for.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlushPurpose {
    Quit,
    Close,
}

/// Which ask wins when two land at once. Quit beats a close, and an ask that
/// meets its own kind collapses into it.
pub fn precedence(purpose: FlushPurpose) -> u8 {
    match purpose {
        FlushPurpose::Quit => 2,
        FlushPurpose::Close => 1,
    }
}

/// One flush ask in flight.
///
/// It carries no continuation any more. The one operation that had something to
/// do *after* the saves landed was a repository switch, and a switch no longer
/// waits for them: both purposes left end the window, so what follows a flush
/// is always the same thing.
pub struct FlushOp {
    pub purpose: FlushPurpose,
    /// Which ask this is, so a grace timer armed for an ask a quit has since
    /// superseded stands down instead of resolving the wrong operation.
    pub generation: u64,
}

#[derive(Default)]
pub struct FlushState {
    pub current: Option<FlushOp>,
    pub generation: u64,
}

/// What the Dock badge is being told: a count, a count that is only part of the
/// answer, or the danger glyph for a service connection that is down.
///
/// Deserialized straight off the `set_badge` command: `{"count": 3}` for a
/// count, `{"partial": 3}` for a partial one, the bare string `"offline"` for
/// the glyph — the same three shapes the page's own `BadgeState` has.
///
/// `Partial` is the multi-repository case. "The Dock total sums known needs-me
/// counts for open ready repositories … and the UI labels a partial total
/// rather than presenting it as complete" (specification `01M21RJYQP`, decision
/// 7): a repository that is failed, unavailable, owned elsewhere or has not
/// delivered its first snapshot has no count to add.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Badge {
    Count(u32),
    Partial(u32),
    Offline,
}

/// What the Dock tile draws for one report.
///
/// The sum across windows is gone with the windows: there is one, and what it
/// says is what the app says. Offline still wins over a count for the reason it
/// always did — an unknown queue drawn as a number reads as "this is all of
/// it" — and a zero is a cleared badge rather than a "0".
///
/// A partial total is never cleared, zero included: "some of what needs you is
/// unknown" is a thing to say, and an empty badge says the opposite.
pub fn badge_shown(badge: Option<Badge>) -> Option<Badge> {
    match badge {
        Some(Badge::Offline) => Some(Badge::Offline),
        Some(Badge::Count(count)) if count > 0 => Some(Badge::Count(count)),
        Some(Badge::Partial(count)) => Some(Badge::Partial(count)),
        _ => None,
    }
}

/// What a partial total is drawn as: the number and a `+`, or a bare `+` when
/// nothing known needs the owner and something unknown might.
pub fn partial_label(count: u32) -> String {
    if count == 0 { "+".to_string() } else { format!("{count}+") }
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
    fn quit_beats_a_close() {
        assert!(precedence(FlushPurpose::Quit) > precedence(FlushPurpose::Close));
    }

    #[test]
    fn a_purpose_is_worded_the_way_the_page_reads_it() {
        let json = |purpose: FlushPurpose| serde_json::to_string(&purpose).expect("serialize");
        assert_eq!(json(FlushPurpose::Quit), "\"quit\"");
        assert_eq!(json(FlushPurpose::Close), "\"close\"");
    }

    #[test]
    fn there_is_no_switch_purpose_left_to_ask_for() {
        // An Open adds a repository rather than replacing one, so a flush
        // before it would be a wait for nothing.
        assert!(serde_json::from_str::<FlushPurpose>("\"switch\"").is_err());
    }

    // — a total that is only part of the answer —

    #[test]
    fn a_partial_total_is_drawn_with_the_mark_that_says_so() {
        assert_eq!(badge_shown(Some(Badge::Partial(3))), Some(Badge::Partial(3)));
        assert_eq!(partial_label(3), "3+");
    }

    #[test]
    fn a_partial_total_of_nothing_known_is_still_drawn() {
        // A repository that failed contributes no count. An empty badge would
        // read as "nothing needs you", which is exactly what is not known.
        assert_eq!(badge_shown(Some(Badge::Partial(0))), Some(Badge::Partial(0)));
        assert_eq!(partial_label(0), "+");
    }

    #[test]
    fn the_page_names_the_three_badge_shapes_the_way_this_reads_them() {
        let read = |json: &str| serde_json::from_str::<Badge>(json).expect("a badge");
        assert_eq!(read(r#"{"count":4}"#), Badge::Count(4));
        assert_eq!(read(r#"{"partial":4}"#), Badge::Partial(4));
        assert_eq!(read(r#""offline""#), Badge::Offline);
    }
}
