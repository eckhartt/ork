//! The Open Recent submenu as pure logic: what each item says, and the id that
//! carries the repo it opens. Building the bar, and rebuilding it after every
//! write to the list, stays in main.rs — which is what lets `cargo test` cover
//! the labels without an app.

use crate::recents::Recent;
use std::path::Path;

/// What an Open Recent item's id starts with. The rest of the id is the repo's
/// path, which is what the click opens: a native menu hands back an id and
/// nothing else, so the id has to be the whole message.
pub const RECENT_ID: &str = "ork-open-recent:";

/// The same, for the submenu that spawns a workspace instead of replacing the
/// repo in this window (decision `01M11DYFC3`, rule 5).
///
/// A second prefix rather than a modifier, because a native menu event carries
/// an id and nothing else: there is no Cmd-click to read. The two prefixes are
/// disjoint — `ork-open-recent-new:` does not start with `ork-open-recent:`,
/// the separator being `-` rather than `:` — so an id means exactly one of
/// them.
pub const RECENT_NEW_WINDOW_ID: &str = "ork-open-recent-new:";

pub fn recent_id(path: &str) -> String {
    format!("{RECENT_ID}{path}")
}

pub fn recent_new_window_id(path: &str) -> String {
    format!("{RECENT_NEW_WINDOW_ID}{path}")
}

/// The repo an id names, or None for every other item on the bar.
pub fn recent_path(id: &str) -> Option<&str> {
    id.strip_prefix(RECENT_ID)
}

/// The repo an id names for the new-window submenu, or None for everything
/// else — the replacing submenu's ids included.
pub fn recent_new_window_path(id: &str) -> Option<&str> {
    id.strip_prefix(RECENT_NEW_WINDOW_ID)
}

/// One entry of the submenu.
#[derive(Debug, PartialEq)]
pub struct RecentItem {
    pub id: String,
    pub label: String,
}

/// The submenu's entries, in the order the list is in — newest first, because
/// that is the order `upsert` keeps.
///
/// A native menu item is one line: there is no dimmed path under the name the
/// welcome page can afford, so the label is the name and the name alone until
/// that stops being enough. Two repos called the same thing would be two
/// identical lines, so a repeated name takes the directory holding it, and a
/// name that repeats even then falls back to the whole path — which is unique,
/// the list being keyed on it.
pub fn recent_items(repos: &[Recent]) -> Vec<RecentItem> {
    items(repos, recent_id)
}

/// The same entries, labelled the same, carrying the ids that spawn a
/// workspace rather than replace this window's repo.
pub fn recent_new_window_items(repos: &[Recent]) -> Vec<RecentItem> {
    items(repos, recent_new_window_id)
}

fn items(repos: &[Recent], id_of: impl Fn(&str) -> String) -> Vec<RecentItem> {
    let names: Vec<&str> = repos.iter().map(|repo| repo.name.as_str()).collect();
    let qualified: Vec<String> = repos.iter().map(qualify).collect();
    repos
        .iter()
        .enumerate()
        .map(|(index, repo)| RecentItem {
            id: id_of(&repo.path),
            label: if !repeats(&names, index) {
                repo.name.clone()
            } else if !repeats(&qualified, index) {
                qualified[index].clone()
            } else {
                repo.path.clone()
            },
        })
        .collect()
}

/// Whether the entry at `index` shares its label with any other.
fn repeats<T: PartialEq>(labels: &[T], index: usize) -> bool {
    labels.iter().enumerate().any(|(other, label)| other != index && *label == labels[index])
}

/// The name with the directory holding it — what one repo called `ork` says
/// when there are two.
fn qualify(repo: &Recent) -> String {
    match parent_name(&repo.path) {
        Some(parent) => format!("{} — {parent}", repo.name),
        None => repo.name.clone(),
    }
}

/// The last segment of the path's parent, or the parent itself when it has
/// none — `/ork` is held by `/`, and saying so is better than saying nothing.
fn parent_name(path: &str) -> Option<String> {
    let parent = Path::new(path).parent()?;
    if let Some(name) = parent.file_name() {
        return Some(name.to_string_lossy().into_owned());
    }
    let whole = parent.display().to_string();
    (!whole.is_empty()).then_some(whole)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recents::repo_name;

    fn recent(path: &str) -> Recent {
        Recent {
            path: path.into(),
            name: repo_name(path),
            last_opened: "2026-08-14T09:00:00Z".into(),
        }
    }

    fn labels(paths: &[&str]) -> Vec<String> {
        let repos: Vec<Recent> = paths.iter().map(|path| recent(path)).collect();
        recent_items(&repos).into_iter().map(|item| item.label).collect()
    }

    // — what the items say —

    #[test]
    fn a_name_that_stands_alone_is_the_whole_label() {
        assert_eq!(labels(&["/work/ork", "/work/other"]), ["ork", "other"]);
    }

    #[test]
    fn the_list_order_is_the_menu_order() {
        let repos = vec![recent("/work/newest"), recent("/work/older")];
        let items = recent_items(&repos);
        assert_eq!(items[0].label, "newest");
        assert_eq!(items[1].label, "older");
    }

    #[test]
    fn a_repeated_name_takes_the_directory_holding_it() {
        assert_eq!(
            labels(&["/work/ork", "/spike/ork", "/work/other"]),
            ["ork — work", "ork — spike", "other"]
        );
    }

    #[test]
    fn only_the_repeated_names_are_qualified() {
        let listed = labels(&["/a/ork", "/b/ork", "/c/alone"]);
        assert_eq!(listed[2], "alone", "a name nothing else uses is left alone: {listed:?}");
    }

    #[test]
    fn a_name_that_repeats_even_qualified_falls_back_to_the_path() {
        // Same name, same parent name, different paths: the path is the only
        // thing left that tells them apart.
        assert_eq!(labels(&["/one/work/ork", "/two/work/ork"]), ["/one/work/ork", "/two/work/ork"]);
    }

    #[test]
    fn a_repo_at_the_root_names_the_root_as_its_directory() {
        assert_eq!(labels(&["/ork", "/work/ork"]), ["ork — /", "ork — work"]);
    }

    #[test]
    fn an_empty_list_has_no_items() {
        assert_eq!(recent_items(&[]), Vec::new());
    }

    // — what a click carries —

    #[test]
    fn the_id_carries_the_path_the_click_opens() {
        let items = recent_items(&[recent("/work/ork")]);
        assert_eq!(recent_path(&items[0].id), Some("/work/ork"));
    }

    #[test]
    fn a_path_with_a_colon_in_it_survives_the_round_trip() {
        assert_eq!(recent_path(&recent_id("/work/a:b/ork")), Some("/work/a:b/ork"));
    }

    #[test]
    fn every_other_menu_item_names_no_repo() {
        assert_eq!(recent_path("ork-quit"), None);
        assert_eq!(recent_path("ork-open-repo"), None);
    }

    // — replace versus spawn —

    #[test]
    fn the_new_window_submenu_says_the_same_things() {
        let repos = vec![recent("/work/ork"), recent("/spike/ork")];
        let replacing: Vec<String> =
            recent_items(&repos).into_iter().map(|item| item.label).collect();
        let spawning: Vec<String> =
            recent_new_window_items(&repos).into_iter().map(|item| item.label).collect();
        assert_eq!(replacing, spawning, "one list, two verbs — the labels are the list");
    }

    #[test]
    fn a_new_window_id_carries_the_path_the_click_opens() {
        let items = recent_new_window_items(&[recent("/work/ork")]);
        assert_eq!(recent_new_window_path(&items[0].id), Some("/work/ork"));
    }

    #[test]
    fn the_two_submenus_never_answer_for_each_other() {
        // The prefixes overlap as text, which is exactly why this is pinned:
        // a replacing click that read as a spawn would open a second window
        // every time somebody used Open Recent.
        let replacing = recent_id("/work/ork");
        let spawning = recent_new_window_id("/work/ork");
        assert_eq!(recent_new_window_path(&replacing), None);
        assert_eq!(recent_path(&spawning), None);
        assert_eq!(recent_path(&replacing), Some("/work/ork"));
        assert_eq!(recent_new_window_path(&spawning), Some("/work/ork"));
    }

    #[test]
    fn the_new_window_item_names_no_repo_for_the_rest_of_the_bar() {
        assert_eq!(recent_new_window_path("ork-open-repo-new"), None);
        assert_eq!(recent_new_window_path("ork-quit"), None);
    }
}
