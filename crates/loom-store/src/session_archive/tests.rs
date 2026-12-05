use super::*;
use crate::testing::{booted, count, insert_agent_row, insert_project, insert_row, mem, seed_session, session_column};

const NO_ARCHIVE_STAMP: &str =
    "CREATE TRIGGER no_archive_stamp BEFORE UPDATE OF archived_at ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";

fn ids(rows: Vec<SessionListItem>) -> Vec<String> {
    rows.into_iter().map(|r| r.session.id).collect()
}

fn archived(conn: &Connection, id: &str, at: &str, set: &[(&str, &str)]) {
    let mut columns = vec![("archived_at", at)];
    columns.extend_from_slice(set);
    seed_session(conn, id, &columns);
}

#[test]
fn archiving_stamps_the_time_and_drops_the_board_read_snapshots_and_restoring_clears_it() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    insert_row(&conn, "app_meta", &[("key", "board_read:s:1"), ("value", "v")]);
    insert_row(&conn, "app_meta", &[("key", "board_read:other:1"), ("value", "v")]);
    assert!(archive_session(&conn, "s", "2026-02-01T00:00:00.000Z").unwrap());
    assert_eq!(session_column(&conn, "s", "archived_at").as_deref(), Some("2026-02-01T00:00:00.000Z"));
    assert_eq!(count(&conn, "SELECT count(*) FROM app_meta WHERE key LIKE 'board_read:%'"), 1);
    assert!(restore_session(&conn, "s").unwrap());
    assert_eq!(session_column(&conn, "s", "archived_at"), None);
    assert!(!archive_session(&conn, "nope", "t").unwrap() && !restore_session(&conn, "nope").unwrap());
}

#[test]
fn an_archive_whose_snapshot_purge_fails_leaves_the_session_unarchived() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    insert_row(&conn, "app_meta", &[("key", "board_read:s:1"), ("value", "v")]);
    conn.execute_batch("CREATE TRIGGER no_purge BEFORE DELETE ON app_meta BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(archive_session(&conn, "s", "t").is_err());
    assert_eq!(session_column(&conn, "s", "archived_at"), None);
}

#[test]
fn the_archive_lists_are_newest_archived_first_and_scoped_as_named() {
    let conn = mem();
    archived(&conn, "old", "2026-01-01T00:00:00.000Z", &[]);
    archived(&conn, "new", "2026-03-01T00:00:00.000Z", &[]);
    seed_session(&conn, "live", &[]);
    insert_project(&conn, "q");
    insert_agent_row(&conn, "q", "qa");
    insert_row(
        &conn,
        "sessions",
        &[("id", "elsewhere"), ("project_id", "q"), ("agent_id", "qa"), ("archived_at", "2026-02-01T00:00:00.000Z")],
    );
    assert_eq!(ids(list_archived(&conn, "p").unwrap()), ["new", "old"]);
    assert_eq!(ids(list_all_archived(&conn).unwrap()), ["new", "elsewhere", "old"]);
    let one = get_archived(&conn, "new").unwrap().unwrap();
    assert_eq!((one.project_name.as_str(), one.agent_name.as_str()), ("p", "a"));
    assert!(get_archived(&conn, "live").unwrap().is_none() && get_archived(&conn, "nope").unwrap().is_none());
}

fn paged(n: usize) -> Connection {
    let conn = mem();
    for i in 0..n {
        archived(
            &conn,
            &format!("s{i:02}"),
            &format!("2026-01-{:02}T00:00:00.000Z", i + 1),
            &[("role", if i % 2 == 0 { "worker" } else { "manager" })],
        );
    }
    conn
}

#[test]
fn a_page_clamps_its_limit_pages_by_offset_and_reports_the_total_before_paging() {
    let conn = paged(7);
    let page = archived_page(&conn, Some("p"), None, None, 3, 2).unwrap();
    assert_eq!((ids(page.rows), page.total, page.limit), (vec!["s04".to_owned(), "s03".into(), "s02".into()], 7, 3));
    assert_eq!(archived_page(&conn, Some("p"), None, None, 0, 0).unwrap().limit, 1);
    assert_eq!(archived_page(&conn, Some("p"), None, None, 99999, 0).unwrap().limit, MAX_ARCHIVED_PAGE);
    assert!(archived_page(&conn, Some("p"), None, None, 3, 50).unwrap().rows.is_empty());
}

#[test]
fn the_role_filter_applies_before_the_limit_and_an_empty_role_is_no_filter() {
    let conn = paged(7);
    let page = archived_page(&conn, None, Some("worker"), None, 2, 0).unwrap();
    assert_eq!((ids(page.rows), page.total), (vec!["s06".to_owned(), "s04".into()], 4));
    assert_eq!(archived_page(&conn, None, Some(""), None, 100, 0).unwrap().total, 7);
}

#[test]
fn the_search_matches_id_role_task_branch_and_names_and_treats_wildcards_as_text() {
    let conn = mem();
    archived(&conn, "alpha", "2026-01-01T00:00:00.000Z", &[("role", "worker"), ("task_id", "t-77"), ("branch", "loom/feature_x")]);
    archived(&conn, "beta", "2026-01-02T00:00:00.000Z", &[("branch", "loom/featureYx")]);
    insert_row(&conn, "projects", &[("id", "q"), ("name", "Quartz"), ("repo_path", "/r"), ("vault_path", "/v")]);
    insert_agent_row(&conn, "q", "qa");
    conn.execute("UPDATE agents SET name = 'Zed' WHERE id = 'qa'", []).unwrap();
    insert_row(&conn, "sessions", &[("id", "gamma"), ("project_id", "q"), ("agent_id", "qa"), ("archived_at", "2026-01-03T00:00:00.000Z")]);
    let find = |project: Option<&str>, q: &str| ids(archived_page(&conn, project, None, Some(q), 50, 0).unwrap().rows);
    assert_eq!(find(None, "ALPH"), ["alpha"], "case-insensitive, by id");
    assert_eq!(find(None, "t-77"), ["alpha"]);
    assert_eq!(find(None, "worker"), ["alpha"]);
    assert_eq!(find(None, "zed"), ["gamma"], "agent name");
    assert_eq!(find(None, "quartz"), ["gamma"], "project name, on the cross-project page");
    assert_eq!(find(Some("q"), "quartz"), Vec::<String>::new(), "the per-project page does not search the project name");
    assert_eq!(find(None, "feature_x"), ["alpha"], "an underscore is a literal, not a wildcard");
    assert_eq!(find(None, "%"), Vec::<String>::new(), "a percent is a literal");
    assert_eq!(find(None, "\u{feff} \u{a0}"), ["gamma", "beta", "alpha"], "a byte-order mark and a no-break space trim away, as in JS");
    assert_eq!(find(None, "\u{85}"), Vec::<String>::new(), "U+0085 is not JS whitespace, so it is searched for");
    assert_eq!(find(None, "   "), ["gamma", "beta", "alpha"], "a blank search is no search");
    let total = archived_page(&conn, None, None, Some("feature"), 1, 0).unwrap();
    assert_eq!((total.total, total.rows.len()), (2, 1), "the filter applies before the limit");
}

#[test]
fn the_archived_worker_lists_filter_as_their_names_say() {
    let conn = mem();
    archived(&conn, "w1", "t", &[("parent_session_id", "mgr"), ("created_at", "1"), ("role", "worker"), ("branch", "b1")]);
    archived(&conn, "w2", "t", &[("parent_session_id", "mgr"), ("created_at", "2"), ("role", "worker")]);
    seed_session(&conn, "w3", &[("parent_session_id", "mgr"), ("role", "worker"), ("branch", "b3")]);
    archived(&conn, "m", "t", &[("created_at", "3"), ("role", "manager"), ("branch", "b4")]);
    let of = |rows: Vec<Session>| rows.into_iter().map(|s| s.id).collect::<Vec<_>>();
    assert_eq!(of(list_archived_workers(&conn, "mgr").unwrap()), ["w1", "w2"]);
    assert_eq!(of(list_archived_workers_in_project(&conn, "p", 50).unwrap()), ["w1"], "workers with a branch only");
    archived(&conn, "w4", "t", &[("created_at", "9"), ("role", "worker"), ("branch", "b9")]);
    assert_eq!(of(list_archived_workers_in_project(&conn, "p", 1).unwrap()), ["w4"], "the newest `limit`");
}

fn legacy(conn: &Connection) {
    seed_session(conn, "exited", &[("process_state", "exited"), ("last_activity", "2026-01-05T00:00:00.000Z")]);
    seed_session(conn, "exited-run", &[("process_state", "exited"), ("role", "run")]);
    seed_session(conn, "live", &[("process_state", "live")]);
    archived(conn, "already", "keep", &[("process_state", "exited")]);
}

#[test]
fn the_archive_backfill_stamps_the_real_end_time_skips_runs_and_runs_once() {
    let conn = mem();
    legacy(&conn);
    assert_eq!(backfill_archived_at_once(&conn).unwrap(), ["exited"]);
    assert_eq!(session_column(&conn, "exited", "archived_at").as_deref(), Some("2026-01-05T00:00:00.000Z"));
    for untouched in ["exited-run", "live"] {
        assert_eq!(session_column(&conn, untouched, "archived_at"), None, "{untouched}");
    }
    assert_eq!(session_column(&conn, "already", "archived_at").as_deref(), Some("keep"));
    assert!(meta::get(&conn, ARCHIVED_AT_BACKFILL_KEY).unwrap().is_some());
    seed_session(&conn, "later", &[("process_state", "exited")]);
    assert!(backfill_archived_at_once(&conn).unwrap().is_empty(), "a second call does nothing");
    assert_eq!(session_column(&conn, "later", "archived_at"), None);
}

#[test]
fn a_failed_archive_backfill_leaves_no_marker_and_the_next_call_retries() {
    let conn = mem();
    legacy(&conn);
    conn.execute_batch(NO_ARCHIVE_STAMP).unwrap();
    assert!(backfill_archived_at_once(&conn).is_err());
    assert_eq!(meta::get(&conn, ARCHIVED_AT_BACKFILL_KEY).unwrap(), None);
    assert_eq!(session_column(&conn, "exited", "archived_at"), None);
    conn.execute_batch(
        "DROP TRIGGER no_archive_stamp; CREATE TRIGGER no_marker BEFORE INSERT ON app_meta BEGIN SELECT RAISE(ABORT, 'no'); END;",
    )
    .unwrap();
    assert!(backfill_archived_at_once(&conn).is_err());
    assert_eq!(session_column(&conn, "exited", "archived_at"), None, "a marker that cannot be written takes the archive stamps with it");
    conn.execute_batch("DROP TRIGGER no_marker").unwrap();
    assert_eq!(backfill_archived_at_once(&conn).unwrap(), ["exited"]);
}

#[tokio::test]
async fn the_store_methods_reach_the_archive_and_the_backfill() {
    let (store, _home) = booted("archive-store").await;
    store
        .call(|c| {
            legacy(c);
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(store.session_backfill_archived_at_once().await.unwrap(), ["exited"]);
    assert!(store.session_restore("exited".into()).await.unwrap());
    assert!(store.session_archive("exited".into(), Some("2026-02-02T00:00:00.000Z".into())).await.unwrap());
    let page = store.session_archived_page("p".into(), 10, 0, None).await.unwrap();
    assert_eq!(
        page.rows.iter().find(|r| r.session.id == "exited").unwrap().session.archived_at.as_deref(),
        Some("2026-02-02T00:00:00.000Z")
    );
}
