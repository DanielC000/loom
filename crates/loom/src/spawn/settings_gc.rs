//! The boot sweep of a session's secret files under the settings directory. TS: `sweepOrphanedSettingsDirSecrets` (mcp-config-gc.ts:56-68).
//! The last backstop for a hard daemon crash, which skips every other removal site. Both file kinds are written fresh at a session's next spawn
//! and never read across a respawn, so no resumability is consulted (ed0757d6): a file goes unless its session is live or starting.
//! @decision 58cf9cb0 — a name that can be read two ways keeps its file when EITHER reading names a live session; see the record.

use std::path::Path;

/// A name this sweep owns, as the session ids it could belong to. The longer suffix is read first (a50b8afd): `<id>.mcp-config.json` is the
/// mcp-config file of `<id>`, but it is also `<id>.mcp-config` plus `.json`, the settings file of a session whose id contains a dot. An id may
/// hold dots (`bare_arg`), so both readings are candidates and the file is reaped only when none of them is live.
/// A Rust atomic-write temp (`<file>.<pid>.<n>.loom.tmp`) and the TS temp suffix (`<file>.tmp`, left in a home the TS daemon used) read as the
/// file they stand for. `None`: not one of ours, so it is never touched.
fn candidate_session_ids(name: &str) -> Option<Vec<&str>> {
    let file = strip_loom_tmp(name).or_else(|| name.strip_suffix(".tmp")).unwrap_or(name);
    let id = file.strip_suffix(".json")?;
    Some(match id.strip_suffix(".mcp-config") {
        Some(mcp_config_id) => vec![mcp_config_id, id],
        None => vec![id],
    })
}

/// `<file>` of `<file>.<pid>.<n>.loom.tmp`, `None` when `name` is not shaped like that.
fn strip_loom_tmp(name: &str) -> Option<&str> {
    let rest = name.strip_suffix(".loom.tmp")?;
    let (rest, counter) = rest.rsplit_once('.')?;
    let (file, pid) = rest.rsplit_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(counter) && digits(pid)).then_some(file)
}

/// What a sweep found: the matching files it looked at, and the names it removed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SweepResult {
    pub scanned: usize,
    pub reaped: Vec<String>,
}

/// Removes every secret file under `settings_dir` whose session is not live or starting (`is_live_or_starting`, the database's `processState`;
/// an id with no row is not live, so its files go). Blocking: run it on the blocking pool. A missing directory is an empty sweep, and a file that
/// cannot be removed is left for the next boot. Nothing is logged with a path or content, but a failed removal logs its error kind (the
/// reference is silent), so a directory named `*.json` warns on every boot.
///
/// The caller's order matters, and none of it is checked here: run it (a) only after the home lock is held, (b) after stale-session recovery has
/// flipped the live and starting rows a crash left behind (TS: `recoverStaleSessions`, then this sweep inside `reconcileRunsOnBoot`,
/// service.ts:10980-11004), and (c) to completion before the listener starts and before any start or resume. (d) `is_live_or_starting` is the
/// database row live or starting OR'd with `SessionRegistry::is_live_or_starting`, never the registry alone: Rust has no production writer of
/// processState `starting` yet. The caller logs the reference's `[boot] settings-dir sweep: reaped N/M` line (service.ts:11002) from the result.
#[expect(clippy::disallowed_methods, reason = "blocking filesystem calls the caller runs on the blocking pool")]
pub fn sweep_orphaned_settings_dir_secrets(settings_dir: &Path, is_live_or_starting: &dyn Fn(&str) -> bool) -> SweepResult {
    let mut result = SweepResult::default();
    let Ok(entries) = std::fs::read_dir(settings_dir) else { return result };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else { continue };
        let Some(candidates) = candidate_session_ids(name) else { continue };
        result.scanned += 1;
        if candidates.iter().any(|id| is_live_or_starting(id)) {
            continue;
        }
        match std::fs::remove_file(entry.path()) {
            Ok(()) => result.reaped.push(name.to_owned()),
            Err(error) => tracing::warn!(kind = ?error.kind(), "a leftover session secret file could not be removed at boot"),
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::spawn::testing::Scratch;

    fn live<'a>(ids: &'a [&str]) -> impl Fn(&str) -> bool + 'a {
        move |id| ids.contains(&id)
    }

    fn left(scratch: &Scratch) -> BTreeSet<String> {
        std::fs::read_dir(scratch.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect()
    }

    fn set(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|n| (*n).to_owned()).collect()
    }

    #[test]
    fn a_name_reads_as_the_session_ids_it_could_belong_to() {
        let cases: [(&str, Option<Vec<&str>>); 15] = [
            (".json", Some(vec![""])),
            (".mcp-config.json", Some(vec!["", ".mcp-config"])),
            (".json.tmp", Some(vec![""])),
            ("s1.json", Some(vec!["s1"])),
            ("s1.mcp-config.json", Some(vec!["s1", "s1.mcp-config"])),
            ("v1.2.json", Some(vec!["v1.2"])),
            ("a.json.mcp-config.json", Some(vec!["a.json", "a.json.mcp-config"])),
            ("s1.json.tmp", Some(vec!["s1"])),
            ("s1.mcp-config.json.tmp", Some(vec!["s1", "s1.mcp-config"])),
            ("s1.json.4242.7.loom.tmp", Some(vec!["s1"])),
            ("s1.mcp-config.json.4242.7.loom.tmp", Some(vec!["s1", "s1.mcp-config"])),
            ("s1.json.pid.7.loom.tmp", None),
            ("s1.json.4242.loom.tmp", None),
            ("notes.txt", None),
            ("s1.json.bak", None),
        ];
        for (name, expected) in cases {
            assert_eq!(candidate_session_ids(name), expected, "{name}");
        }
    }

    #[test]
    fn an_orphaned_file_of_either_kind_is_reaped_and_a_live_sessions_file_is_not() {
        let scratch = Scratch::new("gc-live");
        for name in ["dead.json", "dead.mcp-config.json", "live.json", "live.mcp-config.json", "starting.json"] {
            scratch.file(name);
        }
        let result = sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&["live", "starting"]));
        assert_eq!(left(&scratch), set(&["live.json", "live.mcp-config.json", "starting.json"]));
        assert_eq!(result.scanned, 5);
        assert_eq!(result.reaped.iter().cloned().collect::<BTreeSet<_>>(), set(&["dead.json", "dead.mcp-config.json"]));
    }

    #[test]
    fn a_file_whose_session_has_no_row_is_reaped_too() {
        let scratch = Scratch::new("gc-norow");
        scratch.file("ghost.json");
        sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&[]));
        assert_eq!(left(&scratch), set(&[]));
    }

    #[test]
    fn the_mcp_config_of_a_live_session_is_not_read_as_the_settings_of_a_dead_one() {
        let scratch = Scratch::new("gc-longer-first");
        scratch.file("a.mcp-config.json");
        sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&["a"]));
        assert_eq!(left(&scratch), set(&["a.mcp-config.json"]), "session `a` is live, so its mcp-config stays");
    }

    #[test]
    fn a_dotted_session_id_keeps_its_settings_file_whichever_way_the_name_reads() {
        let scratch = Scratch::new("gc-dotted");
        scratch.file("a.mcp-config.json");
        sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&["a.mcp-config"]));
        assert_eq!(left(&scratch), set(&["a.mcp-config.json"]), "session `a.mcp-config` is live, so its settings file stays");
        sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&[]));
        assert_eq!(left(&scratch), set(&[]), "with neither reading live the file goes");
    }

    #[test]
    fn stale_atomic_write_temps_of_both_kinds_are_reaped_unless_their_session_is_live() {
        let scratch = Scratch::new("gc-tmp");
        for name in [
            "dead.json.4242.7.loom.tmp",
            "dead.mcp-config.json.4242.8.loom.tmp",
            "dead.json.tmp",
            "dead.mcp-config.json.tmp",
            "live.json.4242.9.loom.tmp",
        ] {
            scratch.file(name);
        }
        let result = sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&["live"]));
        assert_eq!(left(&scratch), set(&["live.json.4242.9.loom.tmp"]));
        assert_eq!(result.reaped.len(), 4);
    }

    #[test]
    fn a_file_that_is_not_ours_and_a_directory_are_left_alone() {
        let scratch = Scratch::new("gc-foreign");
        scratch.file("notes.txt");
        scratch.file("x.json.pid.7.loom.tmp");
        std::fs::create_dir(scratch.path().join("sub.json")).unwrap();
        let result = sweep_orphaned_settings_dir_secrets(scratch.path(), &live(&[]));
        assert_eq!(left(&scratch), set(&["notes.txt", "x.json.pid.7.loom.tmp", "sub.json"]));
        assert_eq!((result.scanned, result.reaped.len()), (1, 0), "the directory was looked at, and removing it failed");
    }

    #[test]
    fn a_missing_directory_is_an_empty_sweep() {
        let scratch = Scratch::new("gc-missing");
        let result = sweep_orphaned_settings_dir_secrets(&scratch.path().join("absent"), &live(&[]));
        assert_eq!(result, SweepResult::default());
    }
}
