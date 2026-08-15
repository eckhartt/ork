//! The recent repos list as pure logic: the document that goes on disk, how an
//! open folds into it, what removal leaves, and how a path that is no longer
//! there is reported. The filesystem — reading, the atomic write, the existence
//! probe — stays in main.rs, which is what lets `cargo test` cover the list
//! without an app data directory.

use std::path::Path;

/// The document's shape. Bumped when the shape changes; a version this build
/// does not know reads as no list at all rather than as a misread one.
pub const VERSION: u32 = 1;

/// How many repos the list keeps. Past this it is no longer a list of what you
/// were working on.
pub const CAP: usize = 10;

/// The file, under the app data directory.
pub const FILE: &str = "recent-repos.json";

/// One repo, as it is stored. `path` is canonical — the dedupe key, and the
/// exact value a later open passes the daemon as `--repo`.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub path: String,
    /// The basename, recorded at write time so the list still reads as repo
    /// names for an entry whose path has since gone.
    pub name: String,
    pub last_opened: String,
}

/// What is on disk.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Document {
    pub version: u32,
    pub repos: Vec<Recent>,
}

/// One repo as the page reads it: the stored entry plus whether its path is
/// still there.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub last_opened: String,
    /// Nothing answers to the path any more. Flagged rather than dropped: a
    /// repo on a volume that is not mounted right now is not a repo you have
    /// finished with, and a list that quietly forgot it would read as one that
    /// lost it.
    pub missing: bool,
}

/// What the file holds. Unreadable JSON and a version this build does not know
/// both read as an empty list: recents are a convenience, and a convenience
/// must never be what stops the app opening a repo. The next write replaces
/// whatever was there, which is the price of that.
pub fn parse(text: &str) -> Vec<Recent> {
    match serde_json::from_str::<Document>(text) {
        Ok(document) if document.version == VERSION => document.repos,
        _ => Vec::new(),
    }
}

/// The list, wrapped for writing.
pub fn document(repos: &[Recent]) -> Document {
    Document { version: VERSION, repos: repos.to_vec() }
}

/// Put `entry` at the head. The same path anywhere in the list is replaced
/// rather than repeated, and whatever falls past the cap falls off the end.
pub fn upsert(repos: Vec<Recent>, entry: Recent) -> Vec<Recent> {
    let mut kept: Vec<Recent> = repos.into_iter().filter(|repo| repo.path != entry.path).collect();
    kept.insert(0, entry);
    kept.truncate(CAP);
    kept
}

/// The list without `path`.
pub fn remove(repos: Vec<Recent>, path: &str) -> Vec<Recent> {
    repos.into_iter().filter(|repo| repo.path != path).collect()
}

/// The list as the page reads it, each entry asked of `present` — the cheap
/// existence probe, kept out here so the flagging can be tested without a
/// filesystem.
pub fn flag(repos: &[Recent], present: impl Fn(&str) -> bool) -> Vec<Entry> {
    repos
        .iter()
        .map(|repo| Entry {
            path: repo.path.clone(),
            name: repo.name.clone(),
            last_opened: repo.last_opened.clone(),
            missing: !present(&repo.path),
        })
        .collect()
}

/// The repo's name: the last segment of the path, or the path itself when it
/// has none.
pub fn repo_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// Seconds since the Unix epoch as an ISO-8601 UTC instant.
///
/// Written out rather than pulled in with a date crate: one instant, one zone,
/// no parsing. The conversion is Hinnant's `civil_from_days`, which is the only
/// part of a calendar this needs.
pub fn iso8601(unix_seconds: u64) -> String {
    let days = (unix_seconds / 86_400) as i64;
    let seconds = unix_seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recent(path: &str) -> Recent {
        Recent {
            path: path.into(),
            name: repo_name(path),
            last_opened: "2026-08-14T09:00:00Z".into(),
        }
    }

    fn paths(repos: &[Recent]) -> Vec<&str> {
        repos.iter().map(|repo| repo.path.as_str()).collect()
    }

    // — the list —

    #[test]
    fn an_open_goes_to_the_head() {
        let repos = upsert(vec![recent("/work/a")], recent("/work/b"));
        assert_eq!(paths(&repos), ["/work/b", "/work/a"]);
    }

    #[test]
    fn reopening_a_repo_moves_it_up_rather_than_repeating_it() {
        let repos = vec![recent("/work/a"), recent("/work/b"), recent("/work/c")];
        let repos = upsert(repos, recent("/work/c"));
        assert_eq!(paths(&repos), ["/work/c", "/work/a", "/work/b"]);
    }

    #[test]
    fn reopening_records_the_new_time() {
        let repos = vec![recent("/work/a")];
        let again = Recent { last_opened: "2026-08-15T11:00:00Z".into(), ..recent("/work/a") };
        let repos = upsert(repos, again);
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].last_opened, "2026-08-15T11:00:00Z");
    }

    #[test]
    fn the_oldest_falls_off_at_the_cap() {
        let mut repos = Vec::new();
        for index in 0..CAP + 3 {
            repos = upsert(repos, recent(&format!("/work/{index}")));
        }
        assert_eq!(repos.len(), CAP);
        assert_eq!(repos[0].path, format!("/work/{}", CAP + 2));
        assert_eq!(repos[CAP - 1].path, "/work/3");
    }

    #[test]
    fn a_repeat_at_the_cap_does_not_push_anything_off() {
        let mut repos = Vec::new();
        for index in 0..CAP {
            repos = upsert(repos, recent(&format!("/work/{index}")));
        }
        let repos = upsert(repos, recent("/work/0"));
        assert_eq!(repos.len(), CAP);
        assert!(repos.iter().any(|repo| repo.path == "/work/9"), "the tail stayed: {repos:?}");
    }

    #[test]
    fn removal_takes_only_the_named_path() {
        let repos = vec![recent("/work/a"), recent("/work/b")];
        assert_eq!(paths(&remove(repos, "/work/a")), ["/work/b"]);
    }

    #[test]
    fn removing_a_path_that_is_not_there_changes_nothing() {
        let repos = vec![recent("/work/a")];
        assert_eq!(paths(&remove(repos, "/work/z")), ["/work/a"]);
    }

    // — what the page is told —

    #[test]
    fn a_path_that_is_gone_is_flagged_and_kept() {
        let repos = vec![recent("/work/here"), recent("/work/gone")];
        let listed = flag(&repos, |path| path == "/work/here");
        assert_eq!(paths(&repos).len(), listed.len());
        assert!(!listed[0].missing);
        assert!(listed[1].missing, "a path nothing answers to is flagged, not dropped");
        assert_eq!(listed[1].name, "gone", "the name recorded at write outlives the path");
    }

    // — names —

    #[test]
    fn the_name_is_the_last_segment() {
        assert_eq!(repo_name("/work/ork"), "ork");
    }

    #[test]
    fn a_trailing_slash_does_not_become_the_name() {
        assert_eq!(repo_name("/work/ork/"), "ork");
    }

    #[test]
    fn a_path_with_no_segment_names_itself() {
        assert_eq!(repo_name("/"), "/");
    }

    // — the instant —

    #[test]
    fn the_epoch_is_the_epoch() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00Z");
    }

    #[test]
    fn a_known_instant_converts() {
        assert_eq!(iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn a_leap_day_converts() {
        assert_eq!(iso8601(1_709_208_000), "2024-02-29T12:00:00Z");
    }

    // — the shape on disk and on the wire —

    #[test]
    fn the_document_serializes_the_way_it_is_specified() {
        assert_eq!(
            serde_json::to_string(&document(&[recent("/work/ork")])).unwrap(),
            r#"{"version":1,"repos":[{"path":"/work/ork","name":"ork","lastOpened":"2026-08-14T09:00:00Z"}]}"#
        );
    }

    #[test]
    fn what_was_written_reads_back() {
        let repos = vec![recent("/work/a"), recent("/work/b")];
        let text = serde_json::to_string(&document(&repos)).unwrap();
        assert_eq!(parse(&text), repos);
    }

    #[test]
    fn the_page_reads_the_missing_flag_alongside_the_entry() {
        let listed = flag(&[recent("/work/ork")], |_| false);
        assert_eq!(
            serde_json::to_string(&listed[0]).unwrap(),
            r#"{"path":"/work/ork","name":"ork","lastOpened":"2026-08-14T09:00:00Z","missing":true}"#
        );
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_empty_list() {
        assert_eq!(parse(""), Vec::new());
        assert_eq!(parse("not json"), Vec::new());
        assert_eq!(parse(r#"{"version":1}"#), Vec::new());
    }

    #[test]
    fn a_version_this_build_does_not_know_is_an_empty_list() {
        let text = r#"{"version":99,"repos":[{"path":"/work/ork","name":"ork","lastOpened":"x"}]}"#;
        assert_eq!(parse(text), Vec::new());
    }
}
