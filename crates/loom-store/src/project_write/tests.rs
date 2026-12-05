use super::*;
use crate::commondir::tests::{barrier, walks};
use crate::commondir::{get_pin, index_key, pin_key};
use crate::events::recorded;
use crate::mainline::{branch_trust, set_branch_trust, WATERMARK_PREFIX};
use crate::testing::{booted, mem, race};

/// An alert marker whose nudge was already delivered: not an unread alert.
const NUDGED: &str = r#"{"branch":"b","nudgedAt":"2026-01-01T00:00:00.000Z"}"#;
const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn sample(id: &str, repo_path: &str, repos: &[(&str, &str)]) -> Project {
    Project {
        id: id.into(),
        name: id.into(),
        repo_path: repo_path.into(),
        vault_path: "/vault".into(),
        config: json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec!["mockups/**".into()],
        repos: repos.iter().map(|(key, path)| json!({"key": key, "path": path})).collect(),
        vault_only: false,
    }
}

fn insert_ok(conn: &Connection, project: &Project, w: &Walks) {
    assert_eq!(insert(conn, project, w).unwrap(), PinWrite::Done);
}

fn project_row_path(conn: &Connection, id: &str) -> String {
    conn.query_row("SELECT repo_path FROM projects WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

#[test]
fn insert_writes_the_row_and_pins_every_repo_with_an_index_row_each() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top")), ("/d", Ok("/dtop"))]);
    insert_ok(&conn, &sample("p", "/r", &[("docs", "/d")]), &w);
    assert_eq!(projects::get(&conn, "p").unwrap().unwrap().repo_path, "/r");
    for (key, path, top) in [("primary", "/r", "/top"), ("docs", "/d", "/dtop")] {
        let pin = get_pin(&conn, path).unwrap().unwrap();
        assert_eq!((pin.toplevel.as_str(), pin.source.as_str(), pin.repo_key.as_str()), (top, "bind", key));
        assert_eq!(meta::get(&conn, &index_key("p", key)).unwrap().as_deref(), Some(path));
    }
}

#[test]
fn insert_with_an_unresolved_walk_or_no_repo_path_still_inserts_and_stays_unpinned() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Err("not a repo"))]));
    insert_ok(&conn, &sample("vault", "", &[]), &Walks::new());
    assert_eq!(get_pin(&conn, "/r").unwrap(), None);
    assert_eq!(meta::get(&conn, &index_key("vault", "primary")).unwrap(), None);
    assert!(projects::get(&conn, "vault").unwrap().is_some());
}

#[test]
fn insert_onto_a_path_another_project_pins_is_refused_whole_and_writes_nothing() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    let mixed = sample("b", "/fresh", &[("docs", "/r")]);
    let w = walks(&[("/fresh", Ok("/ftop")), ("/r", Ok("/other"))]);
    let PinWrite::PinConflict(error) = insert(&conn, &mixed, &w).unwrap() else { panic!("must refuse") };
    assert!(error.contains("repoKey \"docs\" to /r") && error.contains("already pinned to project a"), "{error}");
    assert!(projects::get(&conn, "b").unwrap().is_none(), "no row");
    assert_eq!(get_pin(&conn, "/fresh").unwrap(), None, "and no pin for the repo that was fine");
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "a");
}

#[test]
fn insert_onto_a_shared_toplevel_is_allowed_and_leaves_the_owner_in_place() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    insert_ok(&conn, &sample("b", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "a");
    assert_eq!(meta::get(&conn, &index_key("b", "primary")).unwrap().as_deref(), Some("/r"));
}

#[test]
fn a_duplicate_id_is_an_error_and_pins_nothing_new() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    insert(&conn, &sample("a", "/other", &[]), &walks(&[("/other", Ok("/otop"))])).unwrap_err();
    assert_eq!(get_pin(&conn, "/other").unwrap(), None, "the pin writes rolled back with the failed insert");
}

#[test]
fn a_failed_pin_write_takes_the_inserted_row_and_the_earlier_pins_with_it() {
    let conn = mem();
    conn.execute_batch(
        "CREATE TRIGGER no_docs_index BEFORE INSERT ON app_meta WHEN NEW.key LIKE 'commondir-trust-pin-index:%:docs' BEGIN SELECT RAISE(ABORT, 'no'); END;",
    )
    .unwrap();
    let w = walks(&[("/r", Ok("/top")), ("/d", Ok("/dtop"))]);
    insert(&conn, &sample("p", "/r", &[("docs", "/d")]), &w).unwrap_err();
    assert!(projects::get(&conn, "p").unwrap().is_none());
    assert_eq!(get_pin(&conn, "/r").unwrap(), None);
    assert_eq!(meta::get(&conn, &index_key("p", "primary")).unwrap(), None);
}

#[test]
fn update_with_no_fields_or_an_unknown_id_changes_nothing() {
    let conn = mem();
    assert_eq!(update(&conn, "ghost", &ProjectPatch::default(), &Walks::new()).unwrap(), PinWrite::Done);
    let patch = ProjectPatch { name: Some("n".into()), repo_path: Some("/x".into()), ..Default::default() };
    assert_eq!(update(&conn, "ghost", &patch, &walks(&[("/x", Ok("/xtop"))])).unwrap(), PinWrite::Done);
    assert_eq!(get_pin(&conn, "/x").unwrap(), None, "no project, no baseline reset and no pins");
}

#[test]
fn update_of_plain_fields_writes_them_and_leaves_pins_alone() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    let patch = ProjectPatch {
        name: Some("renamed".into()),
        vault_path: Some("/v2".into()),
        reference_repos: Some(vec!["/ref".into()]),
        no_gate_by_design: Some(true),
        deny_globs: Some(vec!["x/**".into()]),
        vault_only: Some(true),
        ..Default::default()
    };
    assert_eq!(update(&conn, "a", &patch, &Walks::new()).unwrap(), PinWrite::Done);
    let got = projects::get(&conn, "a").unwrap().unwrap();
    assert_eq!(
        (
            got.name.as_str(),
            got.vault_path.as_str(),
            got.reference_repos.clone(),
            got.no_gate_by_design,
            got.deny_globs.clone(),
            got.vault_only
        ),
        ("renamed", "/v2", vec!["/ref".to_string()], true, vec!["x/**".to_string()], true)
    );
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().source, "bind");
    assert!(recorded(&conn).is_empty());
}

fn seed_baseline(conn: &Connection, id: &str, repo_key: &str, marker: &str) {
    meta::set(conn, &scoped_key(WATERMARK_PREFIX, id, repo_key), &format!(r#"{{"branch":"main","sha":"{SHA}"}}"#)).unwrap();
    meta::set(conn, &scoped_key(crate::mainline::BOOT_ALERT_PREFIX, id, repo_key), marker).unwrap();
    set_branch_trust(conn, id, repo_key, "main", SHA).unwrap();
    conn.execute(
        "INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES (?, ?, 'main', 't', 'b', 'x')",
        [id, repo_key],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO batch_landed_worker_tips (project_id, repo_key, worker_branch, worker_landed_tip, landed_sha, landed_at) VALUES (?, ?, 'w', 'wt', 's', 'x')",
        [id, repo_key],
    )
    .unwrap();
    meta::set(conn, &scoped_key(mainline::GONE_BOUNDARY_PREFIX, id, repo_key), "b").unwrap();
}

fn baseline_rows(conn: &Connection, id: &str, repo_key: &str) -> (i64, i64, bool, bool, bool) {
    let count = |table: &str| -> i64 {
        conn.query_row(&format!("SELECT count(*) FROM {table} WHERE project_id = ? AND repo_key = ?"), [id, repo_key], |r| r.get(0))
            .unwrap()
    };
    (
        count("mainline_landed_commits"),
        count("batch_landed_worker_tips"),
        meta::get(conn, &scoped_key(WATERMARK_PREFIX, id, repo_key)).unwrap().is_some(),
        meta::get(conn, &scoped_key(mainline::GONE_BOUNDARY_PREFIX, id, repo_key)).unwrap().is_some(),
        branch_trust(conn, id, repo_key, "main").unwrap().is_some(),
    )
}

#[test]
fn rebinding_a_repo_moves_the_pin_and_clears_only_that_repos_baseline() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[("docs", "/d")]), &walks(&[("/r", Ok("/top")), ("/d", Ok("/dtop"))]));
    seed_baseline(&conn, "a", "primary", NUDGED);
    seed_baseline(&conn, "a", "docs", "{}");
    let patch = ProjectPatch { repo_path: Some("/r2".into()), ..Default::default() };
    assert_eq!(update(&conn, "a", &patch, &walks(&[("/r2", Ok("/top2"))])).unwrap(), PinWrite::Done);
    assert_eq!(project_row_path(&conn, "a"), "/r2");
    let rebound = get_pin(&conn, "/r2").unwrap().unwrap();
    assert_eq!((rebound.toplevel.as_str(), rebound.source.as_str()), ("/top2", "rebind"));
    assert_eq!(get_pin(&conn, "/r").unwrap(), None, "the old pin is released");
    assert_eq!(meta::get(&conn, &index_key("a", "primary")).unwrap().as_deref(), Some("/r2"));
    assert_eq!(baseline_rows(&conn, "a", "primary"), (0, 0, false, false, false));
    assert_eq!(baseline_rows(&conn, "a", "docs"), (1, 1, true, true, true), "an untouched repo keeps its baseline");
    let rebind: Vec<Value> = recorded(&conn).into_iter().map(|(_, d)| d).filter(|d| d["source"] == "rebind").collect();
    assert_eq!(rebind.len(), 1);
    assert_eq!(
        rebind[0].to_string(),
        json!({"projectId": "a", "repoKey": "primary", "source": "rebind", "severity": "low", "reset": true, "fromPath": "/r", "toPath": "/r2",
               "reason": "repo rebound: mainline baseline reset"})
        .to_string()
    );
    assert!(recorded(&conn).iter().any(|(_, d)| d["event"] == "lost" && d["repoPath"] == "/r"));
}

#[test]
fn rebinding_with_an_unread_alert_files_it_as_a_high_severity_discard() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    seed_baseline(&conn, "a", "primary", r#"{"branch":"b","from":"f","to":"t","evidence":["x"],"suspectShas":[]}"#);
    let patch = ProjectPatch { repo_path: Some("/r2".into()), ..Default::default() };
    update(&conn, "a", &patch, &Walks::new()).unwrap();
    let detail = recorded(&conn).into_iter().map(|(_, d)| d).find(|d| d["source"] == "rebind").unwrap();
    assert_eq!(detail["severity"], "high");
    assert_eq!(
        detail["reason"],
        "repo rebound: mainline baseline reset; an unread mainline alert for the old repo was discarded by the rebind"
    );
    assert_eq!(detail["discardedAlert"], json!({"branch": "b", "from": "f", "to": "t", "evidence": ["x"], "suspectShas": []}));
    assert_eq!(get_pin(&conn, "/r2").unwrap(), None, "an unresolved new path stays unpinned: fail closed");
}

#[test]
fn a_repo_with_nothing_stored_files_no_rebind_event_but_still_clears_the_ledgers() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    conn.execute("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES ('a', 'primary', 'main', 't', 'b', 'x')", []).unwrap();
    set_branch_trust(&conn, "a", "primary", "main", SHA).unwrap();
    update(&conn, "a", &ProjectPatch { repo_path: Some("/r2".into()), ..Default::default() }, &Walks::new()).unwrap();
    assert!(recorded(&conn).iter().all(|(_, d)| d["source"] != "rebind"));
    assert_eq!(baseline_rows(&conn, "a", "primary").0, 0);
    assert!(
        branch_trust(&conn, "a", "primary", "main").unwrap().is_some(),
        "with no watermark and no alert, branch trust is left as TS leaves it"
    );
}

#[test]
fn a_cosmetic_path_change_is_not_a_rebind() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    seed_baseline(&conn, "a", "primary", "{}");
    update(&conn, "a", &ProjectPatch { repo_path: Some("/r/".into()), ..Default::default() }, &Walks::new()).unwrap();
    assert_eq!(baseline_rows(&conn, "a", "primary"), (1, 1, true, true, true));
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().source, "bind");
}

#[test]
fn adding_and_removing_a_registry_entry_pins_it_and_releases_it() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    let add = ProjectPatch { repos: Some(vec![json!({"key": "docs", "path": "/d"})]), ..Default::default() };
    update(&conn, "a", &add, &walks(&[("/d", Ok("/dtop"))])).unwrap();
    assert_eq!(get_pin(&conn, "/d").unwrap().unwrap().source, "bind");
    seed_baseline(&conn, "a", "docs", NUDGED);
    update(&conn, "a", &ProjectPatch { repos: Some(vec![]), ..Default::default() }, &Walks::new()).unwrap();
    assert_eq!(get_pin(&conn, "/d").unwrap(), None);
    assert_eq!(meta::get(&conn, &index_key("a", "docs")).unwrap(), None, "a removed entry's index row goes too");
    assert_eq!(baseline_rows(&conn, "a", "docs"), (0, 0, false, false, false));
    let removed = recorded(&conn).into_iter().map(|(_, d)| d).find(|d| d["source"] == "rebind").unwrap();
    assert_eq!(
        (removed["reason"].clone(), removed["toPath"].clone()),
        (json!("repo registry entry removed: mainline baseline reset"), Value::Null)
    );
}

#[test]
fn update_onto_a_foreign_pin_is_refused_and_the_row_keeps_its_path() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    insert_ok(&conn, &sample("b", "/b", &[]), &walks(&[("/b", Ok("/btop"))]));
    seed_baseline(&conn, "b", "primary", "{}");
    let patch = ProjectPatch { name: Some("x".into()), repo_path: Some("/r".into()), ..Default::default() };
    let PinWrite::PinConflict(error) = update(&conn, "b", &patch, &walks(&[("/r", Ok("/other"))])).unwrap() else { panic!("must refuse") };
    assert!(error.contains("already pinned to project a"));
    assert_eq!(project_row_path(&conn, "b"), "/b");
    assert_eq!(projects::get(&conn, "b").unwrap().unwrap().name, "b", "no field of a refused patch is applied");
    assert_eq!(baseline_rows(&conn, "b", "primary"), (1, 1, true, true, true));
    assert_eq!(get_pin(&conn, "/b").unwrap().unwrap().project_id, "b");
}

#[test]
fn a_failed_event_append_rolls_back_the_row_the_pins_and_the_baseline_reset() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    seed_baseline(&conn, "a", "primary", "{}");
    conn.execute_batch("CREATE TRIGGER no_events BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    update(&conn, "a", &ProjectPatch { repo_path: Some("/r2".into()), ..Default::default() }, &walks(&[("/r2", Ok("/top2"))])).unwrap_err();
    assert_eq!(project_row_path(&conn, "a"), "/r");
    assert_eq!(get_pin(&conn, "/r2").unwrap(), None);
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "a");
    assert_eq!(baseline_rows(&conn, "a", "primary"), (1, 1, true, true, true));
}

#[test]
fn archive_stamps_the_time_and_restore_clears_it() {
    let conn = mem();
    insert_ok(&conn, &sample("a", "/r", &[]), &Walks::new());
    set_archived(&conn, "a", true).unwrap();
    assert_eq!(projects::get(&conn, "a").unwrap().unwrap().archived_at.map(|t| t.len()), Some(24));
    set_archived(&conn, "a", false).unwrap();
    assert_eq!(projects::get(&conn, "a").unwrap().unwrap().archived_at, None);
    set_archived(&conn, "ghost", true).unwrap();
}

#[test]
fn reserved_lookups_split_live_from_archived_and_name_from_any() {
    let conn = mem();
    insert_ok(&conn, &Project { reserved: true, ..sample("h1", "", &[]) }, &Walks::new());
    insert_ok(
        &conn,
        &Project { reserved: true, name: "Platform".into(), archived_at: Some("2026-02-01T00:00:00.000Z".into()), ..sample("h2", "", &[]) },
        &Walks::new(),
    );
    assert!(projects::has_reserved(&conn, None).unwrap() && projects::has_reserved(&conn, Some("Platform")).unwrap());
    assert!(!projects::has_reserved(&conn, Some("Nope")).unwrap());
    assert!(projects::reserved_by_name(&conn, "Platform").unwrap().is_none(), "archived is not live");
    assert_eq!(projects::reserved_by_name_including_archived(&conn, "Platform").unwrap().unwrap().id, "h2");
    insert_ok(
        &conn,
        &Project { reserved: true, name: "Platform".into(), created_at: "2025-01-01T00:00:00.000Z".into(), ..sample("h3", "", &[]) },
        &Walks::new(),
    );
    assert_eq!(
        projects::reserved_by_name_including_archived(&conn, "Platform").unwrap().unwrap().id,
        "h3",
        "a live row beats an archived one"
    );
    assert_eq!(projects::reserved_by_name(&conn, "Platform").unwrap().unwrap().id, "h3");
}

fn racers(n: usize) -> impl Fn(usize) -> (Project, Walks) {
    move |i| {
        let path = "/shared";
        assert!(i < n);
        (sample(&format!("p{i}"), path, &[]), walks(&[(path, Ok(&format!("/top{i}")))]))
    }
}

/// Eight projects bind one path, each walk seeing a different toplevel: only the first may take it.
#[tokio::test]
async fn concurrent_inserts_onto_one_path_have_exactly_one_winner() {
    let (store, _home) = booted("insert-race").await;
    let make = racers(8);
    let results = race(8, |i| {
        let (project, w) = make(i);
        store.project_insert(project, w)
    })
    .await;
    let winners = results.iter().filter(|r| matches!(r.as_ref().unwrap(), PinWrite::Done)).count();
    assert_eq!(winners, 1);
    let rows: i64 = store.call(|c| Ok(c.query_row("SELECT count(*) FROM projects", [], |r| r.get(0))?)).await.unwrap();
    assert_eq!(rows, 1, "a refused insert leaves no row");
}

#[tokio::test]
async fn an_insert_split_into_check_then_write_admits_every_racer() {
    let (store, _home) = booted("insert-split").await;
    let store = &store;
    let make = racers(8);
    let gate = barrier(8);
    let results = race(8, |i| {
        let (project, w) = make(i);
        let gate = gate.clone();
        async move {
            let (id, repos, w1) = (project.id.clone(), [("primary".to_string(), project.repo_path.clone())], w.clone());
            let clear = store.call(move |c| commondir::first_conflict(c, &id, &repos, &w1).map(|e| e.is_none())).await.unwrap();
            gate.wait().await;
            if clear {
                store
                    .call(move |c| {
                        projects::insert_row(c, &project)?;
                        commondir::pin(c, &project.id, "primary", &project.repo_path, "bind", None, &w).map(|_| ())
                    })
                    .await
                    .unwrap();
            }
            clear
        }
    })
    .await;
    assert_eq!(
        results.iter().filter(|cleared| **cleared).count(),
        8,
        "every racer passes the check, which is the lost update the one-closure insert prevents"
    );
}

async fn seeded_for_update_race(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            for i in 0..8 {
                insert_ok(
                    c,
                    &sample(&format!("p{i}"), &format!("/own{i}"), &[]),
                    &walks(&[(&format!("/own{i}"), Ok(&format!("/own{i}top")))]),
                );
            }
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn concurrent_rebinds_onto_one_path_have_exactly_one_winner() {
    let (store, _home) = seeded_for_update_race("update-race").await;
    let results = race(8, |i| {
        let patch = ProjectPatch { repo_path: Some("/shared".into()), ..Default::default() };
        store.project_update(format!("p{i}"), patch, walks(&[("/shared", Ok(&format!("/top{i}")))]))
    })
    .await;
    assert_eq!(results.iter().filter(|r| matches!(r.as_ref().unwrap(), PinWrite::Done)).count(), 1);
    let moved: i64 =
        store.call(|c| Ok(c.query_row("SELECT count(*) FROM projects WHERE repo_path = '/shared'", [], |r| r.get(0))?)).await.unwrap();
    assert_eq!(moved, 1);
}

#[tokio::test]
async fn a_rebind_split_into_check_then_write_admits_every_racer() {
    let (store, _home) = seeded_for_update_race("update-split").await;
    let store = &store;
    let gate = barrier(8);
    let results = race(8, |i| {
        let gate = gate.clone();
        async move {
            let (id, w) = (format!("p{i}"), walks(&[("/shared", Ok(&format!("/top{i}")))]));
            let (id1, w1) = (id.clone(), w.clone());
            let candidates = [("primary".to_string(), "/shared".to_string())];
            let clear = store.call(move |c| commondir::first_conflict(c, &id1, &candidates, &w1).map(|e| e.is_none())).await.unwrap();
            gate.wait().await;
            if clear {
                let patch = ProjectPatch { repo_path: Some("/shared".into()), ..Default::default() };
                store.call(move |c| update_unchecked(c, &id, &patch, &w)).await.unwrap();
            }
            clear
        }
    })
    .await;
    assert_eq!(results.iter().filter(|cleared| **cleared).count(), 8);
}

/// The rebind write without its conflict check: the second half of a split variant.
fn update_unchecked(conn: &Connection, id: &str, patch: &ProjectPatch, walks: &Walks) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        let before = projects::get(tx, id)?.unwrap();
        tx.execute("UPDATE projects SET repo_path = ? WHERE id = ?", [patch.repo_path.clone().unwrap(), id.to_string()])?;
        let (old, new) = (repo_map(&before.repo_path, &before.repos), repo_map(patch.repo_path.as_deref().unwrap(), &before.repos));
        reset_baselines_for_repo_change(tx, id, &old, &new, walks)
    })
}

fn tables_with_project_id(conn: &Connection) -> Vec<String> {
    let tables: Vec<String> =
        query_all(conn, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", [], |r| r.get(0)).unwrap();
    tables
        .into_iter()
        .filter(|t| t != "projects")
        .filter(|t| {
            let cols: Vec<String> = query_all(conn, &format!("PRAGMA table_info({t})"), [], |r| r.get(1)).unwrap();
            cols.iter().any(|c| c == "project_id")
        })
        .collect()
}

fn rows_of(conn: &Connection, table: &str, project: &str) -> i64 {
    crate::testing::count(conn, &format!("SELECT count(*) FROM {table} WHERE project_id = '{project}'"))
}

#[test]
fn delete_removes_every_row_the_schema_keys_to_the_project_and_nothing_of_another() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top")), ("/q", Ok("/qtop"))]);
    insert_ok(&conn, &sample("p", "/r", &[]), &w);
    insert_ok(&conn, &sample("q", "/q", &[]), &w);
    conn.pragma_update(None, "foreign_keys", false).unwrap();
    let tables = tables_with_project_id(&conn);
    assert!(tables.len() > 15, "{tables:?}");
    for table in tables.iter().filter(|t| *t != "sessions" && *t != "agents") {
        for project in ["p", "q"] {
            let extra: &[(&str, &str)] = if table == "task_relations" { &[("declared", "1"), ("from_task_id", project)] } else { &[] };
            let columns: Vec<(&str, &str)> = std::iter::once(("project_id", project)).chain(extra.iter().copied()).collect();
            crate::testing::insert_row(&conn, table, &columns);
        }
    }
    crate::testing::insert_agent_row(&conn, "p", "a1");
    crate::testing::insert_session_row(&conn, "p", "a1", "s1");
    for (table, set) in [
        ("schedules", vec![("agent_id", "a1")]),
        ("webhook_endpoints", vec![("id", "w1"), ("agent_id", "a1")]),
        ("webhook_deliveries", vec![("endpoint_id", "w1")]),
        ("event_triggers", vec![("agent_id", "a1")]),
        ("project_links", vec![("project_a_id", "p"), ("project_b_id", "q")]),
        ("orchestration_events", vec![("manager_session_id", "s1"), ("kind", "deploy")]),
        ("orchestration_events", vec![("manager_session_id", "someone-else"), ("worker_session_id", "s1"), ("kind", "deploy")]),
    ] {
        crate::testing::insert_row(&conn, table, &set);
    }
    conn.pragma_update(None, "foreign_keys", true).unwrap();
    seed_baseline(&conn, "p", "primary", NUDGED);
    seed_baseline(&conn, "q", "primary", NUDGED);
    let out = delete(&conn, "p").unwrap();
    assert_eq!(out.session_ids, vec!["s1".to_string()]);
    assert!(out.questions_changed, "a project question went");
    assert_eq!(
        crate::testing::count(&conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'deploy'"),
        0,
        "a session's events go, durable kinds included"
    );
    for table in ["schedules", "webhook_endpoints", "webhook_deliveries", "project_links"] {
        assert_eq!(crate::testing::count(&conn, &format!("SELECT count(*) FROM {table}")), 0, "{table} kept a row of the deleted project");
    }
    assert_eq!(
        crate::testing::count(&conn, "SELECT count(*) FROM event_triggers WHERE agent_id = 'a1'"),
        0,
        "the agent-keyed trigger went"
    );
    assert!(projects::get(&conn, "p").unwrap().is_none() && projects::get(&conn, "q").unwrap().is_some());
    for table in &tables {
        assert_eq!(rows_of(&conn, table, "p"), 0, "{table} kept a row of the deleted project");
        assert!(
            ["sessions", "agents"].contains(&table.as_str()) || rows_of(&conn, table, "q") >= 1,
            "{table} lost a row of another project"
        );
    }
    assert_eq!(baseline_rows(&conn, "p", "primary"), (0, 0, false, false, false));
    assert_eq!(baseline_rows(&conn, "q", "primary"), (1, 1, true, true, true));
    assert_eq!(get_pin(&conn, "/r").unwrap(), None);
    assert_eq!(meta::get(&conn, &index_key("p", "primary")).unwrap(), None);
    assert_eq!(get_pin(&conn, "/q").unwrap().unwrap().project_id, "q");
}

#[test]
fn a_partial_pin_the_project_owns_is_released_by_a_rebind_and_by_a_delete_but_another_projects_is_kept() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top")), ("/q", Ok("/qtop")), ("/o", Ok("/otop"))]);
    insert_ok(&conn, &sample("a", "/r", &[]), &w);
    insert_ok(&conn, &sample("b", "/q", &[]), &w);
    meta::set(&conn, &pin_key("/r"), r#"{"projectId":"a","repoKey":"primary"}"#).unwrap();
    meta::set(&conn, &pin_key("/q"), r#"{"projectId":"a","repoKey":"primary"}"#).unwrap();
    let patch = ProjectPatch { repo_path: Some("/o".into()), ..Default::default() };
    assert_eq!(update(&conn, "a", &patch, &w).unwrap(), PinWrite::Done);
    assert_eq!(meta::get(&conn, &pin_key("/r")).unwrap(), None, "the rebind released a's partial pin");
    assert!(meta::get(&conn, &pin_key("/q")).unwrap().is_some(), "a rebind of a never touches the pin of another path");
    meta::set(&conn, &pin_key("/o"), r#"{"projectId":"a","repoKey":"primary"}"#).unwrap();
    delete(&conn, "a").unwrap();
    assert_eq!(meta::get(&conn, &pin_key("/o")).unwrap(), None, "the delete released it");
    meta::set(&conn, &pin_key("/q"), r#"{"projectId":"z","repoKey":"primary"}"#).unwrap();
    delete(&conn, "b").unwrap();
    assert_eq!(
        meta::get(&conn, &pin_key("/q")).unwrap().as_deref(),
        Some(r#"{"projectId":"z","repoKey":"primary"}"#),
        "another project's partial pin survives b's delete"
    );
}

#[test]
fn delete_hands_a_pin_it_owned_to_another_project_still_at_the_path() {
    let conn = mem();
    let w = walks(&[("/r", Ok("/top"))]);
    insert_ok(&conn, &sample("p", "/r", &[("docs", "/r")]), &w);
    insert_ok(&conn, &sample("q", "/r", &[]), &w);
    delete(&conn, "p").unwrap();
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "q", "the sibling repo of the deleted project is not a target");
    assert!(recorded(&conn).iter().any(|(_, d)| d["event"] == "handoff"));
}

#[test]
fn a_failure_at_the_final_row_rolls_the_whole_delete_back() {
    let conn = mem();
    insert_ok(&conn, &sample("p", "/r", &[]), &walks(&[("/r", Ok("/top"))]));
    crate::testing::insert_agent_row(&conn, "p", "a1");
    crate::testing::insert_session_row(&conn, "p", "a1", "s1");
    crate::testing::insert_row(&conn, "tasks", &[("project_id", "p")]);
    seed_baseline(&conn, "p", "primary", NUDGED);
    conn.execute_batch("CREATE TRIGGER no_project_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    delete(&conn, "p").unwrap_err();
    assert_eq!(rows_of(&conn, "tasks", "p"), 1);
    assert_eq!(crate::testing::count(&conn, "SELECT count(*) FROM sessions WHERE id = 's1'"), 1);
    assert_eq!(baseline_rows(&conn, "p", "primary"), (1, 1, true, true, true));
    assert_eq!(get_pin(&conn, "/r").unwrap().unwrap().project_id, "p");
    assert!(recorded(&conn).is_empty(), "no handoff or lost event survives the rollback");
}

#[test]
fn a_tasks_row_that_survives_the_delete_fails_the_foreign_key_and_rolls_back() {
    let conn = mem();
    insert_ok(&conn, &sample("p", "/r", &[]), &Walks::new());
    crate::testing::insert_agent_row(&conn, "p", "a1");
    crate::testing::insert_row(&conn, "tasks", &[("project_id", "p")]);
    conn.execute_batch("CREATE TRIGGER keep_tasks BEFORE DELETE ON tasks BEGIN SELECT RAISE(IGNORE); END;").unwrap();
    delete(&conn, "p").unwrap_err();
    assert!(projects::get(&conn, "p").unwrap().is_some());
    assert_eq!(crate::testing::count(&conn, "SELECT count(*) FROM agents WHERE project_id = 'p'"), 1);
}
