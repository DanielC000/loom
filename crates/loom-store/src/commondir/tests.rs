use super::*;
use crate::events::recorded;
use crate::testing::{booted, mem};

/// A barrier the split variants wait at between their two halves, so every racer has done its check before any has written.
pub(crate) fn barrier(n: usize) -> std::sync::Arc<tokio::sync::Barrier> {
    std::sync::Arc::new(tokio::sync::Barrier::new(n))
}

pub(crate) fn walks(pairs: &[(&str, Result<&str, &str>)]) -> Walks {
    pairs.iter().map(|(path, walk)| (path.to_string(), walk.map(String::from).map_err(String::from))).collect()
}

fn project(conn: &Connection, id: &str, repo_path: &str, repos: &[(&str, &str)]) {
    let repos: Vec<Value> = repos.iter().map(|(key, path)| json!({"key": key, "path": path})).collect();
    conn.execute(
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at, repos) VALUES (?1, ?1, ?2, '/v', 't', ?3)",
        rusqlite::params![id, repo_path, serde_json::to_string(&repos).unwrap()],
    )
    .unwrap();
}

#[test]
fn the_literal_key_drops_trailing_separators_and_dot_segments_and_never_touches_the_filesystem() {
    let key = literal_repo_path_key("/never/exists/a");
    assert_eq!(literal_repo_path_key("/never/exists/a/"), key);
    assert_eq!(literal_repo_path_key("/never/exists/./b/../a"), key);
    assert_eq!(literal_repo_path_key("/never/exists/a//"), key);
    assert_ne!(literal_repo_path_key("/never/exists/ab"), key);
    assert_eq!(literal_repo_path_key("/never/exists/A") == key, cfg!(windows), "case folds only on Windows");
}

#[test]
fn a_pin_records_the_toplevel_and_owner_and_the_index_names_the_path() {
    let conn = mem();
    assert!(pin(&conn, "p", "primary", "/r", "bind", None, &walks(&[("/r", Ok("/top"))])).unwrap());
    let stored = get_pin(&conn, "/r").unwrap().unwrap();
    assert_eq!(
        (stored.toplevel.as_str(), stored.source.as_str(), stored.project_id.as_str(), stored.repo_key.as_str()),
        ("/top", "bind", "p", "primary")
    );
    assert_eq!(stored.pinned_at.len(), 24);
    assert_eq!(meta::get(&conn, &index_key("p", "primary")).unwrap().as_deref(), Some("/r"));
    let raw = meta::get(&conn, &pin_key("/r")).unwrap().unwrap();
    assert!(
        raw.starts_with(r#"{"toplevel":"/top","pinnedAt":""#) && raw.ends_with(r#""source":"bind","projectId":"p","repoKey":"primary"}"#),
        "{raw}"
    );
}

#[test]
fn an_unresolved_or_empty_path_pins_nothing_and_drops_its_index_row() {
    let conn = mem();
    meta::set(&conn, &index_key("p", "primary"), "/old").unwrap();
    for (path, w) in [("/r", walks(&[("/r", Err("no git"))])), ("/r", Walks::new()), ("", walks(&[("", Ok("/top"))]))] {
        assert!(!pin(&conn, "p", "primary", path, "bind", None, &w).unwrap());
        assert_eq!(get_pin(&conn, path).unwrap(), None);
        assert_eq!(meta::get(&conn, &index_key("p", "primary")).unwrap(), None);
        meta::set(&conn, &index_key("p", "primary"), "/old").unwrap();
    }
}

#[test]
fn a_foreign_pin_is_never_overwritten_but_the_index_row_is_still_written() {
    let conn = mem();
    pin(&conn, "a", "primary", "/r", "bind", None, &walks(&[("/r", Ok("/top"))])).unwrap();
    assert!(!pin(&conn, "b", "primary", "/r", "bind", None, &walks(&[("/r", Ok("/top"))])).unwrap());
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "a");
    assert_eq!(meta::get(&conn, &index_key("b", "primary")).unwrap().as_deref(), Some("/r"));
}

#[test]
fn a_conflict_needs_a_foreign_pin_whose_toplevel_the_live_walk_does_not_confirm() {
    let conn = mem();
    pin(&conn, "a", "primary", "/r", "bind", None, &walks(&[("/r", Ok("/top"))])).unwrap();
    let candidates = [("primary".to_string(), "/r".to_string())];
    assert_eq!(first_conflict(&conn, "a", &candidates, &walks(&[("/r", Ok("/elsewhere"))])).unwrap(), None, "the owner never conflicts");
    assert_eq!(
        first_conflict(&conn, "b", &candidates, &walks(&[("/r", Ok("/top"))])).unwrap(),
        None,
        "a confirmed shared toplevel is allowed"
    );
    let different = first_conflict(&conn, "b", &candidates, &walks(&[("/r", Ok("/elsewhere"))])).unwrap().unwrap();
    assert!(different.starts_with("cannot bind repoKey \"primary\" to /r: this path is already pinned to project a (repoKey \"primary\", toplevel /top), and a live walk from here resolves to a DIFFERENT toplevel (/elsewhere)"), "{different}");
    assert!(
        different.ends_with("delete or rebind project a away from this path first (restore it from the archive first if it is archived).")
    );
    let failed = first_conflict(&conn, "b", &candidates, &walks(&[("/r", Err("no .git"))])).unwrap().unwrap();
    assert!(failed.contains("a live walk from here failed to confirm it (no .git)"));
    assert!(first_conflict(&conn, "b", &candidates, &Walks::new()).unwrap().is_some(), "no walk supplied is a failed walk");
    assert_eq!(
        first_conflict(&conn, "b", &[("primary".into(), String::new())], &Walks::new()).unwrap(),
        None,
        "an empty path binds nothing"
    );
}

#[test]
fn the_owner_leaving_hands_the_pin_to_another_registered_holder_and_records_it() {
    let conn = mem();
    project(&conn, "a", "/r", &[]);
    project(&conn, "b", "/r", &[]);
    let w = walks(&[("/r", Ok("/top"))]);
    pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap();
    pin(&conn, "b", "primary", "/r", "bind", None, &w).unwrap();
    unpin_if_owned(&conn, "a", "primary", "/r", false).unwrap();
    let handed = get_pin(&conn, "/r").unwrap().unwrap();
    assert_eq!((handed.project_id.as_str(), handed.toplevel.as_str(), handed.source.as_str()), ("b", "/top", "bind"));
    assert_eq!(
        recorded(&conn)[0].1,
        json!({"event": "handoff", "repoPath": "/r", "toplevel": "/top", "from": {"projectId": "a", "repoKey": "primary"}, "to": {"projectId": "b", "repoKey": "primary"}})
    );
    unpin_if_owned(&conn, "a", "primary", "/r", false).unwrap();
    assert_eq!(recorded(&conn).len(), 1, "a project that no longer owns the pin releases nothing");
    meta::delete(&conn, &index_key("a", "primary")).unwrap();
    unpin_if_owned(&conn, "b", "primary", "/r", false).unwrap();
    assert_eq!(get_pin(&conn, "/r").unwrap(), None);
    assert_eq!(
        recorded(&conn)[1].1,
        json!({"event": "lost", "repoPath": "/r", "toplevel": "/top", "from": {"projectId": "b", "repoKey": "primary"}})
    );
}

#[test]
fn a_stale_index_row_is_never_a_handoff_target_and_is_deleted_on_sight() {
    let conn = mem();
    project(&conn, "a", "/r", &[]);
    project(&conn, "b", "/moved", &[]);
    let w = walks(&[("/r", Ok("/top"))]);
    pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap();
    meta::set(&conn, &index_key("b", "primary"), "/r").unwrap();
    meta::set(&conn, &index_key("ghost", "primary"), "/r").unwrap();
    unpin_if_owned(&conn, "a", "primary", "/r", false).unwrap();
    assert_eq!(get_pin(&conn, "/r").unwrap(), None, "no live holder, so the pin is lost");
    assert_eq!(meta::get(&conn, &index_key("b", "primary")).unwrap(), None);
    assert_eq!(meta::get(&conn, &index_key("ghost", "primary")).unwrap(), None);
}

#[test]
fn deleting_a_whole_project_skips_its_own_other_repos_as_handoff_targets() {
    let conn = mem();
    project(&conn, "a", "/r", &[("docs", "/r")]);
    let w = walks(&[("/r", Ok("/top"))]);
    pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap();
    pin(&conn, "a", "docs", "/r", "bind", None, &w).unwrap();
    unpin_if_owned(&conn, "a", "primary", "/r", true).unwrap();
    assert_eq!(get_pin(&conn, "/r").unwrap(), None);
    let conn = mem();
    project(&conn, "a", "/r", &[("docs", "/r")]);
    pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap();
    pin(&conn, "a", "docs", "/r", "bind", None, &w).unwrap();
    unpin_if_owned(&conn, "a", "primary", "/r", false).unwrap();
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().repo_key, "docs", "a sibling repo of the same project can take it over");
}

#[test]
fn repin_checks_conflict_then_walk_then_the_expected_toplevel_and_is_a_no_op_when_unchanged() {
    let conn = mem();
    project(&conn, "a", "/r", &[]);
    let w = |top: &str| walks(&[("/r", Ok(top))]);
    let Repin::Refused { kind, error } = repin(&conn, "a", "primary", "/r", "/top", &walks(&[("/r", Err("gone"))])).unwrap() else {
        panic!()
    };
    assert_eq!((kind, error.as_str()), (RepinRefusal::WalkFailed, "cannot re-pin repoKey \"primary\" at \"/r\": gone"));
    let Repin::Refused { kind, error } = repin(&conn, "a", "primary", "/r", "/top", &w("/live")).unwrap() else { panic!() };
    assert_eq!(kind, RepinRefusal::ExpectedMismatch);
    assert!(error.contains("the live toplevel right now is \"/live\"") && error.contains("expectedToplevel \"/top\""));
    assert_eq!(get_pin(&conn, "/r").unwrap(), None, "a refusal writes nothing");
    let done = repin(&conn, "a", "primary", "/r", "/top", &w("/top")).unwrap();
    assert_eq!(done, Repin::Pinned { changed: true, old_toplevel: None, new_toplevel: "/top".into(), also_affects: vec![] });
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().source, "human-repin");
    assert_eq!(recorded(&conn)[0].1["event"], "human-repin");
    let again = repin(&conn, "a", "primary", "/r", "/top", &w("/top")).unwrap();
    assert_eq!(
        again,
        Repin::Pinned { changed: false, old_toplevel: Some("/top".into()), new_toplevel: "/top".into(), also_affects: vec![] }
    );
    assert_eq!(recorded(&conn).len(), 1, "an unchanged re-pin records nothing");
}

#[test]
fn repin_discloses_every_other_live_holder_and_refuses_a_foreign_owner() {
    let conn = mem();
    project(&conn, "a", "/r", &[]);
    project(&conn, "b", "/r", &[]);
    meta::set(&conn, &index_key("b", "primary"), "/r").unwrap();
    let done = repin(&conn, "a", "primary", "/r", "/top", &walks(&[("/r", Ok("/top"))])).unwrap();
    let Repin::Pinned { also_affects, .. } = done else { panic!() };
    assert_eq!(also_affects, vec![PinHolder { project_id: "b".into(), repo_key: "primary".into() }]);
    let Repin::Refused { kind, error } = repin(&conn, "b", "primary", "/r", "/other", &walks(&[("/r", Ok("/other"))])).unwrap() else {
        panic!()
    };
    assert_eq!(kind, RepinRefusal::Conflict);
    assert!(error.contains("owned by a DIFFERENT project (a, repoKey \"primary\")") && error.contains("projectId=a"), "{error}");
}

#[test]
fn backfill_pins_only_unpinned_repos_of_live_and_archived_projects_and_reports_each() {
    let conn = mem();
    project(&conn, "live", "/l", &[("docs", "/d")]);
    project(&conn, "old", "/o", &[]);
    conn.execute("UPDATE projects SET archived_at = 't' WHERE id = 'old'", []).unwrap();
    project(&conn, "pinned", "/p", &[]);
    pin(&conn, "pinned", "primary", "/p", "bind", None, &walks(&[("/p", Ok("/ptop"))])).unwrap();
    meta::set(&conn, &index_key("live", "primary"), "/l").unwrap();
    let w = walks(&[("/l", Ok("/ltop")), ("/d", Ok("/dtop")), ("/o", Ok("/otop")), ("/p", Ok("/changed"))]);
    let done = backfill(&conn, &w).unwrap();
    let mut got: Vec<(String, String, bool)> = done.iter().map(|p| (p.project_id.clone(), p.repo_key.clone(), p.had_pin_before)).collect();
    got.sort();
    assert_eq!(
        got,
        vec![("live".into(), "docs".into(), false), ("live".into(), "primary".into(), true), ("old".into(), "primary".into(), false)]
    );
    assert_eq!(get_pin(&conn, "/p").unwrap().unwrap().toplevel, "/ptop", "an existing pin is left alone");
    assert_eq!(get_pin(&conn, "/o").unwrap().unwrap().source, "boot-backfill");
    let detail = &recorded(&conn)[0].1;
    assert_eq!((detail["count"].clone(), detail["rePinnedCount"].clone()), (json!(3), json!(1)));
    assert!(backfill(&conn, &w).unwrap().is_empty());
    assert_eq!(recorded(&conn).len(), 1, "nothing changed, so nothing is recorded");
}

#[test]
fn registered_paths_cover_live_reserved_and_archived_projects_once_each() {
    let conn = mem();
    project(&conn, "a", "/r", &[("docs", "/d"), ("again", "/r")]);
    project(&conn, "b", "/r", &[]);
    project(&conn, "vault", "", &[]);
    conn.execute("UPDATE projects SET archived_at = 't' WHERE id = 'b'", []).unwrap();
    let mut paths = registered_repo_paths(&conn).unwrap();
    paths.sort();
    assert_eq!(paths, vec!["/d".to_string(), "/r".to_string()]);
}

/// Two callers repinning one path to different toplevels: the second must see the first's pin.
#[tokio::test]
async fn concurrent_repins_of_one_path_have_exactly_one_winner() {
    let (store, _home) = booted("repin-race").await;
    store
        .call(|c| {
            (0..8).for_each(|i| project(c, &format!("p{i}"), "/r", &[]));
            Ok(())
        })
        .await
        .unwrap();
    let results = crate::testing::race(8, |i| {
        let (id, top) = (format!("p{i}"), format!("/top{i}"));
        store.commondir_repin(id, "primary".into(), "/r".into(), top.clone(), walks(&[("/r", Ok(&top))]))
    })
    .await;
    let winners = results.iter().filter(|r| matches!(r.as_ref().unwrap(), Repin::Pinned { changed: true, .. })).count();
    assert_eq!(winners, 1);
}

#[tokio::test]
async fn a_repin_split_into_check_then_write_lets_both_projects_in() {
    let (store, _home) = booted("repin-split").await;
    store
        .call(|c| {
            (0..8).for_each(|i| project(c, &format!("p{i}"), "/r", &[]));
            Ok(())
        })
        .await
        .unwrap();
    let store = &store;
    let gate = barrier(8);
    let results = crate::testing::race(8, |i| {
        let gate = gate.clone();
        async move {
            let (id, top) = (format!("p{i}"), format!("/top{i}"));
            let w = walks(&[("/r", Ok(&top))]);
            let w2 = w.clone();
            let candidates = [("primary".to_string(), "/r".to_string())];
            let clear = store.call({
                let id = id.clone();
                move |c| first_conflict(c, &id, &candidates, &w).map(|e| e.is_none())
            });
            let clear = clear.await.unwrap();
            gate.wait().await;
            store
                .call(move |c| if clear { pin(c, &id, "primary", "/r", "human-repin", Some(&top), &w2) } else { Ok(false) })
                .await
                .unwrap();
            clear
        }
    })
    .await;
    assert_eq!(
        results.iter().filter(|cleared| **cleared).count(),
        8,
        "every racer is cleared by the check, which is the lost update the one-closure repin prevents"
    );
}

#[test]
fn a_stored_value_that_does_not_parse_or_is_json_falsy_is_absent() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top"))]);
    let candidates = [("primary".to_string(), "/r".to_string())];
    for stored in ["not json", "null", "false", "0", "\"\""] {
        meta::set(&conn, &pin_key("/r"), stored).unwrap();
        assert_eq!(first_conflict(&conn, "a", &candidates, &w).unwrap(), None, "{stored}");
        assert!(pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap(), "{stored} is overwritten");
        assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "a");
    }
}

#[test]
fn a_partial_pin_whose_toplevel_the_live_walk_confirms_binds_but_is_never_overwritten() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top"))]);
    let candidates = [("primary".to_string(), "/r".to_string())];
    let stored = r#"{"toplevel":"/top"}"#;
    meta::set(&conn, &pin_key("/r"), stored).unwrap();
    assert_eq!(first_conflict(&conn, "a", &candidates, &w).unwrap(), None);
    assert!(!pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap(), "never overwritten");
    assert_eq!(meta::get(&conn, &pin_key("/r")).unwrap().as_deref(), Some(stored));
    assert_eq!(meta::get(&conn, &index_key("a", "primary")).unwrap().as_deref(), Some("/r"), "the index row is still written");
    assert!(backfill(&conn, &w).unwrap().is_empty());
}

#[test]
fn a_partial_pin_the_live_walk_does_not_confirm_or_with_no_toplevel_refuses_the_bind() {
    let conn = mem();
    let candidates = [("primary".to_string(), "/r".to_string())];
    meta::set(&conn, &pin_key("/r"), r#"{"toplevel":"/top"}"#).unwrap();
    let refusal = first_conflict(&conn, "a", &candidates, &walks(&[("/r", Ok("/elsewhere"))])).unwrap().unwrap();
    assert!(refusal.contains("already pinned to an unreadable owner") && refusal.contains("away from this path"), "{refusal}");
    for stored in [r#"{"projectId":"b","repoKey":"primary"}"#, r#"{"toplevel":5}"#, "[]", "7", "true", "\"x\""] {
        meta::set(&conn, &pin_key("/r"), stored).unwrap();
        let refusal = first_conflict(&conn, "a", &candidates, &walks(&[("/r", Ok("/top"))])).unwrap();
        assert!(refusal.is_some(), "{stored} names no toplevel to confirm: fail closed");
    }
}

#[test]
fn a_partial_pin_naming_the_caller_as_owner_is_owned_and_rewritten() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top"))]);
    let candidates = [("primary".to_string(), "/r".to_string())];
    meta::set(&conn, &pin_key("/r"), r#"{"projectId":"a","repoKey":"primary"}"#).unwrap();
    assert_eq!(first_conflict(&conn, "a", &candidates, &walks(&[("/r", Ok("/elsewhere"))])).unwrap(), None);
    assert!(pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap());
    let stored = get_pin(&conn, "/r").unwrap().unwrap();
    assert_eq!((stored.toplevel.as_str(), stored.source.as_str()), ("/top", "bind"));
    meta::set(&conn, &pin_key("/r"), r#"{"projectId":"a","repoKey":"docs"}"#).unwrap();
    assert!(!pin(&conn, "a", "primary", "/r", "bind", None, &w).unwrap(), "another repoKey of the same project is not the owner");
}

#[test]
fn a_partial_pin_the_leaving_project_owns_is_released_and_one_another_project_owns_is_not() {
    let conn = mem();
    project(&conn, "a", "/r", &[]);
    project(&conn, "b", "/r", &[]);
    meta::set(&conn, &index_key("b", "primary"), "/r").unwrap();
    meta::set(&conn, &pin_key("/r"), r#"{"projectId":"a","repoKey":"primary"}"#).unwrap();
    unpin_if_owned(&conn, "b", "primary", "/r", true).unwrap();
    assert_eq!(meta::get(&conn, &pin_key("/r")).unwrap().as_deref(), Some(r#"{"projectId":"a","repoKey":"primary"}"#), "not b's");
    assert!(recorded(&conn).is_empty());
    unpin_if_owned(&conn, "a", "primary", "/r", true).unwrap();
    assert_eq!(
        meta::get(&conn, &pin_key("/r")).unwrap().as_deref(),
        Some(r#"{"projectId":"b","repoKey":"primary"}"#),
        "handed to b, other fields kept as they were"
    );
    assert_eq!(
        recorded(&conn)[0].1,
        json!({"event": "handoff", "repoPath": "/r", "from": {"projectId": "a", "repoKey": "primary"}, "to": {"projectId": "b", "repoKey": "primary"}})
    );
    meta::set(&conn, &pin_key("/q"), r#"{"projectId":"a","repoKey":"primary","toplevel":"/qtop"}"#).unwrap();
    unpin_if_owned(&conn, "a", "primary", "/q", true).unwrap();
    assert_eq!(meta::get(&conn, &pin_key("/q")).unwrap(), None, "no other holder: lost");
    assert_eq!(
        recorded(&conn)[1].1,
        json!({"event": "lost", "repoPath": "/q", "toplevel": "/qtop", "from": {"projectId": "a", "repoKey": "primary"}})
    );
}

#[test]
fn a_trailing_dot_or_space_is_part_of_the_key_on_every_platform_as_node_path_resolve_keeps_it() {
    let without = literal_repo_path_key("/never/exists/a");
    assert_ne!(literal_repo_path_key("/never/exists/a."), without);
    assert_ne!(literal_repo_path_key("/never/exists/a "), without);
    assert_eq!(literal_repo_path_key("/never/exists/a./"), literal_repo_path_key("/never/exists/a."));
}

#[test]
fn an_empty_path_keeps_the_empty_key_and_never_shares_one_with_the_working_directory() {
    assert!(literal_repo_path_key("").is_empty(), "an empty path keeps the empty key");
    let cwd = std::env::current_dir().unwrap();
    assert!(
        literal_repo_path_key("") != literal_repo_path_key(&cwd.to_string_lossy()),
        "an empty key must not equal the working directory's"
    );
}

/// The expected strings are `path.win32.resolve` of each spelling, lower-cased (judge/runs/0227fdcc/node-measurement.txt).
#[cfg(windows)]
#[test]
fn a_windows_path_with_a_dotted_segment_keys_as_node_path_win32_resolve_does() {
    assert_eq!(literal_repo_path_key(r"C:\Repo\X."), r"c:\repo\x.");
    assert_eq!(literal_repo_path_key(r"C:\Repo\X \"), r"c:\repo\x ");
    assert_eq!(literal_repo_path_key(r"C:\Repo\x. \..\Y"), r"c:\repo\y");
    assert_ne!(literal_repo_path_key(r"C:\Repo\X."), literal_repo_path_key(r"C:\Repo\X"));
}
