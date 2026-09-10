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

/// What the page says when a flush ask comes back.
///
/// The ask goes out with a generation, this comes back naming the same one, and
/// between them the page has saved every draft in every open repository and
/// every pending view snapshot, and waited for the daemon to acknowledge them:
/// "UI close/quit flushes all drafts and pending UI state and waits for
/// acknowledgements" (specification `01M21RJYQP`, decision 7).
///
/// There is no purpose riding it any more. There used to be one — `Switch`,
/// `Close`, `Quit` — from when a window showed one repository and an Open
/// replaced it; an Open adds one now, a repository close is ordered by the page
/// itself, and what is left is the window going away. What the chassis needs to
/// know is not *why* it asked but *what happened*, so that is what the report
/// carries.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlushReport {
    /// Everything this window held is on disk. The window may go.
    Flushed,
    /// Something is not saved and could not be — a save the daemon refused, or
    /// a recovery copy nobody has copied or discarded yet. The reader has to
    /// choose, and the page is showing them the choice.
    Blocked,
}

/// What the chassis does when a flush ask ends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AfterFlush {
    /// Close the shell and exit. The daemon is not signalled.
    Go,
    /// Keep the window. The page is offering Retry and Quit-and-discard.
    Stay,
    /// Keep the window and ask the reader here, natively: the page never
    /// answered, so it cannot be the one offering the choice.
    Ask,
}

/// The rule, whole: `None` is the grace period running out in silence.
///
/// A page that cannot save answers `Blocked` — it answers either way, which is
/// what makes silence mean something specific. So the three cases are three
/// different facts, and only one of them lets the window go.
pub fn after_flush(report: Option<FlushReport>) -> AfterFlush {
    match report {
        Some(FlushReport::Flushed) => AfterFlush::Go,
        Some(FlushReport::Blocked) => AfterFlush::Stay,
        None => AfterFlush::Ask,
    }
}

/// One flush ask in flight.
///
/// It carries no purpose and no continuation. The one operation that had
/// something to do *after* the saves landed was a repository switch, and a
/// switch no longer waits for them; what follows a flush now is the window
/// going, staying, or asking.
pub struct FlushOp {
    /// Which ask this is, so a report or a grace timer belonging to an ask that
    /// has since been superseded resolves nothing.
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

    // — what a finished flush ask means —

    #[test]
    fn a_window_goes_only_when_the_page_says_everything_landed() {
        assert_eq!(after_flush(Some(FlushReport::Flushed)), AfterFlush::Go);
    }

    #[test]
    fn a_page_that_could_not_save_keeps_the_window_open() {
        // "Any failure or unresolved conflicting copy keeps the window open
        // with Retry or explicit Quit and discard unsaved changes"
        // (specification `01M21RJYQP`, decision 7). The page is the one
        // offering that choice, because it is the one that knows what is
        // unsaved and in which repository.
        assert_eq!(after_flush(Some(FlushReport::Blocked)), AfterFlush::Stay);
    }

    #[test]
    fn a_page_that_never_answered_is_asked_about_here_and_never_assumed_saved() {
        // The old handshake exited on this timer. That is exactly the silent
        // loss the ticket exists to stop: nobody confirmed the text was
        // written, so the window stays and the reader is asked natively — the
        // page cannot draw the question if it is not running.
        assert_eq!(after_flush(None), AfterFlush::Ask);
    }

    #[test]
    fn a_report_is_worded_the_way_the_page_writes_it() {
        let read = |json: &str| serde_json::from_str::<FlushReport>(json).expect("a report");
        assert_eq!(read("\"flushed\""), FlushReport::Flushed);
        assert_eq!(read("\"blocked\""), FlushReport::Blocked);
    }

    #[test]
    fn there_is_no_purpose_left_to_ask_for() {
        // An Open adds a repository rather than replacing one, and a
        // repository close is ordered by the page; the ask that is left is the
        // window going away, and it needs no name.
        assert!(serde_json::from_str::<FlushReport>("\"switch\"").is_err());
        assert!(serde_json::from_str::<FlushReport>("\"quit\"").is_err());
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
