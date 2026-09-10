//! The ork home directory: `~/.ork`, where the app puts a copy of the CLI and
//! daemon it ships with, and where the `ork` on PATH resolves to.
//!
//! The problem this exists for: the chassis used to link `<bin dir>/ork`
//! straight into its own bundle and spawn the daemon from that same bundle,
//! with nothing remembering which bundle did the linking. Two copies of the
//! app on one machine — a dev bundle and `/Applications/ork.app` — handed out
//! a CLI from one and a daemon from the other (decision `01M1WGV04P`).
//!
//! So every build gets a directory of its own, `current` names the one the
//! last launch installed, and both the shim on PATH and the daemon spawn go
//! through `current`. The path derivation, the version-directory naming and
//! the prune are pure and `cargo test`-covered here; the copying, symlinking
//! and chmod are the IO half at the bottom, driven from main.rs.

use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The shim, verbatim. It is the only thing that goes on PATH, and it resolves
/// everything at run time: whichever build `current` names is the one it runs,
/// so replacing the app never dangles it.
///
/// It also resolves the runtime, in the order the runtime ruling
/// (`01M21P31YA`) fixed — `ORK_BUN`, PATH, the user's own install, the package
/// managers — and says so itself when nothing answers. It has to: a machine
/// with no Bun on it never reaches the JavaScript preflight inside `ork.mjs`,
/// so without this the whole prerequisite reads as `ork: not found` or a
/// silent exec failure.
///
/// A raw string on purpose — `scripts/smoke-resources.mjs` lifts this text out
/// of this file and runs it, which is what keeps the shim it smokes and the
/// shim the chassis writes the same shim.
pub const SHIM: &str = r#"#!/bin/sh
if [ -n "${ORK_NODE:-}" ]; then
  echo "ork: ORK_NODE=$ORK_NODE is ignored - ork runs on Bun now. set ORK_BUN instead, and unset ORK_NODE." >&2
fi
ork_bun="${ORK_BUN:-}"
if [ -z "$ork_bun" ]; then
  for candidate in bun "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun /usr/bin/bun; do
    if command -v "$candidate" >/dev/null 2>&1; then
      ork_bun="$candidate"
      break
    fi
  done
fi
if [ -z "$ork_bun" ] || ! command -v "$ork_bun" >/dev/null 2>&1; then
  echo "ork runs on Bun 1.4.2 or newer, and could not find it on this machine." >&2
  echo "install Bun from https://bun.sh, or set ORK_BUN to the bun binary to use." >&2
  exit 1
fi
exec "$ork_bun" "${ORK_HOME:-$HOME/.ork}/current/cli/ork.mjs" "$@"
"#;

/// The build manifest beside each version's artifacts, written by
/// `scripts/build-manifest.mjs` and copied in with them.
pub const BUILD_FILE: &str = "ork-build.json";

/// What an artifact that could not find its manifest calls itself. It is
/// refused at the daemon's handshake exactly like the literal `dev` the old
/// environment stamp fell back to — an artifact with no build ID is not one
/// anything may work with.
pub const UNKNOWN_BUILD: &str = "unknown";

/// One build, said once: a UUID minted at build time, the source revision it
/// came from, a digest of the source content, and a readable label.
///
/// The chassis compares `id` and shows `label`, and never the other way
/// around. It is the same document `@ork/core`'s `BuildManifest` parses and
/// the same one the CLI, the daemon and the webview carry — deserialized
/// permissively (`default`) so a manifest gaining a field is not a chassis
/// that refuses to start.
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildManifest {
    pub id: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub digest: String,
    #[serde(default)]
    pub built_at: String,
    #[serde(default)]
    pub label: String,
}

impl BuildManifest {
    /// What the reader is shown: the label where there is one, the ID where
    /// there is not.
    pub fn shown(&self) -> &str {
        if self.label.is_empty() {
            &self.id
        } else {
            &self.label
        }
    }
}

/// What a version directory is made of. `vendor` is the CLI's diagram-design
/// skill files, which it resolves as `../vendor/` relative to itself; `host`
/// is the native service host, which resolves the daemon as `../daemon/`
/// relative to itself for the same reason. Everything a build ships travels
/// together, so a host and the daemon it launches are always one build.
const PARTS: [&str; 4] = ["cli", "daemon", "host", "vendor"];

/// How many versions survive a launch: the one `current` names and the one
/// before it. Two, because a daemon spawned by the previous launch is still
/// running from its directory — its script is loaded, but its `vendor/` files
/// are read on demand.
const KEEP: usize = 2;

/// `ORK_HOME` wins; otherwise `~/.ork`. `None` only when there is no home
/// directory to derive from at all, which is a machine the app cannot install
/// on and must simply run from its bundle.
pub fn home_dir(env_override: Option<String>, user_home: Option<PathBuf>) -> Option<PathBuf> {
    match env_override.filter(|path| !path.is_empty()) {
        Some(path) => Some(PathBuf::from(path)),
        None => user_home.map(|home| home.join(".ork")),
    }
}

pub fn versions_dir(home: &Path) -> PathBuf {
    home.join("versions")
}

pub fn version_dir(home: &Path, build: &str) -> PathBuf {
    versions_dir(home).join(safe_build(build))
}

/// The pointer both the shim and the daemon spawn go through.
pub fn current_link(home: &Path) -> PathBuf {
    home.join("current")
}

pub fn bin_dir(home: &Path) -> PathBuf {
    home.join("bin")
}

/// The one stable path. Whatever ends up on PATH points here, never into a
/// bundle.
pub fn shim_path(home: &Path) -> PathBuf {
    bin_dir(home).join("ork")
}

/// The daemon's entry, resolved through `current`.
///
/// Nothing in the chassis spawns it any more — the native service host derives
/// it from its own artifact set and launches it under the home lock. This
/// names the file the install has to land, which is what `populate` is checked
/// against.
#[cfg_attr(not(test), allow(dead_code))]
pub fn daemon_main(home: &Path) -> PathBuf {
    current_link(home).join("daemon/main.mjs")
}

/// The packaged CLI's entry, resolved through `current` like everything else a
/// build installs.
///
/// The chassis runs it for the two things it asks of the service: the UI
/// credentials, over the private socket in credentials mode, and `ork init`.
/// Both go through the entry the shim runs, so a window and a terminal are
/// always the same CLI of the same build.
pub fn cli_main(home: &Path) -> PathBuf {
    current_link(home).join("cli/ork.mjs")
}

/// The native service host's name, as cargo builds it and the bundler copies
/// it. Kept in step with `SERVICE_HOST_BIN` in `packages/core/src/host.ts`.
pub const SERVICE_HOST_BIN: &str = "ork-service-host";

/// The native service host, resolved through `current` like everything else a
/// build installs.
///
/// Note what this is *not*: a lookup on PATH. The CLI and the chassis find the
/// host through their own build's artifact manifest, inside the artifact set
/// that manifest identifies, so a host and its caller always share one build ID
/// (specification `01M21RJYQP`, decision 2). This path exists because
/// `versions/<build id>/host/` is where `populate` puts it.
pub fn service_host(home: &Path) -> PathBuf {
    current_link(home).join("host").join(SERVICE_HOST_BIN)
}

/// The version directory is named by the build ID.
///
/// A build ID is a UUID, so this is very nearly the identity function — which
/// is the point: the directory name is only ever an identifier, and the
/// readable form of a build (its revision and time) lives in the manifest
/// inside it, which is what `ork version` and the app menu report. The mapping
/// stays because the name is derived from a value read off a file: anything
/// that is not a plain identifier becomes one here rather than becoming a
/// path.
pub fn safe_build(build: &str) -> String {
    let mapped: String = build
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '@' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    // Separators are gone, so the one path a stamp could still name is `..`
    // itself; a leading dot would also hide the directory from the prune,
    // which skips the `.tmp-` directories a populate in flight is building in.
    let safe = mapped.trim_start_matches('.');
    if safe.is_empty() {
        UNKNOWN_BUILD.to_string()
    } else {
        safe.to_string()
    }
}

/// The disabled menu item under `ork`: the build the running chassis came
/// from, in the same words `ork version` prints, so a bug report can quote it.
pub fn menu_label(build: &str) -> String {
    format!("ork {build}")
}

/// Which version directories to remove, given what is there and which one
/// `current` names. Newest-first by modification time; the current one is kept
/// wherever it sorts, because it is in use by definition.
pub fn prune(versions: &[(String, SystemTime)], current: &str) -> Vec<String> {
    let mut rest: Vec<&(String, SystemTime)> =
        versions.iter().filter(|(name, _)| name != current).collect();
    // Newest first, name as the tiebreak so equal timestamps are not decided
    // by whatever order the directory happened to be read in.
    rest.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let keeps_besides_current = KEEP.saturating_sub(1);
    let mut doomed: Vec<String> =
        rest.into_iter().skip(keeps_besides_current).map(|(name, _)| name.clone()).collect();
    doomed.sort();
    doomed
}

// ── the IO half ───────────────────────────────────────────────────────
//
// Unix only, like the rest of the chassis. The Windows shape (an `ork.cmd`
// shim and a junction for `current`) is the same layout and is not built here.

/// Install `build`'s artifacts under `versions/`, if they are not there
/// already, and answer where they live.
///
/// Copied into a temp directory beside the destination and renamed into place,
/// so a version directory is either absent or complete — never a half-copy a
/// daemon could be spawned from. Copied rather than linked because the bundle
/// is the thing that moves: a link into `/Applications/ork.app` dangles the
/// moment the app is replaced, which is the failure this whole layout is for.
pub fn populate(home: &Path, resources: &Path, build: &str) -> io::Result<PathBuf> {
    let dest = version_dir(home, build);
    if dest.exists() {
        return Ok(dest); // this build is already installed: a relaunch is a no-op
    }
    let versions = versions_dir(home);
    std::fs::create_dir_all(&versions)?;
    let temp = versions.join(format!(".tmp-{}-{}", safe_build(build), std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    std::fs::create_dir_all(&temp)?;

    let copied = (|| -> io::Result<()> {
        for part in PARTS {
            let from = resources.join(part);
            if from.is_dir() {
                copy_tree(&from, &temp.join(part))?;
            }
        }
        // The manifest is copied, not re-written: the document the artifacts
        // were built with is the one that has to travel with them, and a
        // chassis re-serializing it is a second place for it to be wrong.
        std::fs::copy(resources.join(BUILD_FILE), temp.join(BUILD_FILE)).map(|_| ())
    })();
    if let Err(err) = copied {
        let _ = std::fs::remove_dir_all(&temp);
        return Err(err);
    }

    match std::fs::rename(&temp, &dest) {
        Ok(()) => Ok(dest),
        // Another copy of the app won the race and installed the same build.
        // Its directory is as complete as ours would have been.
        Err(_) if dest.exists() => {
            let _ = std::fs::remove_dir_all(&temp);
            Ok(dest)
        }
        Err(err) => {
            let _ = std::fs::remove_dir_all(&temp);
            Err(err)
        }
    }
}

/// Point `current` at `build`. A symlink written beside the pointer and
/// renamed over it, so a reader never sees the moment with no pointer at all.
/// The target is relative, which keeps the whole home directory movable.
pub fn repoint_current(home: &Path, build: &str) -> io::Result<()> {
    let link = current_link(home);
    let temp = home.join(".current.tmp");
    let _ = std::fs::remove_file(&temp);
    std::os::unix::fs::symlink(Path::new("versions").join(safe_build(build)), &temp)?;
    match std::fs::rename(&temp, &link) {
        Ok(()) => Ok(()),
        Err(err) => {
            let _ = std::fs::remove_file(&temp);
            Err(err)
        }
    }
}

/// Remove every version but the current one and the one before it. Failures
/// are the caller's to ignore: a version that would not delete costs disk and
/// nothing else.
pub fn prune_versions(home: &Path, build: &str) -> io::Result<()> {
    let versions = versions_dir(home);
    let mut found: Vec<(String, SystemTime)> = Vec::new();
    for entry in std::fs::read_dir(&versions)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        // Skip the temp directories a populate in flight is building in.
        if name.starts_with('.') || !entry.path().is_dir() {
            continue;
        }
        let stamped = entry.metadata().and_then(|meta| meta.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        found.push((name, stamped));
    }
    for name in prune(&found, &safe_build(build)) {
        let _ = std::fs::remove_dir_all(versions.join(name));
    }
    Ok(())
}

/// Write the shim and make it executable, answering where it went. Rewritten
/// on every install: the text is ours, and a shim from an older app is not
/// something to keep.
pub fn write_shim(home: &Path) -> io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let path = shim_path(home);
    std::fs::create_dir_all(bin_dir(home))?;
    std::fs::write(&path, SHIM)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
    Ok(path)
}

/// The build manifest written beside a set of artifacts, or `None` where there
/// is none — an unbundled tree that has never been built, or a bundle from
/// before the manifest existed.
pub fn read_manifest(dir: &Path) -> Option<BuildManifest> {
    parse_manifest(&std::fs::read_to_string(dir.join(BUILD_FILE)).ok()?)
}

/// The manifest as text, so the parse can be tested without a filesystem. A
/// document with no `id` is not a manifest, and neither is one with an empty
/// one: those are the two ways a build ID could be silently blank.
pub fn parse_manifest(text: &str) -> Option<BuildManifest> {
    let manifest: BuildManifest = serde_json::from_str(text).ok()?;
    (!manifest.id.is_empty()).then_some(manifest)
}



fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    // — where things are —

    #[test]
    fn ork_home_overrides_the_default() {
        let home = home_dir(Some("/elsewhere/ork".into()), Some("/Users/nick".into()));
        assert_eq!(home, Some(PathBuf::from("/elsewhere/ork")));
    }

    #[test]
    fn an_empty_override_is_not_an_override() {
        let home = home_dir(Some(String::new()), Some("/Users/nick".into()));
        assert_eq!(home, Some(PathBuf::from("/Users/nick/.ork")));
    }

    #[test]
    fn without_a_home_directory_there_is_nowhere_to_install() {
        assert_eq!(home_dir(None, None), None);
    }

    #[test]
    fn the_shim_is_the_only_thing_that_goes_on_path() {
        let home = PathBuf::from("/Users/nick/.ork");
        assert_eq!(shim_path(&home), PathBuf::from("/Users/nick/.ork/bin/ork"));
    }

    #[test]
    fn the_daemon_resolves_through_current_not_through_a_version() {
        let home = PathBuf::from("/Users/nick/.ork");
        assert_eq!(daemon_main(&home), PathBuf::from("/Users/nick/.ork/current/daemon/main.mjs"));
        assert_eq!(cli_main(&home), PathBuf::from("/Users/nick/.ork/current/cli/ork.mjs"));
    }

    // — naming a version —

    #[test]
    fn a_build_stamps_colons_are_not_carried_into_a_directory_name() {
        assert_eq!(safe_build("9ecccf1@2026-09-06T12:00:00Z"), "9ecccf1@2026-09-06T12-00-00Z");
    }

    #[test]
    fn a_build_that_names_a_path_cannot_escape_the_versions_directory() {
        let home = PathBuf::from("/Users/nick/.ork");
        assert_eq!(
            version_dir(&home, "../../etc"),
            PathBuf::from("/Users/nick/.ork/versions/-..-etc"),
        );
        assert_eq!(safe_build(".."), UNKNOWN_BUILD, "the parent directory is not a version name");
        assert_eq!(safe_build(".hidden"), "hidden", "a version the prune cannot see is not one");
    }

    #[test]
    fn a_build_of_nothing_still_names_something() {
        assert_eq!(safe_build(""), UNKNOWN_BUILD);
    }

    #[test]
    fn the_menu_names_the_build_the_chassis_is_running() {
        assert_eq!(menu_label("9ecccf1@2026-09-06T12:00:00Z"), "ork 9ecccf1@2026-09-06T12:00:00Z");
        assert_eq!(menu_label(UNKNOWN_BUILD), "ork unknown");
    }

    // — the shim text —

    #[test]
    fn the_shim_runs_the_cli_current_names_and_honours_both_overrides() {
        assert!(SHIM.starts_with("#!/bin/sh\n"), "{SHIM}");
        assert!(
            SHIM.contains("${ORK_BUN:-}"),
            "the bun prerequisite is overridable: {SHIM}"
        );
        assert!(
            SHIM.contains("${ORK_HOME:-$HOME/.ork}/current/cli/ork.mjs"),
            "the shim must resolve through current, not a version: {SHIM}"
        );
        assert!(SHIM.contains(r#""$@""#), "arguments must survive quoting: {SHIM}");
    }

    #[test]
    fn the_shim_looks_for_bun_on_path_before_the_install_locations() {
        let path_probe = SHIM.find("for candidate in bun ").expect("PATH is probed: {SHIM}");
        let user_install = SHIM.find("$HOME/.bun/bin/bun").expect("the user's install is probed");
        let homebrew = SHIM.find("/opt/homebrew/bin/bun").expect("the package managers are probed");
        assert!(path_probe < user_install, "PATH comes first: {SHIM}");
        assert!(user_install < homebrew, "the user's own install comes next: {SHIM}");
    }

    #[test]
    fn the_shim_says_what_to_install_rather_than_execing_nothing() {
        assert!(SHIM.contains("Bun 1.4.2 or newer"), "the version needed: {SHIM}");
        assert!(SHIM.contains("https://bun.sh"), "where to get it: {SHIM}");
        assert!(SHIM.contains("exit 1"), "a missing runtime must fail, not exec: {SHIM}");
    }

    #[test]
    fn the_shim_answers_a_stale_node_override_by_name() {
        assert!(SHIM.contains("ORK_NODE"), "the old override is answered: {SHIM}");
        assert!(SHIM.contains("is ignored"), "and said to do nothing: {SHIM}");
        assert!(
            !SHIM.contains("${ORK_NODE:-node}"),
            "but it must not be read as a runtime any more: {SHIM}"
        );
    }

    // — the prune —

    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(secs)
    }

    #[test]
    fn the_current_version_and_the_one_before_it_are_kept() {
        let doomed = prune(
            &[("a".into(), at(1)), ("b".into(), at(2)), ("c".into(), at(3)), ("d".into(), at(4))],
            "d",
        );
        assert_eq!(doomed, vec!["a".to_string(), "b".to_string()], "c is the previous one");
    }

    #[test]
    fn a_current_that_is_not_the_newest_is_still_kept() {
        // Launching an older build makes it current; the newer one is then the
        // one kept beside it, not the one deleted.
        let doomed = prune(&[("old".into(), at(1)), ("new".into(), at(9))], "old");
        assert!(doomed.is_empty(), "{doomed:?}");
    }

    #[test]
    fn two_versions_are_never_pruned() {
        assert!(prune(&[("a".into(), at(1)), ("b".into(), at(2))], "b").is_empty());
    }

    #[test]
    fn a_current_that_is_not_installed_yet_still_leaves_the_newest_alone() {
        let doomed = prune(&[("a".into(), at(1)), ("b".into(), at(2))], "c");
        assert_eq!(doomed, vec!["a".to_string()]);
    }

    // — populate, against a real directory —

    /// A scratch directory of our own, removed on drop. Cheaper than a
    /// dev-dependency for the four tests below.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let stamp = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap();
            let dir = std::env::temp_dir().join(format!(
                "ork-home-test-{name}-{}-{}",
                std::process::id(),
                stamp.as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A stand-in for the app's bundled `resources/` directory.
    fn fake_resources(root: &Path, marker: &str) -> PathBuf {
        let resources = root.join(marker);
        std::fs::create_dir_all(resources.join("daemon")).unwrap();
        std::fs::create_dir_all(resources.join("cli")).unwrap();
        std::fs::create_dir_all(resources.join("vendor/diagram-design")).unwrap();
        std::fs::create_dir_all(resources.join("host")).unwrap();
        std::fs::write(resources.join("daemon/main.mjs"), marker).unwrap();
        std::fs::write(resources.join("cli/ork.mjs"), marker).unwrap();
        write_executable(&resources.join("host").join(SERVICE_HOST_BIN), marker);
        std::fs::write(resources.join("vendor/diagram-design/SKILL.md"), marker).unwrap();
        // Artifacts without their manifest are not a build: populate copies it
        // in with them, so the fixture has to have one.
        std::fs::write(resources.join(BUILD_FILE), manifest_json(marker)).unwrap();
        resources
    }

    /// A file that can be executed, which is what an installed host has to
    /// still be on the far side of the copy.
    fn write_executable(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The build ID beside a set of artifacts — the manifest's `id`, which is
    /// the only part of it the install layout uses.
    fn read_build(dir: &Path) -> Option<String> {
        read_manifest(dir).map(|manifest| manifest.id)
    }

    /// A manifest document naming `id`, the shape `scripts/build-manifest.mjs`
    /// writes.
    fn manifest_json(id: &str) -> String {
        format!(
            r#"{{"id":"{id}","revision":"9ecccf1","digest":"abc","builtAt":"2026-09-07T00:00:00Z","label":"9ecccf1@2026-09-07T00:00:00Z"}}"#
        )
    }

    #[test]
    fn a_fresh_home_gets_a_version_directory_and_a_current_pointer() {
        let scratch = Scratch::new("fresh");
        let home = scratch.path().join("home");
        let resources = fake_resources(scratch.path(), "one");
        // The build populate is told about is the one the fixture's manifest
        // names: the two disagreeing is a bundler bug, not a case to support.
        let build = "one";

        let dir = populate(&home, &resources, build).unwrap();
        repoint_current(&home, build).unwrap();

        assert_eq!(dir, version_dir(&home, build));
        assert_eq!(std::fs::read_to_string(dir.join("daemon/main.mjs")).unwrap(), "one");
        // The vendored skill files ride along: the CLI reads them as ../vendor.
        assert_eq!(
            std::fs::read_to_string(dir.join("vendor/diagram-design/SKILL.md")).unwrap(),
            "one"
        );
        // And so does the native service host, still executable — the CLI
        // resolves it through this build's own artifact set, so an install that
        // dropped it is an install that cannot start the service at all.
        {
            use std::os::unix::fs::PermissionsExt;
            let host = dir.join("host").join(SERVICE_HOST_BIN);
            assert_eq!(std::fs::read_to_string(&host).unwrap(), "one");
            assert_ne!(std::fs::metadata(&host).unwrap().permissions().mode() & 0o111, 0);
            assert_eq!(service_host(&home), current_link(&home).join("host").join(SERVICE_HOST_BIN));
        }
        assert_eq!(
            read_build(&dir).as_deref(),
            Some(build),
            "the manifest is copied in beside them"
        );
        assert_eq!(
            read_manifest(&dir).unwrap().label,
            "9ecccf1@2026-09-07T00:00:00Z",
            "and it is the artifacts' own document, label and all"
        );
        assert_eq!(
            std::fs::read_to_string(daemon_main(&home)).unwrap(),
            "one",
            "current must resolve to the daemon that was just installed"
        );
        assert!(
            std::fs::read_link(current_link(&home)).unwrap().is_relative(),
            "a relative target keeps the home directory movable"
        );
    }

    #[test]
    fn relaunching_the_same_build_changes_nothing() {
        let scratch = Scratch::new("same");
        let home = scratch.path().join("home");
        let resources = fake_resources(scratch.path(), "one");
        // The build populate is told about is the one the fixture's manifest
        // names: the two disagreeing is a bundler bug, not a case to support.
        let build = "one";
        let dir = populate(&home, &resources, build).unwrap();
        // Something a second copy must not clobber: the version is complete,
        // so it is not rebuilt.
        std::fs::write(dir.join("marker"), "kept").unwrap();

        assert_eq!(populate(&home, &resources, build).unwrap(), dir);
        assert_eq!(std::fs::read_to_string(dir.join("marker")).unwrap(), "kept");
        assert_eq!(
            std::fs::read_dir(versions_dir(&home)).unwrap().count(),
            1,
            "no second directory, and no temp left behind"
        );
    }

    #[test]
    fn a_different_build_is_added_beside_it_and_current_moves() {
        let scratch = Scratch::new("moved");
        let home = scratch.path().join("home");
        let old_build = "aaa111@2026-09-07T00:00:00Z";
        let new_build = "bbb222@2026-09-08T00:00:00Z";
        populate(&home, &fake_resources(scratch.path(), "one"), old_build).unwrap();
        repoint_current(&home, old_build).unwrap();

        populate(&home, &fake_resources(scratch.path(), "two"), new_build).unwrap();
        repoint_current(&home, new_build).unwrap();

        assert!(version_dir(&home, old_build).is_dir(), "the previous build stays installed");
        assert_eq!(
            std::fs::read_to_string(daemon_main(&home)).unwrap(),
            "two",
            "current names the build that launched last"
        );
    }

    #[test]
    fn a_launch_prunes_every_version_but_two() {
        let scratch = Scratch::new("prune");
        let home = scratch.path().join("home");
        let resources = fake_resources(scratch.path(), "one");
        let builds = ["a@1", "b@2", "c@3", "d@4"];
        for build in builds {
            populate(&home, &resources, build).unwrap();
            // Distinct mtimes: the prune orders by them, and four populates
            // inside one filesystem timestamp tick would otherwise tie.
            let stamp = filetime_ish(&version_dir(&home, build));
            assert!(stamp.is_some());
        }
        repoint_current(&home, "d@4").unwrap();
        prune_versions(&home, "d@4").unwrap();

        let left: Vec<String> = std::fs::read_dir(versions_dir(&home))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(left.len(), KEEP, "kept {left:?}");
        assert!(left.contains(&safe_build("d@4")), "the current build survives: {left:?}");
        assert!(
            std::fs::read_to_string(daemon_main(&home)).is_ok(),
            "the pruned home still resolves through current"
        );
    }

    /// Touch, so the four populates in the prune test do not share one mtime.
    fn filetime_ish(dir: &Path) -> Option<SystemTime> {
        std::thread::sleep(Duration::from_millis(10));
        std::fs::write(dir.join(".touch"), "x").ok()?;
        std::fs::metadata(dir).ok()?.modified().ok()
    }

    #[test]
    fn the_shim_lands_executable_at_the_stable_path() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("shim");
        let home = scratch.path().join("home");
        let path = write_shim(&home).unwrap();
        assert_eq!(path, shim_path(&home));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), SHIM);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o111,
            0o111,
            "a shim the kernel will not run is not on anyone's PATH"
        );
    }

    #[test]
    fn a_tree_with_no_manifest_reports_no_build() {
        let scratch = Scratch::new("nostamp");
        assert_eq!(read_build(scratch.path()), None);
        std::fs::write(scratch.path().join(BUILD_FILE), "  \n").unwrap();
        assert_eq!(read_build(scratch.path()), None, "an empty file is not a manifest");
        std::fs::write(scratch.path().join(BUILD_FILE), r#"{"id":""}"#).unwrap();
        assert_eq!(read_build(scratch.path()), None, "a blank id is not a build");
        std::fs::write(scratch.path().join(BUILD_FILE), r#"{"revision":"abc"}"#).unwrap();
        assert_eq!(read_build(scratch.path()), None, "a manifest with no id names no build");
    }

    #[test]
    fn a_manifest_is_read_whole_and_shown_by_its_label() {
        let manifest = parse_manifest(&manifest_json("b8e1")).unwrap();
        assert_eq!(manifest.id, "b8e1");
        assert_eq!(manifest.revision, "9ecccf1");
        assert_eq!(manifest.built_at, "2026-09-07T00:00:00Z", "camelCase, as the JS writes it");
        assert_eq!(manifest.shown(), "9ecccf1@2026-09-07T00:00:00Z");
    }

    #[test]
    fn a_manifest_gaining_a_field_still_loads() {
        // Forward compatibility is not a nicety here: a chassis that refused
        // an unfamiliar manifest would refuse to start against its own newer
        // artifacts, which is the opposite of the recovery this exists for.
        let manifest =
            parse_manifest(r#"{"id":"x","revision":"r","label":"l","digest":"d","builtAt":"t","future":1}"#)
                .unwrap();
        assert_eq!(manifest.id, "x");
        // And a manifest missing everything but its id is still an identity.
        let bare = parse_manifest(r#"{"id":"only"}"#).unwrap();
        assert_eq!(bare.id, "only");
        assert_eq!(bare.shown(), "only", "with nothing to show, the id is what is shown");
    }

    #[test]
    fn the_version_directory_is_named_by_the_build_id() {
        // A build ID is a UUID, so the mapping is the identity function on
        // every real one; it exists for what a *file* might contain.
        let home = PathBuf::from("/Users/nick/.ork");
        let uuid = "0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41";
        assert_eq!(safe_build(uuid), uuid);
        assert_eq!(version_dir(&home, uuid), home.join("versions").join(uuid));
    }
}
